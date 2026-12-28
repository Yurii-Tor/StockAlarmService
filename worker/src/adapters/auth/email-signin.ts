import { APIError, createAuthEndpoint, formCsrfMiddleware } from 'better-auth/api';
import { revokeUnprovenAccountAccess } from 'better-auth/db';
import { setSessionCookie } from 'better-auth/cookies';
import type { BetterAuthPlugin } from 'better-auth';
import type { GenericEndpointContext } from '@better-auth/core';
import * as z from 'zod';
import type { EmailMessage, Mailer } from '../email/mailer';
import { renderEmailSignInHtml } from './email-signin-presentation';

export { renderEmailSignInHtml } from './email-signin-presentation';

export const EMAIL_SIGNIN_LIFETIME_MS = 15 * 60 * 1000;
export const EMAIL_SIGNIN_RESEND_SECONDS = 60;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const ADDRESS_REQUEST_LIMIT = 5;
const IP_REQUEST_LIMIT = 10;
const encoder = new TextEncoder();

let capturedLocalEmailSignInMessages: EmailMessage[] = [];

/** Test-only in-memory capture. It is populated only when DISPATCHER_TEST_MODE is true. */
export function consumeCapturedEmailSignInMessagesForTest(): EmailMessage[] {
  const messages = capturedLocalEmailSignInMessages;
  capturedLocalEmailSignInMessages = [];
  return messages;
}

interface EmailSignInPluginOptions {
  database: D1Database;
  baseURL: string;
  secret: string;
  mailer: Mailer;
  captureForTest: boolean;
}

interface RateLimitRow {
  key_hash: string;
  bucket_type: 'email' | 'ip';
  request_count: number;
  last_sent_at: number;
  expires_at: number;
}

interface ChallengeRow {
  id: string;
  email: string;
  code_hash: string;
  callback_path: string;
  expires_at: number;
  failed_attempts: number;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function keyedHash(secret: string, purpose: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`stockalarm:email-signin:v1:${purpose}:${value}`)));
}

function equalDigest(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function randomCode(): string {
  const ceiling = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0]! >= ceiling);
  return String(value[0]! % 1_000_000).padStart(6, '0');
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const privateAuthQueryKeys = new Set([
  'access_token', 'client_secret', 'code', 'code_verifier', 'credential', 'email',
  'error', 'error_description', 'error_uri', 'id_token', 'iss', 'login_hint',
  'nonce', 'oauth_token', 'oauth_verifier', 'refresh_token', 'session_state',
  'state', 'token',
]);

/** Keep the app's allow-listed return routes and remove auth material from the destination. */
function safeCallbackPath(value: string | undefined, baseURL: string): string | null {
  const candidate = value ?? '/';
  if (!candidate.startsWith('/') || candidate.startsWith('//') || candidate.includes('\\')) return null;

  try {
    const base = new URL(baseURL);
    const target = new URL(candidate, base);
    if (target.origin !== base.origin || /%(?:2f|5c)/i.test(target.pathname)) return null;

    const allowedRoute = target.pathname === '/' ||
      target.pathname === '/add' ||
      target.pathname === '/settings/email' ||
      /^\/(?:items|reviews|price-events)\/[^/]+$/.test(target.pathname);
    if (!allowedRoute) return null;

    for (const key of [...target.searchParams.keys()]) {
      if (privateAuthQueryKeys.has(key.toLowerCase())) target.searchParams.delete(key);
    }
    const hash = target.hash.slice(1);
    if (hash.includes('=') && [...new URLSearchParams(hash).keys()]
      .some((key) => privateAuthQueryKeys.has(key.toLowerCase()))) {
      target.hash = '';
    }
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

async function claimRateLimit(
  database: D1Database,
  keyHash: string,
  bucketType: 'email' | 'ip',
  requestLimit: number,
  now: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const updated = await database.prepare(`
    INSERT INTO auth_email_signin_rate_limits
      (key_hash, bucket_type, window_started_at, request_count, last_sent_at, expires_at)
    VALUES (?, ?, ?, 1, ?, ?)
    ON CONFLICT(key_hash) DO UPDATE SET
      window_started_at = CASE
        WHEN auth_email_signin_rate_limits.expires_at <= ? THEN excluded.window_started_at
        ELSE auth_email_signin_rate_limits.window_started_at
      END,
      request_count = CASE
        WHEN auth_email_signin_rate_limits.expires_at <= ? THEN 1
        ELSE auth_email_signin_rate_limits.request_count + 1
      END,
      last_sent_at = excluded.last_sent_at,
      expires_at = CASE
        WHEN auth_email_signin_rate_limits.expires_at <= ? THEN excluded.expires_at
        ELSE auth_email_signin_rate_limits.expires_at
      END
    WHERE auth_email_signin_rate_limits.expires_at <= ?
       OR (auth_email_signin_rate_limits.request_count < ?
           AND (? = 'ip' OR auth_email_signin_rate_limits.last_sent_at <= ?))
  `).bind(
    keyHash,
    bucketType,
    now,
    now,
    now + RATE_WINDOW_MS,
    now,
    now,
    now,
    now,
    requestLimit,
    bucketType,
    now - EMAIL_SIGNIN_RESEND_SECONDS * 1000,
  ).run();

  if (updated.meta.changes === 1) return { allowed: true, retryAfterSeconds: 0 };

  const current = await database.prepare(`
    SELECT key_hash, bucket_type, request_count, last_sent_at, expires_at
    FROM auth_email_signin_rate_limits
    WHERE key_hash = ?
  `).bind(keyHash).first<RateLimitRow>();
  if (!current) return { allowed: false, retryAfterSeconds: EMAIL_SIGNIN_RESEND_SECONDS };

  const cooldownRemaining = bucketType === 'email'
    ? Math.max(0, current.last_sent_at + EMAIL_SIGNIN_RESEND_SECONDS * 1000 - now)
    : 0;
  const windowRemaining = current.request_count >= requestLimit
    ? Math.max(0, current.expires_at - now)
    : 0;
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil(Math.max(cooldownRemaining, windowRemaining) / 1000)),
  };
}

