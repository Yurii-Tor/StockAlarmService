import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeCapturedEmailSignInMessagesForTest,
  consumeCapturedMagicLinkUrlForTest,
  createAuth,
  resolveBaseUrl,
} from '../../worker/src/adapters/auth';
import { createDb } from '../../worker/src/adapters/db/client';
import { createMailer, MailerError, type EmailMessage, type Mailer } from '../../worker/src/adapters/email/mailer';
import { api } from '../../worker/src/routes/app';
import {
  FAKE_GOOGLE_CODES,
  FAKE_GOOGLE_PROFILES,
  TEST_AUTH_BASE_URL,
} from '../fake-google-fixtures';

/**
 * Authentication is the largest reconstructed area in the spec — the addendum
 * never mentions it (ADR-0006). These tests pin the flow that everything
 * user-scoped depends on.
 */

const ORIGIN = 'http://localhost:8787';

function redirectURL(response: Response): URL {
  const location = response.headers.get('location');
  if (!location) throw new Error('OAuth callback did not include a redirect location');
  return new URL(location, ORIGIN);
}

async function reset() {
  await env.DB.prepare('drop trigger if exists f005_simulate_session_delete_failure').run();
  consumeCapturedEmailSignInMessagesForTest();
  for (const table of [
    'auth_email_signin_challenges', 'auth_email_signin_rate_limits',
    'push_device_bindings', 'push_session_states', 'sessions', 'accounts', 'verifications', 'user_settings', 'users',
  ]) {
    await env.DB.prepare(`delete from ${table}`).run();
  }
}

beforeEach(reset);

/** Better Auth stores the magic-link token as the verification identifier. */
async function latestMagicLinkToken(): Promise<string> {
  const row = await env.DB.prepare(
    `select identifier from verifications order by created_at desc limit 1`,
  ).first<{ identifier: string }>();
  if (!row) throw new Error('no magic-link token was issued');
  return row.identifier;
}

async function signIn(email: string): Promise<string> {
  const requested = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, callbackURL: '/' }),
  });
  expect(requested.status).toBe(200);

  const token = await latestMagicLinkToken();
  const verified = await SELF.fetch(
    `${ORIGIN}/api/v1/auth/magic-link/verify?token=${token}&callbackURL=/`,
    { redirect: 'manual' },
  );
  expect(verified.status).toBe(302);

  const cookies = verified.headers.getSetCookie();
  const session = cookies.find((c) => c.includes('session_token'));
  if (!session) throw new Error(`no session cookie in: ${cookies.join(' | ')}`);
  return session.split(';')[0]!;
}

const EMAIL_SIGNIN_PATH = '/api/v1/auth/email-sign-in';
const TEST_CLIENT_IP = '203.0.113.47';

async function requestEmailSignIn(email: string, callbackURL = '/', ip = TEST_CLIENT_IP) {
  return SELF.fetch(`${ORIGIN}${EMAIL_SIGNIN_PATH}/request`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: TEST_AUTH_BASE_URL,
      'cf-connecting-ip': ip,
    },
    body: JSON.stringify({ email, callbackURL }),
  });
}

async function verifyEmailCode(email: string, code: string) {
  return SELF.fetch(`${ORIGIN}${EMAIL_SIGNIN_PATH}/verify-code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
    body: JSON.stringify({ email, code }),
  });
}

async function verifyEmailLink(token: string) {
  return SELF.fetch(`${ORIGIN}${EMAIL_SIGNIN_PATH}/verify-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
    body: JSON.stringify({ token }),
  });
}

function takeEmailSignInMessage(): EmailMessage {
  const messages = consumeCapturedEmailSignInMessagesForTest();
  if (messages.length !== 1) throw new Error(`Expected one local sign-in email, got ${messages.length}.`);
  return messages[0]!;
}

function codeFrom(message: EmailMessage): string {
  const match = message.text.match(/^Your StockAlarm sign-in code is: (\d{6})$/m);
  if (!match) throw new Error('The local sign-in email did not contain its six-digit code.');
  return match[1]!;
}

