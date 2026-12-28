import { execFileSync } from 'node:child_process';
import { basename, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { Page } from '@playwright/test';

/**
 * Test helpers that talk to the same local database the app uses.
 *
 * Sign-in deliberately goes through the real magic-link flow rather than a
 * test-only backdoor. A backdoor would be faster, but it would also mean the
 * one path every user takes is the one never exercised in a browser — and
 * that is exactly where the two worst bugs in this project have lived.
 */

const ADMIN_TOKEN = 'local-dev-admin-token';

/**
 * Fetch with a few retries on connection errors.
 *
 * `wrangler dev` intermittently resets connections while it is warming up or
 * reloading, which surfaces as ECONNRESET and fails a test for reasons that
 * have nothing to do with the application. Retries cover only transport
 * failures — an HTTP error response is returned as-is, so a genuine 4xx or
 * 5xx still fails the test immediately.
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = 4,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
  throw new Error(`Request to ${url} failed after ${attempts} attempts: ${String(lastError)}`);
}

function wrangler(args: string[]): string {
  const runId = process.env.STOCKALARM_LOCAL_ENV;
  const persist = process.env.STOCKALARM_PERSIST_DIR;
  if (!runId || !persist) {
    throw new Error('E2E Wrangler commands require their isolated local environment and persistence directory.');
  }
  const tempRoot = resolve(tmpdir()) + sep;
  const resolvedPersist = resolve(persist);
  if (!resolvedPersist.startsWith(tempRoot) || !basename(resolvedPersist).startsWith('stockalarm-e2e-persist-')) {
    throw new Error('Refusing Wrangler access outside this run’s temporary persistence directory.');
  }
  const isolatedArgs = [
    ...args,
    '--config', `.wrangler.dev-${runId}.json`,
    '--env', runId,
    '--persist-to', persist,
  ];
  return execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...isolatedArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function d1(sql: string): unknown[] {
  // Invoked through Node rather than `npx` with `shell: true`. On Windows the
  // shell splits the SQL on spaces and wrangler rejects it as unknown
  // arguments, which is silent until a helper fails mid-test.
  const raw = wrangler(['d1', 'execute', 'stockalarm', '--local', '--command', sql, '--json']);

  // wrangler prints a banner before the JSON payload.
  const start = raw.indexOf('[');
  if (start === -1) return [];
  const parsed = JSON.parse(raw.slice(start)) as Array<{ results?: unknown[] }>;
  return parsed[0]?.results ?? [];
}

/**
 * Playwright starts a fresh, temporary persistence directory for every run.
 * Keep the historical setup call as an assertion; do not clear tables or
 * connect to the developer's persistent Wrangler state.
 */
export function assertIsolatedDatabase(): void {
  const runId = process.env.STOCKALARM_LOCAL_ENV;
  const persist = process.env.STOCKALARM_PERSIST_DIR;
  if (!runId || !persist || !/^[a-z0-9-]{3,40}$/.test(runId)) {
    throw new Error('Playwright must provide its unique local environment and temporary persistence directory.');
  }
  const resolvedPersist = resolve(persist);
  const tempRoot = resolve(tmpdir()) + sep;
  const relativeTemp = relative(tempRoot, resolvedPersist);
  if (relativeTemp.startsWith(`..${sep}`) || relativeTemp === '..' || !basename(resolvedPersist).startsWith('stockalarm-e2e-persist-')) {
    throw new Error('The E2E suite will not use persistent developer data.');
  }
}

export async function dispatcherTestAction<T>(baseURL: string, action: string, body?: unknown): Promise<T> {
  const response = await fetchWithRetry(`${baseURL}/api/v1/__test/dispatcher/${encodeURIComponent(action)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`Dispatcher test action failed: ${response.status}`);
  return await response.json() as T;
}

export function latestMagicLinkToken(): string {
  const rows = d1('select identifier from verifications order by created_at desc limit 1') as Array<{ identifier: string }>;
  const token = rows[0]?.identifier;
  if (!token) throw new Error('No magic-link token was issued');
  return token;
}

/** Retrieves the actual URL passed to the local mailer, without logging it. */
export async function latestMagicLinkUrl(baseURL: string): Promise<string> {
  const response = await fetchWithRetry(`${baseURL}/api/v1/__test/magic-link/consume`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  if (!response.ok) throw new Error(`Magic-link capture failed: ${response.status}`);
  const body = await response.json() as { url?: unknown };
  if (typeof body.url !== 'string') throw new Error('The local mailer did not capture a magic-link URL.');
  const url = new URL(body.url);
  if (url.origin !== new URL(baseURL).origin) throw new Error('The captured magic link has an unexpected origin.');
  return body.url;
}

interface CapturedEmailSignInMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** Reads one-shot synthetic mail only from the explicit isolated test-mode endpoint. */
export async function consumeEmailSignInMessages(baseURL: string): Promise<CapturedEmailSignInMessage[]> {
  const response = await fetchWithRetry(`${baseURL}/api/v1/__test/email-sign-in/consume`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  if (!response.ok) throw new Error(`Email sign-in capture failed: ${response.status}`);
  const body = await response.json() as { messages?: unknown };
  if (!Array.isArray(body.messages)) throw new Error('The local mailer returned an invalid capture result.');
  return body.messages as CapturedEmailSignInMessage[];
}

export async function latestEmailSignInMessage(baseURL: string): Promise<CapturedEmailSignInMessage> {
  const messages = await consumeEmailSignInMessages(baseURL);
  if (messages.length !== 1) throw new Error(`Expected one captured sign-in email, got ${messages.length}.`);
  return messages[0]!;
}

/** Test fixture mutation stays within this run's temporary Wrangler database. */
export function setEmailSignInLastSentAt(email: string, timestamp: number): void {
  const literal = `'${email.replaceAll("'", "''")}'`;
  d1(`UPDATE auth_email_signin_rate_limits SET last_sent_at = ${Math.trunc(timestamp)} WHERE key_hash = (
    SELECT address_hash FROM auth_email_signin_challenges WHERE email = ${literal}
    ORDER BY created_at DESC LIMIT 1
  )`);
}

/** Test fixture mutation exercises the real verifier's expired-challenge path. */
export function expireEmailSignInChallenge(email: string): void {
  const literal = `'${email.replaceAll("'", "''")}'`;
  d1(`UPDATE auth_email_signin_challenges SET expires_at = 0 WHERE id = (
    SELECT id FROM auth_email_signin_challenges WHERE email = ${literal} AND status = 'active'
    ORDER BY created_at DESC LIMIT 1
  )`);
}

export function emailSignInChallengeStatuses(email: string): string[] {
  const literal = `'${email.replaceAll("'", "''")}'`;
  const rows = d1(`SELECT status FROM auth_email_signin_challenges WHERE email = ${literal}`) as Array<{ status: string }>;
  return rows.map(({ status }) => status);
}

/** A fresh address per test, so accounts never collide without a full reset. */
let counter = 0;
export function uniqueEmail(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now()}-${counter}@example.com`;
}

/** Populates the KV instrument directory. Idempotent: later runs write nothing. */
export async function seedDirectory(baseURL: string): Promise<void> {
  // ONE call listing every exchange. A refresh replaces the whole directory,
  // and shards are keyed by symbol, so refreshing 'US' then 'L' separately
  // deletes VOD (NASDAQ) when VOD.L (London) is written -- they share shard V.
  const response = await fetchWithRetry(`${baseURL}/api/v1/admin/refresh-directory?exchanges=US,L`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  if (!response.ok) {
    throw new Error(`Directory refresh failed: ${response.status}`);
  }
}

/**
 * Signs in through the real magic-link flow.
 *
 * Two things make this work that did not before, both worth knowing:
 *
 *   - the dev server runs with `routes` removed (scripts/dev-config.mjs), so
 *     wrangler stops substituting the production host and Better Auth's CSRF
 *     check no longer rejects the sign-in POST with 403;
 *   - `assets.run_worker_first` covers `/api/*`, so a browser NAVIGATION to
 *     the verification URL reaches the Worker instead of being answered with
 *     the SPA shell. Without it this flow silently signed nobody in — in
 *     production as well as here.
 */
export async function signIn(page: Page, email: string, baseURL: string, callbackURL = '/'): Promise<void> {
  const requested = await fetchWithRetry(`${baseURL}/api/v1/auth/sign-in/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseURL },
    body: JSON.stringify({ email, callbackURL }),
  });
  if (!requested.ok) {
    throw new Error(`Magic link request failed: ${requested.status}`);
  }

  const token = latestMagicLinkToken();

  await page.goto(`/api/v1/auth/magic-link/verify?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent(callbackURL)}`, {
    waitUntil: 'networkidle',
  });

  // NOT `waitForURL('**/')`: that glob matches the verification URL itself,
  // because it ends in `callbackURL=/`. The wait then resolves instantly and
  // the helper returns before the session exists. Wait for something only the
  // signed-in app renders.
  await page.getByTestId('add-investment').waitFor({ state: 'visible', timeout: 15_000 });
}