function invalidChallenge(): never {
  throw APIError.from('BAD_REQUEST', {
    message: 'That sign-in code or link is invalid, expired, or already used. Request a new email.',
    code: 'INVALID_EMAIL_SIGNIN_CHALLENGE',
  });
}

async function createSessionForEmail(ctx: GenericEndpointContext, email: string): Promise<void> {
  let user = (await ctx.context.internalAdapter.findUserByEmail(email))?.user ?? null;
  if (!user) {
    try {
      user = await ctx.context.internalAdapter.createUser(
        { email, emailVerified: true, name: '' },
        { method: 'magic-link' },
      );
    } catch {
      // A Google/OAuth signup can race this first email sign-in. Resolve the
      // winning row by normalized email instead of creating a second identity.
      user = (await ctx.context.internalAdapter.findUserByEmail(email))?.user ?? null;
    }
  }
  if (!user) throw APIError.from('INTERNAL_SERVER_ERROR', {
    code: 'EMAIL_SIGNIN_FAILED',
    message: 'Sign-in could not be completed.',
  });

  if (!user.emailVerified) {
    user = await revokeUnprovenAccountAccess(ctx, user.id);
    if (!user) throw APIError.from('INTERNAL_SERVER_ERROR', {
      code: 'EMAIL_SIGNIN_FAILED',
      message: 'Sign-in could not be completed.',
    });
  }

  const session = await ctx.context.internalAdapter.createSession(user.id);
  if (!session) throw APIError.from('INTERNAL_SERVER_ERROR', {
    code: 'EMAIL_SIGNIN_FAILED',
    message: 'Sign-in could not be completed.',
  });
  await setSessionCookie(ctx, { session, user });
}