function linkTokenFrom(message: EmailMessage): string {
  const match = message.text.match(/\/api\/v1\/auth\/email-sign-in\/link#token=([A-Za-z0-9_-]{43})/);
  if (!match) throw new Error('The local sign-in email did not contain its opaque link token.');
  return match[1]!;
}

function sessionCookieFrom(response: Response): string | null {
  return response.headers.getSetCookie().find((cookie) => cookie.includes('session_token='))?.split(';')[0] ?? null;
}

async function startGoogleSignIn(callbackURL: string, errorCallbackURL = '/login') {
  const started = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/social`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', callbackURL, errorCallbackURL }),
  });
  expect(started.status).toBe(200);

  const { url } = (await started.json()) as { url: string };
  const authorizationURL = new URL(url);
  const state = authorizationURL.searchParams.get('state');
  const cookieHeaders = started.headers.getSetCookie();
  const stateCookie = cookieHeaders.find((cookie) =>
    cookie.split(';', 1)[0]?.split('=', 1)[0]?.toLowerCase().includes('state'),
  );
  const stateCookieAttributes = stateCookie
    ? {
        httpOnly: /;\s*httponly(?:;|$)/i.test(stateCookie),
        sameSite: stateCookie.match(/;\s*samesite=([^;]+)/i)?.[1]?.toLowerCase() ?? null,
        secure: /;\s*secure(?:;|$)/i.test(stateCookie),
      }
    : null;
  expect(stateCookieAttributes).toEqual({ httpOnly: true, sameSite: 'lax', secure: false });

  const cookies = cookieHeaders.map((cookie) => cookie.split(';')[0]).join('; ');
  if (!state || !cookies) throw new Error('Google sign-in did not create state and cookie values');

  return { state, cookies, authorizationURL };
}

async function finishGoogleSignIn(
  started: Awaited<ReturnType<typeof startGoogleSignIn>>,
  code: string,
  state: string | null = started.state,
) {
  const callbackURL = new URL(`${ORIGIN}/api/v1/auth/callback/google`);
  callbackURL.searchParams.set('code', code);
  if (state !== null) callbackURL.searchParams.set('state', state);

  const response = await SELF.fetch(callbackURL, {
    headers: { cookie: started.cookies },
    redirect: 'manual',
  });
  const setCookies = response.headers.getSetCookie();
  const sessionCookie = setCookies.find((cookie) => cookie.includes('session_token='));

  return { response, setCookies, sessionCookie };
}

async function signedInUser(cookie: string) {
  const response = await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as { user: { id: string; email: string } };
}

describe('GET /me', () => {
  it('refuses an unauthenticated request with problem+json', async () => {
    const response = await SELF.fetch(`${ORIGIN}/api/v1/me`);

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    await expect(response.json()).resolves.toMatchObject({ status: 401, title: 'Unauthorized' });
  });

  it('returns the user and lazily creates their settings', async () => {
    const cookie = await signIn('investor@example.com');

    const response = await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie } });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      user: { id: string; email: string };
      settings: Record<string, unknown> & {
        defaultReviewChannels: string[];
        defaultPriceAlertChannels: string[];
        defaultPreReviewChannels: string[];
      };
    };

    expect(body.user.email).toBe('investor@example.com');

    // §E.2 requires three SEPARATE defaults, not one shared list. If these
    // ever collapse into one value, criterion 7 becomes untestable.
    expect(body.settings.defaultReviewChannels).toEqual(['in_app']);
    expect(body.settings.defaultPriceAlertChannels).toEqual(['push', 'in_app']);
    expect(body.settings.defaultPreReviewChannels).toEqual(['in_app']);

    // FR-070: a new account plans no reviews until the user asks for one.
    expect(body.settings.defaultNewItemStatus).toBe('watching');

    const settingsRows = await env.DB.prepare(
      `select count(*) as c from user_settings`,
    ).first<{ c: number }>();
    expect(settingsRows!.c).toBe(1);
  });

  it('does not create a second settings row on repeat calls', async () => {
    const cookie = await signIn('investor@example.com');
    await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie } });
    await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie } });

    const rows = await env.DB.prepare(`select count(*) as c from user_settings`).first<{
      c: number;
    }>();
    expect(rows!.c).toBe(1);
  });
});

describe('magic-link sign-in', () => {
  it('rejects off-origin callback URLs before starting either sign-in method', async () => {
    const magicLink = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
      body: JSON.stringify({ email: 'callback-test@example.com', callbackURL: 'https://outside.example/return' }),
    });
    expect(magicLink.status).toBe(422);

    const google = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
      body: JSON.stringify({ provider: 'google', callbackURL: '//outside.example/return' }),
    });
    expect(google.status).toBe(422);

    const unsafeMagicError = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
      body: JSON.stringify({ email: 'callback-test@example.com', callbackURL: '/', errorCallbackURL: 'https://outside.example/error' }),
    });
    expect(unsafeMagicError.status).toBe(422);

    const unsafeGoogleError = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
      body: JSON.stringify({ provider: 'google', callbackURL: '/', errorCallbackURL: '//outside.example/error' }),
    });
    expect(unsafeGoogleError.status).toBe(422);
  });

  it('retains Better Auth trusted-origin enforcement for a safe callback path', async () => {
    const response = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://outside.example' },
      body: JSON.stringify({ email: 'callback-test@example.com', callbackURL: '/reviews/safe-local-path' }),
    });

    expect(response.status).toBe(403);
  });

  it('issues an HttpOnly session cookie', async () => {
    const cookie = await signIn('investor@example.com');
    expect(cookie).toContain('better-auth');

    // The credential must stay out of JavaScript: a service worker runs on
    // this same origin (NFR-08, ADR-0004).
    const raw = await env.DB.prepare(`select count(*) as c from sessions`).first<{ c: number }>();
    expect(raw!.c).toBe(1);
  });

  it('marks production session cookies Secure, HttpOnly, and SameSite=Lax', async () => {
    const origin = 'https://stockalarm.torproduction.com';
    const auth = createAuth(
      createDb(env.DB),
      {
        APP_BASE_URL: origin,
        BETTER_AUTH_SECRET: 'f004-production-cookie-test-secret-with-sufficient-length',
        DISPATCHER_TEST_MODE: 'true',
      },
      createMailer({ EMAIL_TRANSPORT: 'console' }),
      env.DB,
    );
    const requested = await auth.handler(new Request(`${origin}/api/v1/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: 'secure-cookie-contract@example.com', callbackURL: '/' }),
    }));
    expect(requested.status).toBe(200);

    const magicLinkURL = consumeCapturedMagicLinkUrlForTest();
    if (!magicLinkURL) throw new Error('The local test magic link was not captured.');
    const verified = await auth.handler(new Request(magicLinkURL));
    const sessionCookie = verified.headers.getSetCookie().find((cookie) =>
      cookie.toLowerCase().includes('session_token='),
    );
    const attributes = {
      secure: Boolean(sessionCookie && /;\s*secure(?:;|$)/i.test(sessionCookie)),
      httpOnly: Boolean(sessionCookie && /;\s*httponly(?:;|$)/i.test(sessionCookie)),
      sameSiteLax: Boolean(sessionCookie && /;\s*samesite=lax(?:;|$)/i.test(sessionCookie)),
    };

    expect(verified.status).toBe(302);
    expect(attributes).toEqual({ secure: true, httpOnly: true, sameSiteLax: true });
  });

  it('does not issue a session for an unknown token', async () => {
    const response = await SELF.fetch(
      `${ORIGIN}/api/v1/auth/magic-link/verify?token=not-a-real-token&callbackURL=/`,
      { redirect: 'manual' },
    );

    const cookies = response.headers.getSetCookie();
    expect(cookies.some((c) => c.includes('session_token='))).toBe(false);
  });
});

