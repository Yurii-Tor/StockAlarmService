import type { Env } from '../../env';

export interface OneSignalPushMessage {
  appId: string;
  subscriptionIds: string[];
  idempotencyKey: string;
  title: string;
  body: string;
  url: string;
  iconUrl: string;
}

export type OneSignalPushResult =
  | { kind: 'accepted'; providerMessageId: string }
  | { kind: 'no_subscriptions' }
  | { kind: 'failure'; code: string; retryable: boolean; retryAfterMs: number | null; uncertain: boolean };

const REQUEST_TIMEOUT_MS = 10_000;
const NO_SUBSCRIBED_TARGETS = 'All included players are not subscribed';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function retryAfterMs(value: string | null, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Sends one server-authorized, subscription-targeted OneSignal request. */
export async function sendOneSignalPush(
  env: Env,
  message: OneSignalPushMessage,
): Promise<OneSignalPushResult> {
  if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_API_KEY) {
    return {
      kind: 'failure', code: 'push_provider_unconfigured', retryable: false,
      retryAfterMs: null, uncertain: false,
    };
  }

  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error('onesignal_request_timeout'));
    }, REQUEST_TIMEOUT_MS);
  });
  const request = (async (): Promise<OneSignalPushResult> => {
    const response = await fetch('https://api.onesignal.com/notifications', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: `Key ${env.ONESIGNAL_REST_API_KEY}`,
        'content-type': 'application/json; charset=utf-8',
        accept: 'application/json',
      },
      body: JSON.stringify({
        app_id: message.appId,
        target_channel: 'push',
        include_subscription_ids: message.subscriptionIds,
        headings: { en: message.title },
        contents: { en: message.body },
        url: message.url,
        chrome_web_icon: message.iconUrl,
        idempotency_key: message.idempotencyKey,
      }),
    });

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      return {
        kind: 'failure',
        code: response.status === 429 ? 'push_rate_limited' : `push_http_${response.status}`,
        retryable,
        retryAfterMs: retryable ? retryAfterMs(response.headers.get('retry-after'), Date.now()) : null,
        uncertain: response.status >= 500,
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await response.text()) as unknown;
    } catch {
      return { kind: 'failure', code: 'push_response_unreadable', retryable: true, retryAfterMs: null, uncertain: true };
    }
    const body = record(payload);
    if (body?.id === '' && Array.isArray(body.errors) && body.errors.length === 1 && body.errors[0] === NO_SUBSCRIBED_TARGETS) {
      return { kind: 'no_subscriptions' };
    }
    if (typeof body?.id === 'string' && UUID_PATTERN.test(body.id)) {
      return { kind: 'accepted', providerMessageId: body.id };
    }
    return { kind: 'failure', code: 'push_response_unrecognized', retryable: true, retryAfterMs: null, uncertain: true };
  })();

  try {
    return await Promise.race([request, timeout]);
  } catch (error) {
    const timedOut = error instanceof Error && error.message === 'onesignal_request_timeout';
    return {
      kind: 'failure',
      code: timedOut ? 'push_timeout' : 'push_transport_error',
      retryable: true,
      retryAfterMs: null,
      uncertain: true,
    };
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}