function signInLinkPage(): Response {
  const nonce = randomToken();
  const markup = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Continue to StockAlarm</title>
<style>body{font:16px system-ui,sans-serif;background:#f6f7f8;color:#17191c;margin:0;min-height:100vh;display:grid;place-items:center}.card{box-sizing:border-box;width:min(100% - 32px,420px);padding:28px;border:1px solid #d8dde2;border-radius:18px;background:white}h1{font-size:22px;margin:0 0 10px}p{line-height:1.5;color:#4b5560}button{width:100%;min-height:48px;border:0;border-radius:12px;background:#2467d1;color:white;font-weight:650;font-size:16px}button:disabled{opacity:.5}#status{min-height:24px}</style></head>
<body><main class="card"><h1>Continue to StockAlarm</h1>
<p>This email link will sign in to StockAlarm in this browser. Continue only if you requested it.</p>
<button id="continue" type="button" disabled>Continue</button><p id="status" role="status" aria-live="polite">Checking the sign-in link…</p></main>
<script nonce="${nonce}">
(() => {
  const button = document.getElementById('continue');
  const status = document.getElementById('status');
  const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
  history.replaceState(null, '', location.pathname);
  const usable = /^[A-Za-z0-9_-]{43}$/.test(token);
  button.disabled = !usable;
  status.textContent = usable ? 'Tap Continue to finish signing in.' : 'This link is incomplete or expired. Request a new sign-in email in StockAlarm.';
  button.addEventListener('click', async () => {
    if (!usable) return;
    button.disabled = true;
    status.textContent = 'Signing in…';
    try {
      const response = await fetch('/api/v1/auth/email-sign-in/verify-link', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const result = await response.json();
      if (!response.ok || typeof result.redirectTo !== 'string') throw new Error();
      location.assign(result.redirectTo);
    } catch {
      status.textContent = 'This link could not be used. Return to StockAlarm and request a new email.';
      button.disabled = false;
    }
  });
})();
</script></body></html>`;

  return new Response(markup, {
    status: 200,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

export function emailSignInPlugin(options: EmailSignInPluginOptions): BetterAuthPlugin {
  const requestEmailSchema = z.object({
    email: z.email().max(320),
    callbackURL: z.string().max(2048).optional(),
  });
  const verifyCodeSchema = z.object({
    email: z.email().max(320),
    code: z.string().regex(/^\d{6}$/),
  });
  const verifyLinkSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

  return {
    id: 'stockalarm-email-signin',
    endpoints: {
      requestEmailSignIn: createAuthEndpoint('/email-sign-in/request', {
        method: 'POST',
        requireHeaders: true,
        use: [formCsrfMiddleware],
        body: requestEmailSchema,
      }, async (ctx) => {
        const email = normalizeEmail(ctx.body.email);
        const callbackPath = safeCallbackPath(ctx.body.callbackURL, options.baseURL);
        if (!callbackPath) {
          throw APIError.from('BAD_REQUEST', {
            code: 'INVALID_CALLBACK_PATH',
            message: 'A permitted same-origin app route is required.',
          });
        }

        const now = Date.now();
        const addressHash = await keyedHash(options.secret, 'address', email);
        const clientIP = ctx.getHeader('cf-connecting-ip')?.trim() || 'unknown';
        const ipHash = await keyedHash(options.secret, 'ip', clientIP);
        const ipLimit = await claimRateLimit(options.database, ipHash, 'ip', IP_REQUEST_LIMIT, now);
        if (!ipLimit.allowed) {
          return ctx.json({ status: 'throttled', retryAfterSeconds: ipLimit.retryAfterSeconds });
        }
        const addressLimit = await claimRateLimit(options.database, addressHash, 'email', ADDRESS_REQUEST_LIMIT, now);
        if (!addressLimit.allowed) {
          return ctx.json({ status: 'throttled', retryAfterSeconds: addressLimit.retryAfterSeconds });
        }

        const challengeId = crypto.randomUUID();
        const code = randomCode();
        const token = randomToken();
        const expiresAt = now + EMAIL_SIGNIN_LIFETIME_MS;
        const codeHash = await keyedHash(options.secret, 'code', `${challengeId}:${code}`);
        const linkTokenHash = await keyedHash(options.secret, 'link', token);

        try {
          await options.database.batch([
            options.database.prepare(`
              UPDATE auth_email_signin_challenges
              SET status = 'superseded'
              WHERE address_hash = ? AND status = 'active'
            `).bind(addressHash),
            options.database.prepare(`
              INSERT INTO auth_email_signin_challenges
                (id, address_hash, email, code_hash, link_token_hash, callback_path,
                 status, failed_attempts, created_at, expires_at, consumed_at)
              VALUES (?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, NULL)
            `).bind(challengeId, addressHash, email, codeHash, linkTokenHash, callbackPath, now, expiresAt),
          ]);
        } catch {
          throw APIError.from('INTERNAL_SERVER_ERROR', {
            code: 'EMAIL_SIGNIN_PREPARATION_FAILED',
            message: 'The sign-in email could not be prepared.',
          });
        }

        // Opportunistic cleanup keeps the D1 tables bounded without a cron or new service.
        await options.database.prepare('DELETE FROM auth_email_signin_challenges WHERE expires_at <= ?')
          .bind(now).run();
        await options.database.prepare('DELETE FROM auth_email_signin_rate_limits WHERE expires_at <= ?')
          .bind(now).run();

        const linkURL = new URL('/api/v1/auth/email-sign-in/link', options.baseURL);
        linkURL.hash = `token=${token}`;
        const expiry = new Date(expiresAt).toISOString();
        const signInLink = linkURL.toString();
        const message: EmailMessage = {
          to: email,
          subject: 'Your StockAlarm sign-in code and link',
          text: [
            `Your StockAlarm sign-in code is: ${code}`,
            '',
            'Enter this code in the StockAlarm window where you requested it to stay in that app and browser.',
            '',
            'Or open this sign-in link and tap Continue:',
            signInLink,
            '',
            `Both options expire at ${expiry} (15 minutes after this request).`,
            'Only the latest sign-in email works; requesting another replaces the earlier code and link.',
            'If you did not request this email, you can ignore it.',
          ].join('\n'),
          html: renderEmailSignInHtml(code, signInLink, expiry),
        };

        try {
          await options.mailer.send(message, { idempotencyKey: `email-signin-${challengeId}` });
          if (options.captureForTest) capturedLocalEmailSignInMessages.push(message);
        } catch {
          await options.database.prepare(`
            UPDATE auth_email_signin_challenges
            SET status = 'delivery_failed'
            WHERE id = ? AND status = 'active'
          `).bind(challengeId).run().catch(() => undefined);
          throw APIError.from('INTERNAL_SERVER_ERROR', {
            code: 'EMAIL_SIGNIN_DELIVERY_FAILED',
            message: 'We could not send the sign-in email. Please try again after a short wait.',
          });
        }

        return ctx.json({ status: 'sent', expiresAt, resendAfterSeconds: EMAIL_SIGNIN_RESEND_SECONDS });
      }),

      verifyEmailSignInCode: createAuthEndpoint('/email-sign-in/verify-code', {
        method: 'POST',
        requireHeaders: true,
        use: [formCsrfMiddleware],
        body: verifyCodeSchema,
      }, async (ctx) => {
        const email = normalizeEmail(ctx.body.email);
        const addressHash = await keyedHash(options.secret, 'address', email);
        const now = Date.now();
        const challenge = await options.database.prepare(`
          SELECT id, email, code_hash, callback_path, expires_at, failed_attempts
          FROM auth_email_signin_challenges
          WHERE address_hash = ? AND status = 'active'
          ORDER BY created_at DESC
          LIMIT 1
        `).bind(addressHash).first<ChallengeRow>();
        if (!challenge || challenge.expires_at <= now || challenge.failed_attempts >= 5) {
          if (challenge?.expires_at !== undefined && challenge.expires_at <= now) {
            await options.database.prepare(`
              UPDATE auth_email_signin_challenges SET status = 'expired'
              WHERE id = ? AND status = 'active' AND expires_at <= ?
            `).bind(challenge.id, now).run();
          }
          return invalidChallenge();
        }

        const submittedHash = await keyedHash(options.secret, 'code', `${challenge.id}:${ctx.body.code}`);
        if (!equalDigest(submittedHash, challenge.code_hash)) {
          await options.database.prepare(`
            UPDATE auth_email_signin_challenges
            SET failed_attempts = failed_attempts + 1,
                status = CASE WHEN failed_attempts + 1 >= 5 THEN 'locked' ELSE status END
            WHERE id = ? AND status = 'active' AND expires_at > ? AND failed_attempts < 5
          `).bind(challenge.id, now).run();
          return invalidChallenge();
        }

        const consumed = await options.database.prepare(`
          UPDATE auth_email_signin_challenges
          SET status = 'consumed', consumed_at = ?
          WHERE id = ? AND status = 'active' AND expires_at > ? AND failed_attempts < 5
        `).bind(now, challenge.id, now).run();
        if (consumed.meta.changes !== 1) return invalidChallenge();

        await createSessionForEmail(ctx, challenge.email);
        return ctx.json({ status: 'signed-in', redirectTo: challenge.callback_path });
      }),

      emailSignInLink: createAuthEndpoint('/email-sign-in/link', {
        method: 'GET',
        requireHeaders: true,
      }, async () => signInLinkPage()),

      verifyEmailSignInLink: createAuthEndpoint('/email-sign-in/verify-link', {
        method: 'POST',
        requireHeaders: true,
        use: [formCsrfMiddleware],
        body: verifyLinkSchema,
      }, async (ctx) => {
        const tokenHash = await keyedHash(options.secret, 'link', ctx.body.token);
        const now = Date.now();
        const challenge = await options.database.prepare(`
          SELECT id, email, callback_path, expires_at, failed_attempts
          FROM auth_email_signin_challenges
          WHERE link_token_hash = ? AND status = 'active'
          LIMIT 1
        `).bind(tokenHash).first<ChallengeRow>();
        if (!challenge || challenge.expires_at <= now || challenge.failed_attempts >= 5) {
          return invalidChallenge();
        }

        const consumed = await options.database.prepare(`
          UPDATE auth_email_signin_challenges
          SET status = 'consumed', consumed_at = ?
          WHERE id = ? AND link_token_hash = ? AND status = 'active'
            AND expires_at > ? AND failed_attempts < 5
        `).bind(now, challenge.id, tokenHash, now).run();
        if (consumed.meta.changes !== 1) return invalidChallenge();

        await createSessionForEmail(ctx, challenge.email);
        return ctx.json({ status: 'signed-in', redirectTo: challenge.callback_path });
      }),
    },
  };
}