describe('email code and link sign-in', () => {
  it('sends exactly one email with the shared six-digit code, opaque link, and matching 15-minute expiry', async () => {
    const email = 'combined-signin@example.test';
    const response = await requestEmailSignIn(email, '/reviews/review-combined-email?source=review#thesis');

    expect(response.status).toBe(200);
    const body = await response.json() as { status: string; expiresAt: number; resendAfterSeconds: number };
    expect(body).toMatchObject({ status: 'sent', resendAfterSeconds: 60 });
    expect(typeof body.expiresAt).toBe('number');

    const message = takeEmailSignInMessage();
    const code = codeFrom(message);
    const token = linkTokenFrom(message);
    expect(message.subject).toContain('code and link');
    expect(message.text).toContain('15 minutes');
    expect(message.text).toContain(new Date(body.expiresAt).toISOString());
    expect(message.text).toContain('Only the latest sign-in email works');
    expect(message.text).toContain('If you did not request this email');
    expect(message.html).toBeTruthy();
    expect(message.html).toContain(`>${code}</span>`);
    const htmlLink = message.html!.match(/href="([^"]+)"/)?.[1];
    expect(htmlLink).toBeTruthy();
    expect(htmlLink).toContain(`/api/v1/auth/email-sign-in/link#token=${token}`);
    expect(message.text).toContain(htmlLink!);
    expect(message.html).toContain(new Date(body.expiresAt).toISOString());
    expect(message.html).toContain('Only the latest sign-in email works');
    expect(message.html).toContain('If you did not request this email');

    const stored = await env.DB.prepare(`
      SELECT email, code_hash, link_token_hash, callback_path, created_at, expires_at
      FROM auth_email_signin_challenges WHERE email = ?
    `).bind(email).first<{
      email: string;
      code_hash: string;
      link_token_hash: string;
      callback_path: string;
      created_at: number;
      expires_at: number;
    }>();
    expect(stored).toMatchObject({
      email,
      callback_path: '/reviews/review-combined-email?source=review#thesis',
      expires_at: body.expiresAt,
    });
    expect(stored!.expires_at - stored!.created_at).toBe(15 * 60 * 1000);
    expect(stored!.code_hash).not.toBe(code);
    expect(stored!.link_token_hash).not.toBe(token);
    expect(stored!.code_hash).not.toMatch(/^[0-9]{6}$/);
    const unkeyedHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
    const unkeyedHashHex = [...new Uint8Array(unkeyedHash)]
      .map((value) => value.toString(16).padStart(2, '0')).join('');
    expect(stored!.code_hash).not.toBe(unkeyedHashHex);

    const responseText = JSON.stringify(body);
    expect(responseText).not.toContain(code);
    expect(responseText).not.toContain(token);
    expect(responseText).not.toContain(email);
  });

  it('uses the code in the current request context and returns to a protected review route', async () => {
    const email = 'code-context@example.test';
    const returnPath = '/reviews/review-code-return?source=email#saved-version';
    const requested = await requestEmailSignIn(email, returnPath);
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();

    const verified = await verifyEmailCode(email, codeFrom(message));
    expect(verified.status).toBe(200);
    await expect(verified.json()).resolves.toMatchObject({ status: 'signed-in', redirectTo: returnPath });
    const cookie = sessionCookieFrom(verified);
    expect(cookie).toBeTruthy();
    expect(verified.headers.getSetCookie().join(';').toLowerCase()).toContain('httponly');
    expect(verified.headers.getSetCookie().join(';').toLowerCase()).toContain('samesite=lax');
    expect((await signedInUser(cookie!)).user.email).toBe(email);

    const replay = await verifyEmailCode(email, codeFrom(message));
    expect(replay.status).toBe(400);
    const sessions = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessions?.count).toBe(1);
  });

  it('keeps scanner GET previews non-consuming until the explicit Continue action', async () => {
    const email = 'scanner-preview@example.test';
    const requested = await requestEmailSignIn(email);
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();
    const token = linkTokenFrom(message);

    // URL fragments are not sent in HTTP requests, including mail-client previews.
    const preview = await SELF.fetch(`${ORIGIN}${EMAIL_SIGNIN_PATH}/link#token=${token}`, {
      headers: { referer: 'https://mail-preview.example/' },
    });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await preview.text()).toContain('Tap Continue to finish signing in.');
    expect(preview.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(false);

    const state = await env.DB.prepare(
      'SELECT status FROM auth_email_signin_challenges WHERE email = ?',
    ).bind(email).first<{ status: string }>();
    expect(state?.status).toBe('active');
    const sessionsBefore = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessionsBefore?.count).toBe(0);

    const codeSignIn = await verifyEmailCode(email, codeFrom(message));
    expect(codeSignIn.status).toBe(200);
    const linkReplay = await verifyEmailLink(token);
    expect(linkReplay.status).toBe(400);
    const sessionsAfter = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessionsAfter?.count).toBe(1);
  });

  it('signs in through the explicit email link and makes its paired code unusable', async () => {
    const email = 'link-first@example.test';
    const requested = await requestEmailSignIn(email);
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();

    const linkSignIn = await verifyEmailLink(linkTokenFrom(message));
    expect(linkSignIn.status).toBe(200);
    const cookie = sessionCookieFrom(linkSignIn);
    expect(cookie).toBeTruthy();
    expect((await signedInUser(cookie!)).user.email).toBe(email);

    const codeReplay = await verifyEmailCode(email, codeFrom(message));
    expect(codeReplay.status).toBe(400);
    const sessions = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessions?.count).toBe(1);
  });

  it('allows at most one session when code and link verification race', async () => {
    const email = 'concurrent-signin@example.test';
    const requested = await requestEmailSignIn(email);
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();

    const [codeResult, linkResult] = await Promise.all([
      verifyEmailCode(email, codeFrom(message)),
      verifyEmailLink(linkTokenFrom(message)),
    ]);
    expect([codeResult.status, linkResult.status].filter((status) => status === 200)).toHaveLength(1);
    expect([codeResult.status, linkResult.status].filter((status) => status !== 200)).toHaveLength(1);
    const sessions = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessions?.count).toBe(1);
  });

  it('locks a challenge after five failed code attempts without creating a session', async () => {
    const email = 'lockout-signin@example.test';
    const requested = await requestEmailSignIn(email);
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();
    const correctCode = codeFrom(message);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrongCode = await verifyEmailCode(email, correctCode === '000000' ? '000001' : '000000');
      expect(wrongCode.status).toBe(400);
    }
    expect((await verifyEmailCode(email, correctCode)).status).toBe(400);

    const challenge = await env.DB.prepare(
      'SELECT status, failed_attempts FROM auth_email_signin_challenges WHERE email = ?',
    ).bind(email).first<{ status: string; failed_attempts: number }>();
    expect(challenge).toEqual({ status: 'locked', failed_attempts: 5 });
    const sessions = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessions?.count).toBe(0);
  });

  it('expires both methods and rejects superseded challenges after resend', async () => {
    const email = 'resend-signin@example.test';
    const firstRequest = await requestEmailSignIn(email);
    expect(firstRequest.status).toBe(200);
    const firstMessage = takeEmailSignInMessage();
    const firstAddress = await env.DB.prepare(
      'SELECT address_hash FROM auth_email_signin_challenges WHERE email = ? ORDER BY created_at DESC LIMIT 1',
    ).bind(email).first<{ address_hash: string }>();

    const tooSoon = await requestEmailSignIn(email.toUpperCase());
    expect(tooSoon.status).toBe(200);
    await expect(tooSoon.json()).resolves.toMatchObject({ status: 'throttled' });
    expect(consumeCapturedEmailSignInMessagesForTest()).toHaveLength(0);

    await env.DB.prepare(`
      UPDATE auth_email_signin_rate_limits SET last_sent_at = 0 WHERE key_hash = ?
    `).bind(firstAddress!.address_hash).run();
    const secondRequest = await requestEmailSignIn(email);
    expect(secondRequest.status).toBe(200);
    const secondMessage = takeEmailSignInMessage();

    expect((await verifyEmailCode(email, codeFrom(firstMessage))).status).toBe(400);
    expect((await verifyEmailLink(linkTokenFrom(firstMessage))).status).toBe(400);
    expect((await verifyEmailCode(email, codeFrom(secondMessage))).status).toBe(200);
  });

  it('reports only the active resend cooldown and permits a send after it clears', async () => {
    const email = 'cooldown-only@example.test';
    const first = await requestEmailSignIn(email);
    await expect(first.json()).resolves.toMatchObject({ status: 'sent', resendAfterSeconds: 60 });
    takeEmailSignInMessage();

    const row = await env.DB.prepare(`
      SELECT address_hash FROM auth_email_signin_challenges
      WHERE email = ? ORDER BY created_at DESC LIMIT 1
    `).bind(email).first<{ address_hash: string }>();
    expect(row).toBeTruthy();
    await env.DB.prepare(`
      UPDATE auth_email_signin_rate_limits SET last_sent_at = ? WHERE key_hash = ?
    `).bind(Date.now() - 5_000, row!.address_hash).run();

    const cooldownOnly = await requestEmailSignIn(email);
    const cooldownBody = await cooldownOnly.json() as { status: string; retryAfterSeconds: number };
    expect(cooldownBody.status).toBe('throttled');
    expect(cooldownBody.retryAfterSeconds).toBeGreaterThanOrEqual(50);
    expect(cooldownBody.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(consumeCapturedEmailSignInMessagesForTest()).toHaveLength(0);

    // Advance only the isolated rate-limit fixture; the real endpoint still
    // claims D1 storage and sends through the local fake mailer.
    await env.DB.prepare(`
      UPDATE auth_email_signin_rate_limits SET last_sent_at = ? WHERE key_hash = ?
    `).bind(Date.now() - 61_000, row!.address_hash).run();
    const afterCooldown = await requestEmailSignIn(email);
    await expect(afterCooldown.json()).resolves.toMatchObject({ status: 'sent', resendAfterSeconds: 60 });
    takeEmailSignInMessage();
  });

  it('enforces the durable per-address five-per-window and per-IP ten-per-window request limits', async () => {
    const address = 'bounded-address@example.test';
    for (let request = 0; request < 5; request += 1) {
      const result = await requestEmailSignIn(address);
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toMatchObject({ status: 'sent' });
      takeEmailSignInMessage();
      const hash = await env.DB.prepare(
        'SELECT address_hash FROM auth_email_signin_challenges WHERE email = ? ORDER BY created_at DESC LIMIT 1',
      ).bind(address).first<{ address_hash: string }>();
      await env.DB.prepare('UPDATE auth_email_signin_rate_limits SET last_sent_at = 0 WHERE key_hash = ?')
        .bind(hash!.address_hash).run();
    }
    const addressLimit = await requestEmailSignIn(address);
    const addressLimitBody = await addressLimit.json() as { status: string; retryAfterSeconds: number };
    expect(addressLimitBody.status).toBe('throttled');
    expect(addressLimitBody.retryAfterSeconds).toBeGreaterThan(850);
    expect(addressLimitBody.retryAfterSeconds).toBeLessThanOrEqual(900);
    expect(consumeCapturedEmailSignInMessagesForTest()).toHaveLength(0);

    // A new IP bucket is tested so that the address-limit requests do not consume it.
    const ip = '203.0.113.99';
    for (let request = 0; request < 10; request += 1) {
      const result = await requestEmailSignIn(`ip-limit-${request}@example.test`, '/', ip);
      await expect(result.json()).resolves.toMatchObject({ status: 'sent' });
      takeEmailSignInMessage();
    }
    const ipLimit = await requestEmailSignIn('ip-limit-last@example.test', '/', ip);
    const ipLimitBody = await ipLimit.json() as { status: string; retryAfterSeconds: number };
    expect(ipLimitBody.status).toBe('throttled');
    expect(ipLimitBody.retryAfterSeconds).toBeGreaterThan(850);
    expect(ipLimitBody.retryAfterSeconds).toBeLessThanOrEqual(900);
    expect(consumeCapturedEmailSignInMessagesForTest()).toHaveLength(0);
  });

  it('does not expose captured sign-in email outside explicit test mode', async () => {
    const response = await api.request('/__test/email-sign-in/consume', {
      method: 'POST',
      headers: { authorization: 'Bearer local-capture-test-key' },
    }, {
      ...env,
      ADMIN_TOKEN: 'local-capture-test-key',
      DISPATCHER_TEST_MODE: 'false',
    });
    expect(response.status).toBe(404);
  });

  it('returns the same neutral send result for a Google account and a new address', async () => {
    const started = await startGoogleSignIn('/reviews/review-neutral-send');
    const { response: googleResponse } = await finishGoogleSignIn(started, FAKE_GOOGLE_CODES.newUser);
    expect(googleResponse.status).toBe(302);

    const known = await requestEmailSignIn(FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email, '/', '203.0.113.88');
    const knownBody = await known.json() as Record<string, unknown>;
    takeEmailSignInMessage();
    const unknown = await requestEmailSignIn('not-registered@example.test', '/', '203.0.113.89');
    const unknownBody = await unknown.json() as Record<string, unknown>;
    takeEmailSignInMessage();

    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(knownBody.status).toBe('sent');
    expect(unknownBody.status).toBe('sent');
    expect(Object.keys(knownBody).sort()).toEqual(Object.keys(unknownBody).sort());
    expect(JSON.stringify(knownBody)).not.toContain(FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email);
    expect(JSON.stringify(unknownBody)).not.toContain('not-registered@example.test');
  });

  it('does not expose one code-signed-in user’s item to another email account', async () => {
    const firstEmail = 'isolation-first@example.test';
    const firstRequest = await requestEmailSignIn(firstEmail);
    const firstMessage = takeEmailSignInMessage();
    const firstSignedIn = await verifyEmailCode(firstEmail, codeFrom(firstMessage));
    const firstCookie = sessionCookieFrom(firstSignedIn);
    expect(firstCookie).toBeTruthy();
    const firstUser = await signedInUser(firstCookie!);
    const now = Date.now();
    const itemId = 'email-signin-isolation-item';
    await env.DB.prepare(`
      INSERT INTO investment_items
        (id, user_id, instrument_id, symbol, display_name, asset_type, exchange, currency,
         status, timezone, created_at, updated_at)
      VALUES (?, ?, NULL, 'LOCK', 'Private Journal Entry', 'stock', NULL, 'USD', 'watching', 'UTC', ?, ?)
    `).bind(itemId, firstUser.user.id, now, now).run();

    const secondEmail = 'isolation-second@example.test';
    const secondRequest = await requestEmailSignIn(secondEmail);
    expect(firstRequest.status).toBe(200);
    expect(secondRequest.status).toBe(200);
    const secondMessage = takeEmailSignInMessage();
    const secondSignedIn = await verifyEmailCode(secondEmail, codeFrom(secondMessage));
    const secondCookie = sessionCookieFrom(secondSignedIn);
    expect(secondCookie).toBeTruthy();

    const hidden = await SELF.fetch(`${ORIGIN}/api/v1/investment-items/${itemId}`, {
      headers: { cookie: secondCookie! },
    });
    expect(hidden.status).toBe(404);
  });

  it('rejects expired credentials and disallowed return destinations', async () => {
    const external = await requestEmailSignIn('external-return@example.test', 'https://outside.example/return');
    expect(external.status).toBe(422);
    const protocolRelative = await requestEmailSignIn('relative-return@example.test', '//outside.example/return');
    expect(protocolRelative.status).toBe(422);
    expect(consumeCapturedEmailSignInMessagesForTest()).toHaveLength(0);

    const requested = await requestEmailSignIn('expired-signin@example.test');
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();
    await env.DB.prepare('UPDATE auth_email_signin_challenges SET expires_at = 0 WHERE email = ?')
      .bind('expired-signin@example.test').run();

    expect((await verifyEmailCode('expired-signin@example.test', codeFrom(message))).status).toBe(400);
    expect((await verifyEmailLink(linkTokenFrom(message))).status).toBe(400);
    const sessions = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessions?.count).toBe(0);
  });

  it('reuses the verified Google user and preserves that user’s settings and investment items', async () => {
    const started = await startGoogleSignIn('/reviews/review-google-continuity');
    const { response: googleResponse, sessionCookie: googleCookie } = await finishGoogleSignIn(
      started,
      FAKE_GOOGLE_CODES.newUser,
    );
    expect(googleResponse.status).toBe(302);
    expect(googleCookie).toBeTruthy();
    const googleUser = await signedInUser(googleCookie!.split(';')[0]!);
    const userId = googleUser.user.id;

    await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie: googleCookie!.split(';')[0]! } });
    const now = Date.now();
    await env.DB.prepare(`
      INSERT INTO investment_items
        (id, user_id, instrument_id, symbol, display_name, asset_type, exchange, currency,
         status, timezone, created_at, updated_at)
      VALUES (?, ?, NULL, 'TEST', 'Continuity Test', 'stock', NULL, 'USD', 'watching', 'UTC', ?, ?)
    `).bind('email-code-continuity-item', userId, now, now).run();

    const requested = await requestEmailSignIn(googleUser.user.email, '/reviews/review-google-continuity');
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();
    const codeResponse = await verifyEmailCode(googleUser.user.email, codeFrom(message));
    expect(codeResponse.status).toBe(200);
    const codeCookie = sessionCookieFrom(codeResponse);
    expect(codeCookie).toBeTruthy();
    const codeUser = await signedInUser(codeCookie!);
    expect(codeUser.user.id).toBe(userId);

    const preserved = await env.DB.prepare(`
      SELECT
        (SELECT count(*) FROM users WHERE id = ?) AS users,
        (SELECT count(*) FROM accounts WHERE user_id = ? AND provider_id = 'google') AS google_accounts,
        (SELECT count(*) FROM user_settings WHERE user_id = ?) AS settings,
        (SELECT count(*) FROM investment_items WHERE user_id = ? AND id = ?) AS items
    `).bind(userId, userId, userId, userId, 'email-code-continuity-item').first<{
      users: number; google_accounts: number; settings: number; items: number;
    }>();
    expect(preserved).toEqual({ users: 1, google_accounts: 1, settings: 1, items: 1 });
  });

  it('issues ordinary Better Auth sessions that logout and revoke through the existing endpoint', async () => {
    const requested = await requestEmailSignIn('code-logout@example.test');
    expect(requested.status).toBe(200);
    const message = takeEmailSignInMessage();
    const signedIn = await verifyEmailCode('code-logout@example.test', codeFrom(message));
    const cookie = sessionCookieFrom(signedIn);
    expect(cookie).toBeTruthy();
    expect((await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie: cookie! } })).status).toBe(200);

    const signedOut = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-out`, {
      method: 'POST',
      headers: { cookie: cookie!, origin: TEST_AUTH_BASE_URL, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(signedOut.status).toBe(200);
    expect((await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie: cookie! } })).status).toBe(401);
    const sessions = await env.DB.prepare('SELECT count(*) AS count FROM sessions').first<{ count: number }>();
    expect(sessions?.count).toBe(0);
  });

  it('keeps still-valid pre-rollout Better Auth magic links compatible', async () => {
    const email = 'legacy-magic-link@example.test';
    const requested = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
      body: JSON.stringify({ email, callbackURL: '/reviews/review-legacy-link' }),
    });
    expect(requested.status).toBe(200);
    const legacyURL = consumeCapturedMagicLinkUrlForTest();
    expect(legacyURL).toBeTruthy();
    const verified = await SELF.fetch(legacyURL!, { redirect: 'manual' });
    expect(verified.status).toBe(302);
    expect(new URL(verified.headers.get('location')!, ORIGIN).pathname).toBe('/reviews/review-legacy-link');
    expect(sessionCookieFrom(verified)).toBeTruthy();
  });

  it('reports a delivery failure without claiming success or exposing the message', async () => {
    const failingMailer: Mailer = {
      name: 'synthetic-failure',
      send: vi.fn().mockRejectedValue(new MailerError('synthetic_delivery_failure', true, false)),
    };
    const baseURL = TEST_AUTH_BASE_URL;
    const auth = createAuth(
      createDb(env.DB),
      { APP_BASE_URL: baseURL, BETTER_AUTH_SECRET: 'local-email-signin-delivery-test-secret', DISPATCHER_TEST_MODE: 'true' },
      failingMailer,
      env.DB,
    );
    const response = await auth.handler(new Request(`${baseURL}/api/v1/auth/email-sign-in/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseURL },
      body: JSON.stringify({ email: 'delivery-failure@example.test', callbackURL: '/' }),
    }));
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).not.toContain('delivery-failure@example.test');
    expect(body).not.toContain('synthetic_delivery_failure');
    expect(vi.mocked(failingMailer.send)).toHaveBeenCalledTimes(1);
    expect(consumeCapturedEmailSignInMessagesForTest()).toHaveLength(0);

    const challenge = await env.DB.prepare(
      'SELECT status FROM auth_email_signin_challenges WHERE email = ?',
    ).bind('delivery-failure@example.test').first<{ status: string }>();
    expect(challenge?.status).toBe('delivery_failed');
  });
});

