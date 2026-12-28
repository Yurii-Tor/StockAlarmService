import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api } from '../../worker/src/routes/app';

const ORIGIN = 'http://localhost:8787';

interface SignedInUser {
  cookie: string;
  id: string;
}

async function signIn(email: string): Promise<SignedInUser> {
  await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, callbackURL: '/' }),
  });
  const verification = await env.DB.prepare(
    'SELECT identifier FROM verifications ORDER BY created_at DESC LIMIT 1',
  ).first<{ identifier: string }>();
  if (!verification) throw new Error('The local sign-in fixture did not create a verification token.');

  const verified = await SELF.fetch(
    `${ORIGIN}/api/v1/auth/magic-link/verify?token=${encodeURIComponent(verification.identifier)}&callbackURL=/`,
    { redirect: 'manual' },
  );
  const cookie = verified.headers.getSetCookie().find((value) => value.includes('session_token'))?.split(';')[0];
  if (!cookie) throw new Error('The local sign-in fixture did not issue a session cookie.');
  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  if (!user) throw new Error('The local sign-in fixture did not create a user.');
  return { cookie, id: user.id };
}

function liveEnv(ownerId?: string): Cloudflare.Env {
  return {
    ...env,
    DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
    ALPHA_VANTAGE_API_KEY: 'synthetic-alpha-http-owner-test',
    PRICE_EVENTS_LIVE_ENABLED: 'true',
    PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
    PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
    PRICE_EVENTS_OWNER_USER_ID: ownerId,
  } as Cloudflare.Env;
}

function disabledEnv(ownerId?: string): Cloudflare.Env {
  return {
    ...env,
    DAILY_PRICE_DATA_PROVIDER: 'disabled',
    ALPHA_VANTAGE_API_KEY: '',
    PRICE_EVENTS_LIVE_ENABLED: 'false',
    PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'false',
    PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'false',
    PRICE_EVENTS_OWNER_USER_ID: ownerId,
  } as Cloudflare.Env;
}

async function request(path: string, method: string, cookie?: string, body?: unknown, ownerId?: string) {
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (typeof body !== 'undefined') headers.set('content-type', 'application/json');
  const response = await api.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(typeof body === 'undefined' ? {} : { body: JSON.stringify(body) }),
  }), liveEnv(ownerId));
  return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null };
}

async function requestWithEnv(
  path: string,
  method: string,
  cookie: string | undefined,
  body: unknown,
  selectedEnv: Cloudflare.Env,
) {
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (typeof body !== 'undefined') headers.set('content-type', 'application/json');
  const response = await api.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(typeof body === 'undefined' ? {} : { body: JSON.stringify(body) }),
  }), selectedEnv);
  return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null };
}

