import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/src/env';
import { sendOneSignalPush, type OneSignalPushMessage } from '../../worker/src/adapters/push/onesignal';

const message: OneSignalPushMessage = {
  appId: 'synthetic-app-id',
  subscriptionIds: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
  idempotencyKey: '33333333-3333-4333-8333-333333333333',
  title: 'TST strategy review is due',
  body: 'Your planned review is ready.',
  url: 'https://stockalarm.example.test/reviews/example',
  iconUrl: 'https://stockalarm.example.test/icons/icon-192.png',
};

function configuredEnv(): Env {
  return { ONESIGNAL_APP_ID: 'synthetic-app-id', ONESIGNAL_REST_API_KEY: 'synthetic-rest-key' } as Env;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OneSignal push REST adapter', () => {
  it('targets only supplied server-held subscriptions and returns the accepted message ID', async () => {
    const providerId = '44444444-4444-4444-8444-444444444444';
    const mockFetch = vi.fn<typeof fetch>(async () => Response.json({ id: providerId }));
    vi.stubGlobal('fetch', mockFetch);

    const result = await sendOneSignalPush(configuredEnv(), message);

    expect(result).toEqual({ kind: 'accepted', providerMessageId: providerId });
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(String(url)).toBe('https://api.onesignal.com/notifications');
    expect(new Headers(init?.headers).get('authorization')).toBe('Key synthetic-rest-key');
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      app_id: message.appId,
      target_channel: 'push',
      include_subscription_ids: message.subscriptionIds,
      idempotency_key: message.idempotencyKey,
      url: message.url,
      chrome_web_icon: message.iconUrl,
    });
    expect(payload).not.toHaveProperty('include_aliases');
  });

  it('maps only OneSignal’s documented empty-ID no-target sentinel to a skip', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      id: '', errors: ['All included players are not subscribed'],
    })));
    expect(await sendOneSignalPush(configuredEnv(), message)).toEqual({ kind: 'no_subscriptions' });
  });

  it('treats malformed and unknown 200 responses as uncertain retryable outcomes', async () => {
    const responses = [
      new Response('{not-json', { status: 200 }),
      Response.json({}),
      Response.json({ id: '', errors: ['No subscribed targets'] }),
      Response.json({ id: 'not-a-provider-uuid' }),
    ];
    for (const response of responses) {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => response));
      expect(await sendOneSignalPush(configuredEnv(), message)).toMatchObject({
        kind: 'failure', retryable: true, uncertain: true,
      });
    }
  });

  it('honors Retry-After for 429 and treats credentials/configuration errors as terminal', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('{}', {
      status: 429,
      headers: { 'retry-after': '17' },
    })));
    expect(await sendOneSignalPush(configuredEnv(), message)).toMatchObject({
      kind: 'failure', code: 'push_rate_limited', retryable: true, retryAfterMs: 17_000, uncertain: false,
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 })));
    expect(await sendOneSignalPush(configuredEnv(), message)).toMatchObject({
      kind: 'failure', code: 'push_http_401', retryable: false, uncertain: false,
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('{}', {
      status: 503,
      headers: { 'retry-after': '23' },
    })));
    expect(await sendOneSignalPush(configuredEnv(), message)).toMatchObject({
      kind: 'failure', code: 'push_http_503', retryable: true, retryAfterMs: 23_000, uncertain: true,
    });
  });

  it('bounds a provider request that never settles and marks the outcome uncertain', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined)));
    const pending = sendOneSignalPush(configuredEnv(), message);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toMatchObject({
      kind: 'failure', code: 'push_timeout', retryable: true, uncertain: true,
    });
  });

  it('does not call the provider when either required configuration name is absent', async () => {
    const mockFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', mockFetch);
    const env = { ONESIGNAL_APP_ID: 'synthetic-app-id' } as Env;
    expect(await sendOneSignalPush(env, message)).toMatchObject({
      kind: 'failure', code: 'push_provider_unconfigured', retryable: false, uncertain: false,
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