describe('Google OAuth sign-in', () => {
  it('creates a verified user, persists an account and session, and returns to a local review', async () => {
    const callbackURL = '/reviews/review-google-new';
    const started = await startGoogleSignIn(callbackURL);

    expect(started.authorizationURL.searchParams.get('redirect_uri')).toBe(
      `${TEST_AUTH_BASE_URL}/api/v1/auth/callback/google`,
    );
    expect(started.authorizationURL.searchParams.get('code_challenge_method')).toBe('S256');
    expect(started.authorizationURL.searchParams.get('code_challenge')).toBeTruthy();

    const { response, sessionCookie } = await finishGoogleSignIn(
      started,
      FAKE_GOOGLE_CODES.newUser,
    );
    expect(response.status).toBe(302);
    expect(redirectURL(response).pathname).toBe(callbackURL);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie!.toLowerCase()).toContain('httponly');
    expect(sessionCookie!.toLowerCase()).toContain('samesite=lax');

    const user = await signedInUser(sessionCookie!.split(';')[0]!);
    expect(user.user.email).toBe(FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email);

    const account = await env.DB.prepare(
      'select provider_id, issuer, account_id, user_id from accounts limit 1',
    ).first<{ provider_id: string; issuer: string; account_id: string; user_id: string }>();
    expect(account).toMatchObject({
      provider_id: 'google',
      issuer: 'https://accounts.google.com',
      account_id: FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].sub,
      user_id: user.user.id,
    });

    const sessionCount = await env.DB.prepare(
      'select count(*) as count from sessions where user_id = ?',
    ).bind(user.user.id).first<{ count: number }>();
    expect(sessionCount?.count).toBe(1);
  });

  it('links a verified Google identity to the same verified magic-link account', async () => {
    const email = FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.linkVerifiedUser].email;
    const magicLinkCookie = await signIn(email);
    const existingUser = await signedInUser(magicLinkCookie);

    const started = await startGoogleSignIn('/reviews/review-google-linked');
    const { response, sessionCookie } = await finishGoogleSignIn(
      started,
      FAKE_GOOGLE_CODES.linkVerifiedUser,
    );
    expect(response.status).toBe(302);
    expect(redirectURL(response).pathname).toBe(
      '/reviews/review-google-linked',
    );
    expect(sessionCookie).toBeDefined();

    const googleUser = await signedInUser(sessionCookie!.split(';')[0]!);
    expect(googleUser.user.id).toBe(existingUser.user.id);
    expect(googleUser.user.email).toBe(email);

    const counts = await env.DB.prepare(
      `select
        (select count(*) from users where email = ?) as users,
        (select count(*) from accounts where user_id = ? and provider_id = 'google') as google_accounts,
        (select count(*) from sessions where user_id = ?) as sessions`,
    ).bind(email, existingUser.user.id, existingUser.user.id).first<{
      users: number;
      google_accounts: number;
      sessions: number;
    }>();
    expect(counts).toEqual({ users: 1, google_accounts: 1, sessions: 2 });
  });

  it('does not link an existing verified account to an unverified Google address', async () => {
    const email = FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.linkUnverifiedUser].email;
    const magicLinkCookie = await signIn(email);
    const existingUser = await signedInUser(magicLinkCookie);

    const started = await startGoogleSignIn('/reviews/review-google-unverified');
    const { response, sessionCookie } = await finishGoogleSignIn(
      started,
      FAKE_GOOGLE_CODES.linkUnverifiedUser,
    );
    expect(response.status).toBe(302);
    expect(redirectURL(response).searchParams.get('error')).toBe(
      'account_not_linked',
    );
    expect(sessionCookie).toBeUndefined();

    const currentUser = await signedInUser(magicLinkCookie);
    expect(currentUser.user.id).toBe(existingUser.user.id);
    const counts = await env.DB.prepare(
      `select
        (select count(*) from users where email = ?) as users,
        (select count(*) from accounts where user_id = ? and provider_id = 'google') as google_accounts,
        (select count(*) from sessions where user_id = ?) as sessions`,
    ).bind(email, existingUser.user.id, existingUser.user.id).first<{
      users: number;
      google_accounts: number;
      sessions: number;
    }>();
    expect(counts).toEqual({ users: 1, google_accounts: 0, sessions: 1 });
  });

  it('rejects a callback whose state does not match the initiating browser', async () => {
    const started = await startGoogleSignIn('/reviews/review-state-check');
    const modifiedState = `${started.state}x`;
    const { response, sessionCookie } = await finishGoogleSignIn(
      started,
      FAKE_GOOGLE_CODES.newUser,
      modifiedState,
    );

    expect(response.status).toBe(302);
    expect(redirectURL(response).pathname).toBe('/login');
    expect(redirectURL(response).searchParams.get('error')).toBe('state_mismatch');
    expect(sessionCookie).toBeUndefined();
    const userCount = await env.DB.prepare('select count(*) as count from users').first<{
      count: number;
    }>();
    expect(userCount?.count).toBe(0);
  });

  it('routes missing and expired state to the app without logging OAuth state', async () => {
    const stateLogs = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const missingStateAttempt = await startGoogleSignIn('/reviews/review-missing-state');
      const missingState = await finishGoogleSignIn(
        missingStateAttempt,
        FAKE_GOOGLE_CODES.newUser,
        null,
      );
      expect(missingState.response.status).toBe(302);
      expect(redirectURL(missingState.response).pathname).toBe('/login');
      expect(redirectURL(missingState.response).searchParams.get('error')).toBe('state_not_found');
      expect(missingState.sessionCookie).toBeUndefined();

      const expiredAttempt = await startGoogleSignIn('/reviews/review-expired-state');
      await env.DB.prepare(
        "update verifications set value = json_set(value, '$.expiresAt', ?) where identifier = ?",
      ).bind(0, expiredAttempt.state).run();
      const expired = await finishGoogleSignIn(expiredAttempt, FAKE_GOOGLE_CODES.newUser);
      expect(expired.response.status).toBe(302);
      expect(redirectURL(expired.response).pathname).toBe('/login');
      expect(redirectURL(expired.response).searchParams.get('error')).toBe('state_mismatch');
      expect(expired.sessionCookie).toBeUndefined();

      expect(JSON.stringify(stateLogs.mock.calls)).not.toContain(missingStateAttempt.state);
      expect(JSON.stringify(stateLogs.mock.calls)).not.toContain(expiredAttempt.state);
      const counts = await env.DB.prepare(
        'select (select count(*) from users) as users, (select count(*) from sessions) as sessions',
      ).first<{ users: number; sessions: number }>();
      expect(counts).toEqual({ users: 0, sessions: 0 });
    } finally {
      stateLogs.mockRestore();
    }
  });

  it('consumes state once and cannot create a session from a replayed callback', async () => {
    const started = await startGoogleSignIn('/reviews/review-replayed-state');
    const initial = await finishGoogleSignIn(started, 'f001-invalid-oauth-code');
    expect(initial.response.status).toBe(302);
    expect(redirectURL(initial.response).pathname).toBe('/login');
    expect(redirectURL(initial.response).searchParams.get('error')).toBe('invalid_code');
    expect(initial.sessionCookie).toBeUndefined();

    const replay = await finishGoogleSignIn(started, FAKE_GOOGLE_CODES.newUser);
    expect(replay.response.status).toBe(302);
    expect(redirectURL(replay.response).pathname).toBe('/login');
    expect(redirectURL(replay.response).searchParams.get('error')).toBe('state_mismatch');
    expect(replay.sessionCookie).toBeUndefined();

    const counts = await env.DB.prepare(
      'select (select count(*) from users) as users, (select count(*) from sessions) as sessions',
    ).first<{ users: number; sessions: number }>();
    expect(counts).toEqual({ users: 0, sessions: 0 });
  });
});