describe('live daily price HTTP owner gate', () => {
  it('fails closed for missing owner config, denies other and anonymous users, and lets only the configured owner proceed', async () => {
    const suffix = crypto.randomUUID();
    const owner = await signIn(`price-owner-${suffix}@example.test`);
    const other = await signIn(`price-other-${suffix}@example.test`);
    const eventPath = `/price-events/${crypto.randomUUID()}`;
    const retryPath = `${eventPath}/email-retry`;

    const noOwner = await request(eventPath, 'GET', owner.cookie);
    expect(noOwner.status).toBe(503);
    expect(noOwner.body).toMatchObject({ code: 'price_feature_unavailable', detail: 'Daily price alerts are not active yet.' });
    expect(noOwner.body?.detail).not.toContain('PRICE_EVENTS_OWNER_USER_ID');

    expect((await request(eventPath, 'GET', other.cookie, undefined, owner.id)).status).toBe(403);
    expect((await request(eventPath, 'GET', undefined, undefined, owner.id)).status).toBe(401);
    expect((await request(eventPath, 'GET', owner.cookie, undefined, owner.id)).status).toBe(404);

    const retryBody = { confirmDuplicateRisk: true };
    expect((await request(retryPath, 'POST', owner.cookie, retryBody)).status).toBe(503);
    expect((await request(retryPath, 'POST', other.cookie, retryBody, owner.id)).status).toBe(403);
    expect((await request(retryPath, 'POST', undefined, retryBody, owner.id)).status).toBe(401);
    expect((await request(retryPath, 'POST', owner.cookie, retryBody, owner.id)).status).toBe(404);
  });

  it('keeps fake simulation available without setting a live owner ID', async () => {
    const owner = await signIn(`price-simulation-${crypto.randomUUID()}@example.test`);
    const response = await api.fetch(
      new Request(`${ORIGIN}/price-events/${crypto.randomUUID()}`, { headers: { cookie: owner.cookie } }),
      env,
    );
    expect(response.status).toBe(404);
  });

  it('marks only the deliberate disabled provider gate as unavailable and keeps auth failures distinct', async () => {
    const owner = await signIn(`price-disabled-${crypto.randomUUID()}@example.test`);
    const path = `/investment-items/${crypto.randomUUID()}/price-rules`;
    const disabled = disabledEnv();

    const unauthenticated = await requestWithEnv(path, 'GET', undefined, undefined, disabled);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body?.code).toBeUndefined();

    const inactive = await requestWithEnv(path, 'GET', owner.cookie, undefined, disabled);
    expect(inactive.status).toBe(503);
    expect(inactive.body).toMatchObject({ code: 'price_feature_unavailable', detail: 'Daily price alerts are not active yet.' });
    expect(inactive.body?.detail).not.toContain('PRICE_EVENTS_OWNER_USER_ID');

    const unavailableMutation = await requestWithEnv(path, 'POST', owner.cookie, {
      direction: 'upper', threshold: '100', currency: 'USD', versionId: 'unused', channels: ['in_app'],
    }, disabled);
    expect(unavailableMutation.status).toBe(503);
    expect(unavailableMutation.body?.code).toBe('price_feature_unavailable');

    const wrongOwner = await requestWithEnv(path, 'GET', owner.cookie, undefined, disabledEnv('another-owner'));
    expect(wrongOwner.status).toBe(403);
    expect(wrongOwner.body?.code).toBeUndefined();
  });
});

describe('daily provider denial revalidation admin route', () => {
  it('requires the existing admin bearer token and explicit corrected-configuration confirmation', async () => {
    const path = '/admin/daily-price-providers/alpaca/revalidate';
    const token = 'synthetic-admin-token-for-route-test';
    const headersFor = (authorization?: string, includeBody = true) => {
      const headers = new Headers();
      if (authorization) headers.set('authorization', authorization);
      if (includeBody) headers.set('content-type', 'application/json');
      return headers;
    };
    const send = async (selectedEnv: Cloudflare.Env, authorization?: string, body?: unknown) => {
      const headers = headersFor(authorization, typeof body !== 'undefined');
      return api.fetch(new Request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers,
        ...(typeof body === 'undefined' ? {} : { body: JSON.stringify(body) }),
      }), selectedEnv);
    };

    expect((await send(env)).status).toBe(404);
    const tokenEnv = { ...env, ADMIN_TOKEN: token } as Cloudflare.Env;
    expect((await send(tokenEnv, 'Bearer wrong-token', { confirmCorrectedConfiguration: true })).status).toBe(401);
    expect((await send(tokenEnv, `Bearer ${token}`, {})).status).toBe(422);

    const namespaceName = `f010-admin-route-${crypto.randomUUID()}`;
    const isolatedDispatcher = {
      idFromName: () => env.DISPATCHER.idFromName(namespaceName),
      get: (id: ReturnType<typeof env.DISPATCHER.idFromName>) => env.DISPATCHER.get(id),
    } as unknown as Cloudflare.Env['DISPATCHER'];
    const isolatedEnv = {
      ...env,
      ADMIN_TOKEN: token,
      DISPATCHER: isolatedDispatcher,
    } as Cloudflare.Env;
    const response = await send(isolatedEnv, `Bearer ${token}`, { confirmCorrectedConfiguration: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      cleared: false, provider: 'alpaca', requeuedListingCount: 0, requeuedRuleCount: 0,
    });
  });
});