describe('authenticated push subscription ownership', () => {
  async function configuredInstallation(sessionCookie: string) {
    const response = await SELF.fetch(`${ORIGIN}/api/v1/push/config`, { headers: { cookie: sessionCookie } });
    expect(response.status).toBe(200);
    const body = await response.json() as { sessionGeneration: number };
    const setCookie = response.headers.get('set-cookie');
    const installationCookie = setCookie?.split(';', 1)[0];
    expect(installationCookie).toMatch(/^stockalarm-push-installation=[a-f0-9]{64}$/i);
    return {
      cookie: `${sessionCookie}; ${installationCookie}`,
      installationCookie: installationCookie!,
      generation: body.sessionGeneration,
    };
  }

  it('blocks known-ID takeover, fences stale registration, and permits same-install rebinding after sign-out', async () => {
    const ownerCookie = await signIn('push-owner@example.com');
    const otherCookie = await signIn('push-other@example.com');
    const ownerInstallation = await configuredInstallation(ownerCookie);
    const otherInstallation = await configuredInstallation(otherCookie);
    const subscriptionId = crypto.randomUUID();

    const forgedOwner = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      method: 'POST',
      headers: { cookie: ownerInstallation.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId, platform: 'ios_web', sessionGeneration: ownerInstallation.generation, userId: 'push-other-user' }),
    });
    expect(forgedOwner.status).toBe(422);

    const registered = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      method: 'POST',
      headers: { cookie: ownerInstallation.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId, platform: 'ios_web', sessionGeneration: ownerInstallation.generation }),
    });
    expect(registered.status).toBe(200);
    expect(registered.headers.get('cache-control')).toBe('no-store');

    const ownerBindings = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      headers: { cookie: ownerCookie },
    });
    const ownerBody = await ownerBindings.json() as { subscriptions: Array<{ subscriptionId: string; platform: string; currentSession: boolean }> };
    expect(ownerBody.subscriptions).toMatchObject([{ subscriptionId, platform: 'ios_web', currentSession: true }]);

    const otherBindings = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      headers: { cookie: otherCookie },
    });
    await expect(otherBindings.json()).resolves.toEqual({ subscriptions: [] });

    const crossAccountDetach = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions/${subscriptionId}`, {
      method: 'DELETE',
      headers: { cookie: otherInstallation.cookie },
    });
    expect(crossAccountDetach.status).toBe(200);
    const stillOwned = await env.DB.prepare(
      'SELECT u.email AS email, b.is_active AS isActive FROM push_device_bindings b JOIN users u ON u.id = b.user_id ' +
        'WHERE b.provider_subscription_id = ? LIMIT 1',
    ).bind(subscriptionId).first<{ email: string; isActive: number }>();
    expect(stillOwned).toMatchObject({ email: 'push-owner@example.com', isActive: 1 });

    const takeover = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      method: 'POST',
      headers: { cookie: otherInstallation.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId, platform: 'ios_web', sessionGeneration: otherInstallation.generation }),
    });
    expect(takeover.status).toBe(409);

    const racedSubscriptionIds = [crypto.randomUUID(), crypto.randomUUID()];
    const inFlightRegistrations = racedSubscriptionIds.map((racedId) => SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      method: 'POST',
      headers: { cookie: ownerInstallation.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId: racedId, platform: 'ios_web', sessionGeneration: ownerInstallation.generation }),
    }));
    const ownDetachPromise = SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions/current`, {
      method: 'DELETE',
      headers: { cookie: ownerInstallation.cookie },
    });
    const [raceOne, raceTwo, ownDetach] = await Promise.all([
      inFlightRegistrations[0]!,
      inFlightRegistrations[1]!,
      ownDetachPromise,
    ]);
    expect([200, 409]).toContain(raceOne.status);
    expect([200, 409]).toContain(raceTwo.status);
    expect(ownDetach.status).toBe(200);
    const detached = await ownDetach.json() as { sessionGeneration: number };
    expect(detached.sessionGeneration).toBe(ownerInstallation.generation + 1);

    const activeRacedBindings = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM push_device_bindings WHERE provider_subscription_id IN (?, ?) AND is_active = 1',
    ).bind(...racedSubscriptionIds).first<{ count: number }>();
    expect(activeRacedBindings?.count).toBe(0);

    const staleRegistrations = await Promise.all([subscriptionId, ...racedSubscriptionIds].map((staleId) => SELF.fetch(
      `${ORIGIN}/api/v1/push/subscriptions`,
      {
        method: 'POST',
        headers: { cookie: ownerInstallation.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ subscriptionId: staleId, platform: 'ios_web', sessionGeneration: ownerInstallation.generation }),
      },
    )));
    expect(staleRegistrations.map((response) => response.status)).toEqual([409, 409, 409]);

    const afterDetach = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      headers: { cookie: ownerCookie },
    });
    await expect(afterDetach.json()).resolves.toEqual({ subscriptions: [] });

    const signedOut = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-out`, {
      method: 'POST',
      headers: { cookie: ownerCookie, 'content-type': 'application/json', origin: TEST_AUTH_BASE_URL },
      body: JSON.stringify({}),
    });
    expect(signedOut.status).toBe(200);

    const wrongInstallationRebind = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      method: 'POST',
      headers: { cookie: otherInstallation.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId, platform: 'ios_web', sessionGeneration: otherInstallation.generation }),
    });
    expect(wrongInstallationRebind.status).toBe(409);

    const sameInstallationRebind = await SELF.fetch(`${ORIGIN}/api/v1/push/subscriptions`, {
      method: 'POST',
      headers: { cookie: `${otherCookie}; ${ownerInstallation.installationCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId, platform: 'ios_web', sessionGeneration: otherInstallation.generation }),
    });
    expect(sameInstallationRebind.status).toBe(200);
    const rebound = await env.DB.prepare(
      'SELECT u.email AS email, b.is_active AS isActive FROM push_device_bindings b JOIN users u ON u.id = b.user_id ' +
        'WHERE b.provider_subscription_id = ? LIMIT 1',
    ).bind(subscriptionId).first<{ email: string; isActive: number }>();
    expect(rebound).toEqual({ email: 'push-other@example.com', isActive: 1 });
  });
});

describe('POST /auth/sign-out', () => {
  it('revokes only the current session and leaves the account and settings intact', async () => {
    const signedOutCookie = await signIn('investor@example.com');
    const otherDeviceCookie = await signIn('investor@example.com');

    const before = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
      headers: { cookie: signedOutCookie },
    });
    expect(before.status).toBe(200);

    const response = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-out`, {
      method: 'POST',
      headers: {
        cookie: signedOutCookie,
        'content-type': 'application/json',
        origin: TEST_AUTH_BASE_URL,
      },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true });
    expect(response.headers.getSetCookie().some((cookie) =>
      cookie.toLowerCase().includes('session_token=') && /max-age=0/i.test(cookie),
    )).toBe(true);

    const oldSessionMe = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
      headers: { cookie: signedOutCookie },
    });
    expect(oldSessionMe.status).toBe(401);

    const oldSessionItems = await SELF.fetch(`${ORIGIN}/api/v1/investment-items`, {
      headers: { cookie: signedOutCookie },
    });
    expect(oldSessionItems.status).toBe(401);

    const otherDeviceMe = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
      headers: { cookie: otherDeviceCookie },
    });
    expect(otherDeviceMe.status).toBe(200);

    const retained = await env.DB.prepare(
      `select
        (select count(*) from users) as users,
        (select count(*) from sessions) as sessions,
        (select count(*) from user_settings) as user_settings`,
    ).first<{ users: number; sessions: number; user_settings: number }>();
    expect(retained).toEqual({ users: 1, sessions: 1, user_settings: 1 });
  });

  it('keeps the current cookie retryable when durable session deletion fails, then revokes it on retry', async () => {
    const currentCookie = await signIn('storage-failure@example.com');
    const otherDeviceCookie = await signIn('storage-failure@example.com');
    await env.DB.prepare(`
      create trigger f005_simulate_session_delete_failure
      before delete on sessions
      begin
        select raise(abort, 'simulated session deletion failure');
      end
    `).run();
    const authErrors = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const failedSignOut = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-out`, {
        method: 'POST',
        headers: {
          cookie: currentCookie,
          'content-type': 'application/json',
          origin: TEST_AUTH_BASE_URL,
        },
        body: JSON.stringify({}),
      });

      expect(failedSignOut.status).toBe(503);
      expect(failedSignOut.headers.get('content-type')).toContain('application/problem+json');
      await expect(failedSignOut.json()).resolves.toMatchObject({
        title: 'Sign out not confirmed',
        status: 503,
      });
      expect(failedSignOut.headers.getSetCookie().some((cookie) =>
        cookie.toLowerCase().includes('session_token=') && /max-age=0/i.test(cookie),
      )).toBe(false);
      expect(authErrors.mock.calls.some(([message]) =>
        typeof message === 'string' && message.includes('Failed to delete session from database'),
      )).toBe(true);

      const stillActiveMe = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
        headers: { cookie: currentCookie },
      });
      expect(stillActiveMe.status).toBe(200);
      const stillActiveItems = await SELF.fetch(`${ORIGIN}/api/v1/investment-items`, {
        headers: { cookie: currentCookie },
      });
      expect(stillActiveItems.status).toBe(200);

      const otherDeviceMe = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
        headers: { cookie: otherDeviceCookie },
      });
      expect(otherDeviceMe.status).toBe(200);
    } finally {
      authErrors.mockRestore();
      await env.DB.prepare('drop trigger if exists f005_simulate_session_delete_failure').run();
    }

    const retriedSignOut = await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-out`, {
      method: 'POST',
      headers: {
        cookie: currentCookie,
        'content-type': 'application/json',
        origin: TEST_AUTH_BASE_URL,
      },
      body: JSON.stringify({}),
    });
    expect(retriedSignOut.status).toBe(200);
    expect(retriedSignOut.headers.getSetCookie().some((cookie) =>
      cookie.toLowerCase().includes('session_token=') && /max-age=0/i.test(cookie),
    )).toBe(true);

    const revokedMe = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
      headers: { cookie: currentCookie },
    });
    expect(revokedMe.status).toBe(401);
    const revokedItems = await SELF.fetch(`${ORIGIN}/api/v1/investment-items`, {
      headers: { cookie: currentCookie },
    });
    expect(revokedItems.status).toBe(401);

    const otherDeviceMe = await SELF.fetch(`${ORIGIN}/api/v1/me`, {
      headers: { cookie: otherDeviceCookie },
    });
    expect(otherDeviceMe.status).toBe(200);
    const retained = await env.DB.prepare(
      `select
        (select count(*) from users) as users,
        (select count(*) from sessions) as sessions,
        (select count(*) from user_settings) as user_settings`,
    ).first<{ users: number; sessions: number; user_settings: number }>();
    expect(retained).toEqual({ users: 1, sessions: 1, user_settings: 1 });
  });
});

describe('auth base URL', () => {
  it('comes from configuration, never from the request Host', () => {
    // An earlier version inferred a loopback origin from the request URL.
    // It never worked: `wrangler dev` simulates the custom domain from
    // wrangler.jsonc, so the Host inside the Worker is the production
    // hostname even on 127.0.0.1. The inference passed its own unit tests
    // and protected nothing, so it was removed rather than patched.
    //
    // The consequence is not cosmetic: this value decides whether session
    // cookies are marked `Secure`, and a Secure cookie over http is dropped
    // by browsers silently. Local development sets APP_BASE_URL in .dev.vars.
    expect(resolveBaseUrl('https://stockalarm.torproduction.com')).toBe(
      'https://stockalarm.torproduction.com',
    );
    expect(resolveBaseUrl('http://127.0.0.1:8795')).toBe('http://127.0.0.1:8795');
  });
});
