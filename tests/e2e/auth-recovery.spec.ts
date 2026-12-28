/// <reference lib="dom" />

import { devices, expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  FAKE_GOOGLE_CODES,
  FAKE_GOOGLE_PROFILES,
} from '../fake-google-fixtures';
import {
  assertIsolatedDatabase,
  dispatcherTestAction,
  latestMagicLinkUrl,
  seedDirectory,
  signIn,
  uniqueEmail,
} from './helpers';

test.use({ trace: 'off' });

type ProviderMode = 'success' | 'missing-state' | 'tampered-state' | 'hold';

interface ProviderAttempt {
  state: string;
  callbackURL: string;
  usesS256: boolean;
}

/**
 * Intercept only the browser's top-level provider hand-off. The Worker still
 * validates the callback, exchanges the code, verifies the signed ID token,
 * persists the account/session, and serves the actual /me response.
 */
async function installFakeGoogle(page: Page, modes: ProviderMode[] = ['success']) {
  const attempts: ProviderAttempt[] = [];
  await page.route('https://accounts.google.com/**', async (route) => {
    const authorization = new URL(route.request().url());
    const state = authorization.searchParams.get('state');
    const redirectURI = authorization.searchParams.get('redirect_uri');
    if (!state || !redirectURI) {
      await route.fulfill({ status: 400, body: 'Invalid synthetic authorization request.' });
      return;
    }

    const callbackURL = new URL(redirectURI);
    if (callbackURL.origin !== 'http://localhost:4321' || callbackURL.pathname !== '/api/v1/auth/callback/google') {
      await route.fulfill({ status: 400, body: 'Invalid synthetic callback target.' });
      return;
    }

    const mode = modes.shift() ?? 'success';
    callbackURL.searchParams.set('code', FAKE_GOOGLE_CODES.newUser);
    if (mode === 'success' || mode === 'hold') callbackURL.searchParams.set('state', state);
    if (mode === 'tampered-state') callbackURL.searchParams.set('state', 'tampered-f004-oauth-state');

    attempts.push({
      state,
      callbackURL: callbackURL.toString(),
      usesS256: authorization.searchParams.get('code_challenge_method') === 'S256' &&
        Boolean(authorization.searchParams.get('code_challenge')),
    });

    if (mode === 'hold') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><title>Test provider</title><p>Authorization is waiting.</p>',
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><script>location.replace(${JSON.stringify(callbackURL.toString())})</script>`,
    });
  });
  return attempts;
}

async function openSignIn(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByTestId('google-signin')).toBeVisible();
}

async function startGoogleAndReadCallback(page: Page): Promise<string> {
  const [request] = await Promise.all([
    page.waitForRequest((candidate) =>
      candidate.url().includes('/api/v1/auth/sign-in/social') && candidate.method() === 'POST',
    ),
    page.getByTestId('google-signin').click(),
  ]);
  return (request.postDataJSON() as { callbackURL: string }).callbackURL;
}

async function signInWithGoogle(page: Page) {
  const callbackResponsePromise = page.waitForResponse((response) => {
    try {
      const callbackURL = new URL(response.url());
      return callbackURL.origin === 'http://localhost:4321' &&
        callbackURL.pathname === '/api/v1/auth/callback/google';
    } catch {
      return false;
    }
  });
  await page.getByTestId('google-signin').click();
  const callbackResponse = await callbackResponsePromise;
  const callbackHeaders = callbackResponse.headers();
  const callbackResponseKind = callbackHeaders.location
    ? 'redirect'
    : callbackHeaders['content-type']?.split(';', 1)[0] ?? 'untyped';
  expect(
    `${callbackResponse.status()} ${callbackResponseKind}`,
    'OAuth callback response metadata',
  ).toBe('302 redirect');
  await expect(page.getByTestId('account-email')).toHaveText(
    FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email,
  );
}

async function meStatus(page: Page): Promise<number> {
  return page.evaluate(async () => (await fetch('/api/v1/me')).status);
}

function recordAuthStages(page: Page) {
  const origin = 'http://localhost:4321';
  const paths = new Set([
    '/api/v1/auth/sign-in/social',
    '/api/v1/auth/callback/google',
    '/api/v1/me',
  ]);
  const requests: Array<{ method: string; path: string }> = [];
  const responses: Array<{
    method: string;
    path: string;
    status: number;
    redirect?: {
      sameOrigin: boolean;
      path?: string;
      queryKeys?: string[];
      hashPresent?: boolean;
      errorCode?: string;
    };
  }> = [];

  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && paths.has(url.pathname)) {
      requests.push({ method: request.method(), path: url.pathname });
    }
  });

  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin !== origin || !paths.has(url.pathname)) return;
    const entry: (typeof responses)[number] = {
      method: response.request().method(),
      path: url.pathname,
      status: response.status(),
    };
    const location = response.headers()['location'];
    if (location) {
      const target = new URL(location, origin);
      const sameOrigin = target.origin === origin;
      entry.redirect = sameOrigin
        ? {
            sameOrigin,
            path: target.pathname,
            queryKeys: [...new Set(target.searchParams.keys())].sort(),
            hashPresent: Boolean(target.hash),
            ...(target.searchParams.get('error') && /^[a-z0-9_-]{1,64}$/i.test(target.searchParams.get('error')!)
              ? { errorCode: target.searchParams.get('error')! }
              : {}),
          }
        : { sameOrigin };
    }
    responses.push(entry);
  });

  return {
    requests: () => [...requests],
    responses: () => [...responses],
    requestCount: (path: string) => requests.filter((request) => request.path === path).length,
  };
}

function authContextOptions(baseURL: string, projectName: string) {
  if (projectName !== 'mobile-webkit-auth') return { baseURL };
  const device = devices['iPhone 13'];
  return {
    baseURL,
    userAgent: device.userAgent,
    viewport: device.viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile,
    hasTouch: device.hasTouch,
  };
}

async function safeCookieMetadata(context: BrowserContext, baseURL: string, type: 'state' | 'session') {
  const cookies = await context.cookies(baseURL);
  return cookies
    .filter(({ name }) => type === 'state' ? /state/i.test(name) : /session_token/i.test(name))
    .map(({ name, httpOnly, sameSite, secure }) => ({ name, httpOnly, sameSite, secure }));
}

async function navigateCapturedCallback(page: Page, callbackURL: string) {
  try {
    return await page.goto(callbackURL, { waitUntil: 'domcontentloaded' });
  } catch {
    throw new Error('Local fake OAuth callback navigation failed; callback URL withheld.');
  }
}

async function expectRecovery(page: Page, expectedText: RegExp) {
  await expect(page.getByTestId('auth-recovery')).toContainText(expectedText);
  await expect(page.getByTestId('google-signin')).toBeEnabled();
  await expect(page.getByTestId('email')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.location.search)).toBe('');
}

for (const [label, path] of [
  ['item', '/items/f004-return-item?view=thesis#notes'],
  ['review event', '/reviews/f004-return-review?source=reminder#plan'],
  ['price event', '/price-events/f004-return-price?range=month#chart'],
] as const) {
  test(`Google callback returns to the safe ${label} destination and keeps the real session`, async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    const attempts = await installFakeGoogle(page);
    await openSignIn(page, path);
    await signInWithGoogle(page);

    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.usesS256).toBe(true);
    expect(await page.evaluate(() => `${location.pathname}${location.search}${location.hash}`)).toBe(path);
    expect(await meStatus(page)).toBe(200);

    const cookies = await page.context().cookies(baseURL!);
    const session = cookies.find((cookie) => cookie.name.includes('session_token'));
    expect(session).toMatchObject({ httpOnly: true, secure: false });

    await page.reload();
    await expect(page.getByTestId('account-email')).toHaveText(
      FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email,
    );
    expect(await meStatus(page)).toBe(200);
  });
}

test('does not store credential-like URL parameters in the return path', async ({ page }) => {
  assertIsolatedDatabase();
  const attempts = await installFakeGoogle(page, ['hold']);
  let savedRecord: string | null = null;
  await page.route('**/api/v1/auth/sign-in/social', async (route) => {
    savedRecord = await page.evaluate(() => sessionStorage.getItem('stockalarm.auth-return.v1'));
    await route.continue();
  });

  await openSignIn(
    page,
    '/items/f004-private-query?tab=thesis&state=redacted&access_token=redacted&email=redacted%40example.invalid#token=redacted',
  );
  await page.getByTestId('google-signin').click();
  await expect.poll(() => attempts.length).toBe(1);

  expect(savedRecord).toBeTruthy();
  const stored = JSON.parse(savedRecord ?? '{}') as { path?: string };
  expect(stored.path).toBe('/items/f004-private-query?tab=thesis');
});

test('missing state returns to branded recovery and a fresh retry succeeds in the same tab', async ({ page }) => {
  assertIsolatedDatabase();
  const attempts = await installFakeGoogle(page, ['missing-state', 'success']);
  const returnPath = '/price-events/f004-retry?range=month#chart';
  await openSignIn(page, returnPath);

  await page.getByTestId('google-signin').click();
  await expectRecovery(page, /fresh attempt/i);
  expect(await meStatus(page)).toBe(401);

  await page.getByTestId('google-signin').click();
  await expect(page.getByTestId('account-email')).toHaveText(
    FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email,
  );
  expect(attempts).toHaveLength(2);
  expect(await page.evaluate(() => `${location.pathname}${location.search}${location.hash}`)).toBe(returnPath);
  expect(await meStatus(page)).toBe(200);
});

test('a newly opened protected route takes precedence over an abandoned OAuth return', async ({ page }) => {
  assertIsolatedDatabase();
  const attempts = await installFakeGoogle(page, ['missing-state', 'success']);
  const abandonedPath = '/reviews/f004-abandoned-a?source=old#old-plan';
  const requestedPath = '/reviews/f004-requested-b?source=reminder#current-plan';

  await openSignIn(page, abandonedPath);
  await page.getByTestId('google-signin').click();
  await expectRecovery(page, /fresh attempt/i);
  expect(attempts).toHaveLength(1);

  // Simulate the user abandoning A and opening a different protected reminder
  // in the same tab before starting sign-in again.
  await openSignIn(page, requestedPath);
  expect(await startGoogleAndReadCallback(page)).toBe(requestedPath);
  await expect(page.getByTestId('account-email')).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]?.usesS256).toBe(true);
  expect(await meStatus(page)).toBe(200);
  expect(await page.evaluate(() => `${location.pathname}${location.search}${location.hash}`)).toBe(requestedPath);
});

test('expired, corrupt, off-origin, and unavailable return storage falls back safely', async ({ page }) => {
  assertIsolatedDatabase();
  await installFakeGoogle(page, ['hold', 'hold', 'hold', 'hold', 'hold']);

  const records = [
    { path: '/reviews/expired-record', expiresAt: 0 },
    { path: 'https://outside.example/reviews/external', expiresAt: Date.now() + 60_000 },
    { path: '/api/v1/auth/callback/google', expiresAt: Date.now() + 60_000 },
  ];
  for (const record of records) {
    await openSignIn(page, 'http://localhost:4321/login');
    await page.evaluate((value) => {
      sessionStorage.setItem('stockalarm.auth-return.v1', JSON.stringify(value));
    }, record);
    expect(await startGoogleAndReadCallback(page)).toBe('/');
    await expect(page.getByText('Authorization is waiting')).toBeVisible();
  }

  await openSignIn(page, 'http://localhost:4321/login');
  await page.evaluate(() => sessionStorage.setItem('stockalarm.auth-return.v1', 'not-json'));
  expect(await startGoogleAndReadCallback(page)).toBe('/');
  await expect(page.getByText('Authorization is waiting')).toBeVisible();

  await openSignIn(page, 'http://localhost:4321/login');
  await page.evaluate(() => {
    const blocked = () => { throw new DOMException('storage unavailable', 'SecurityError'); };
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      Object.defineProperty(Storage.prototype, method, { configurable: true, value: blocked });
    }
  });
  expect(await startGoogleAndReadCallback(page)).toBe('/');
});

test('email retry uses the newly opened review and its saved strategy snapshot', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  await seedDirectory(baseURL!);
  const email = uniqueEmail('f004-return-selection');
  await signIn(page, email, baseURL!);

  async function createDueReview(symbol: string, strategy: string): Promise<string> {
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill(symbol);
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill(strategy);
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    await page.getByTestId('review-date').fill('2000-01-01T12:00');
    await page.getByTestId('create-review').click();
    await expect(page.getByTestId('review-plans').locator('li')).toHaveCount(1);
    return itemId;
  }

  const strategyA = 'Abandoned reminder A strategy.';
  const strategyB = 'Current reminder B strategy.';
  const itemA = await createDueReview('MSFT', strategyA);
  const itemB = await createDueReview('AAPL', strategyB);
  await dispatcherTestAction(baseURL!, 'run-alarm');
  const inspection = await dispatcherTestAction<{
    occurrences: Array<{ id: string; item_id: string }>;
  }>(baseURL!, 'inspect');
  const occurrenceA = inspection.occurrences.find((occurrence) => occurrence.item_id === itemA);
  const occurrenceB = inspection.occurrences.find((occurrence) => occurrence.item_id === itemB);
  if (!occurrenceA || !occurrenceB) throw new Error('Local review fixtures were not materialized.');
  const pathA = `/reviews/${occurrenceA.id}?source=old#saved-version`;
  const pathB = `/reviews/${occurrenceB.id}?source=reminder#saved-version`;

  await page.getByTestId('sign-out').click();
  await expect(page.getByTestId('email')).toBeVisible();

  await page.goto(pathA);
  const firstRequest = await page.request.post(`${baseURL}/api/v1/auth/sign-in/magic-link`, {
    headers: { origin: baseURL! },
    data: { email, callbackURL: pathA },
  });
  expect(firstRequest.status()).toBe(200);
  const abandonedURL = new URL(await latestMagicLinkUrl(baseURL!));
  expect(abandonedURL.searchParams.get('callbackURL')).toBe(pathA);

  // Leave A's pre-rollout-compatible link unused, then request a new destination.
  await page.goto(pathB);
  const secondRequest = await page.request.post(`${baseURL}/api/v1/auth/sign-in/magic-link`, {
    headers: { origin: baseURL! },
    data: { email, callbackURL: pathB },
  });
  expect(secondRequest.status()).toBe(200);

  const verificationURL = await latestMagicLinkUrl(baseURL!);
  const verification = new URL(verificationURL);
  expect(verification.pathname).toBe('/api/v1/auth/magic-link/verify');
  expect(verification.searchParams.get('callbackURL')).toBe(pathB);
  try {
    await page.goto(verificationURL, { waitUntil: 'domcontentloaded' });
  } catch {
    throw new Error('Captured local magic-link verification navigation failed.');
  }
  expect(await page.evaluate(() => `${location.pathname}${location.search}${location.hash}`)).toBe(pathB);
  await expect(page.getByTestId('review-snapshot')).toHaveText(strategyB);
  expect(await page.getByTestId('review-snapshot').textContent()).not.toBe(strategyA);
});

test('expired OAuth state returns to recovery without creating a session', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  const attempts = await installFakeGoogle(page, ['hold']);
  await openSignIn(page, '/reviews/f004-expired');
  await page.getByTestId('google-signin').click();
  await expect.poll(() => attempts.length).toBe(1);

  const stateCookieNames = (await page.context().cookies(baseURL!))
    .filter((cookie) => /state/i.test(cookie.name))
    .map(({ name, httpOnly, sameSite, secure }) => ({ name, httpOnly, sameSite, secure }));
  expect(stateCookieNames.some((cookie) => cookie.httpOnly)).toBe(true);

  const controlToken = process.env.STOCKALARM_E2E_CONTROL_TOKEN;
  expect(controlToken).toBeTruthy();
  const expired = await fetch(`${baseURL}/__e2e__/oauth-state/expire`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-stockalarm-e2e-control': controlToken!,
    },
    body: JSON.stringify({ state: attempts[0]!.state }),
  });
  expect(expired.status).toBe(204);

  await page.evaluate((callbackURL) => window.location.assign(callbackURL), attempts[0]!.callbackURL);
  await expectRecovery(page, /could not be verified/i);
  expect(await meStatus(page)).toBe(401);
  expect((await page.context().cookies(baseURL!)).some((cookie) => cookie.name.includes('session_token'))).toBe(false);
});

test('a second OAuth start overwrites the shared state cookie and the first callback recovers safely', async ({ browser, baseURL }) => {
  assertIsolatedDatabase();
  const context = await browser.newContext({ baseURL: baseURL! });
  try {
    const firstPage = await context.newPage();
    const firstAttempts = await installFakeGoogle(firstPage, ['hold']);
    await openSignIn(firstPage, '/items/f004-first-tab');
    await firstPage.getByTestId('google-signin').click();
    await expect.poll(() => firstAttempts.length).toBe(1);

    const secondPage = await context.newPage();
    const secondAttempts = await installFakeGoogle(secondPage, ['hold']);
    await openSignIn(secondPage, '/reviews/f004-second-tab');
    await secondPage.getByTestId('google-signin').click();
    await expect.poll(() => secondAttempts.length).toBe(1);

    const stateCookies = (await context.cookies(baseURL!)).filter((cookie) => /state/i.test(cookie.name));
    expect(stateCookies).toHaveLength(1);
    expect(stateCookies[0]).toMatchObject({ httpOnly: true });

    await firstPage.evaluate((callbackURL) => window.location.assign(callbackURL), firstAttempts[0]!.callbackURL);
    await expectRecovery(firstPage, /could not be verified/i);
    expect(await meStatus(firstPage)).toBe(401);
    await secondPage.goto('/');
    expect(await meStatus(secondPage)).toBe(401);
  } finally {
    await context.close();
  }
});

test('one OAuth start can complete in a new tab in the same browser context', async ({ browser, baseURL }, testInfo) => {
  assertIsolatedDatabase();
  const context = await browser.newContext(authContextOptions(baseURL!, testInfo.project.name));
  try {
    const pathA = '/reviews/f004-same-context?source=handoff#plan';
    const pageA = await context.newPage();
    const stagesA = recordAuthStages(pageA);
    const attemptsA = await installFakeGoogle(pageA, ['hold']);
    await openSignIn(pageA, pathA);
    const submittedCallbackPath = new URL(await startGoogleAndReadCallback(pageA), baseURL!).pathname;
    await expect.poll(() => attemptsA.length).toBe(1);
    expect(submittedCallbackPath).toBe('/reviews/f004-same-context');
    expect(attemptsA[0]!.usesS256).toBe(true);
    const stateCookiesAfterStart = await safeCookieMetadata(context, baseURL!, 'state');
    expect(stateCookiesAfterStart.length).toBeGreaterThan(0);
    expect(stateCookiesAfterStart.some((cookie) => cookie.httpOnly)).toBe(true);

    const pageB = await context.newPage();
    const stagesB = recordAuthStages(pageB);
    await navigateCapturedCallback(pageB, attemptsA[0]!.callbackURL);
    await expect(pageB.getByTestId('account-email')).toBeVisible();
    expect(await meStatus(pageB)).toBe(200);
    const sessionCookieAfterCallback = (await safeCookieMetadata(context, baseURL!, 'session')).length > 0;
    expect(sessionCookieAfterCallback).toBe(true);
    await expect(pageB).toHaveURL(/\/reviews\/f004-same-context\?source=handoff#plan$/);

    await pageB.reload();
    await expect(pageB.getByTestId('account-email')).toBeVisible();
    expect(await meStatus(pageB)).toBe(200);
    await expect(pageA).toHaveURL(/accounts\.google\.com/);
    await pageA.goto('/reviews/f004-same-context');
    expect(await meStatus(pageA)).toBe(200);

    expect(stagesA.requestCount('/api/v1/auth/sign-in/social')).toBe(1);
    expect(stagesB.requestCount('/api/v1/auth/sign-in/social')).toBe(0);
    const callbackResponses = stagesB.responses().filter(({ path }) => path === '/api/v1/auth/callback/google');
    expect(callbackResponses).toHaveLength(1);
    expect(callbackResponses[0]).toMatchObject({ status: 302, redirect: { sameOrigin: true, path: '/reviews/f004-same-context' } });

    process.stdout.write(`[F004_HANDOFF_EVIDENCE] ${JSON.stringify({
      scenario: 'same-browser-context-new-tab',
      engine: browser.browserType().name(),
      engineVersion: browser.version(),
      startRequests: stagesA.requests().filter(({ path }) => path === '/api/v1/auth/sign-in/social'),
      callbackResponses,
      meStatuses: stagesB.responses().filter(({ path }) => path === '/api/v1/me').map(({ status }) => status),
      stateCookiesAfterStart,
      sessionCookieAfterCallback,
      reloadMeStatus: await meStatus(pageB),
      returnRoute: await pageB.evaluate(() => ({
        path: location.pathname,
        queryKeys: [...new Set(new URLSearchParams(location.search).keys())].sort(),
        hashPresent: Boolean(location.hash),
      })),
      secondTabOAuthStartCount: stagesB.requestCount('/api/v1/auth/sign-in/social'),
    })}\n`);
  } finally {
    await context.close();
  }
});

test('an OAuth callback in an independent browser context is rejected and fresh sign-in succeeds there', async ({ browser, baseURL }, testInfo) => {
  assertIsolatedDatabase();
  const contextA = await browser.newContext(authContextOptions(baseURL!, testInfo.project.name));
  const contextB = await browser.newContext(authContextOptions(baseURL!, testInfo.project.name));
  try {
    const pageA = await contextA.newPage();
    const stagesA = recordAuthStages(pageA);
    const attemptsA = await installFakeGoogle(pageA, ['hold']);
    await openSignIn(pageA, '/items/f004-independent-context-a');
    const submittedCallbackPath = new URL(await startGoogleAndReadCallback(pageA), baseURL!).pathname;
    await expect.poll(() => attemptsA.length).toBe(1);
    expect(submittedCallbackPath).toBe('/items/f004-independent-context-a');
    expect(stagesA.requestCount('/api/v1/auth/sign-in/social')).toBe(1);
    const contextAStateCookies = await safeCookieMetadata(contextA, baseURL!, 'state');
    expect(contextAStateCookies.length).toBeGreaterThan(0);

    const pageB = await contextB.newPage();
    const stagesB = recordAuthStages(pageB);
    const retryAttempts = await installFakeGoogle(pageB, ['success']);
    const contextBStateCookiesBeforeCallback = await safeCookieMetadata(contextB, baseURL!, 'state');
    expect(contextBStateCookiesBeforeCallback).toHaveLength(0);
    await navigateCapturedCallback(pageB, attemptsA[0]!.callbackURL);
    await expectRecovery(pageB, /could not be verified|fresh attempt/i);
    expect(await meStatus(pageB)).toBe(401);
    expect((await safeCookieMetadata(contextB, baseURL!, 'session'))).toHaveLength(0);
    expect(stagesB.requestCount('/api/v1/auth/sign-in/social')).toBe(0);
    expect(retryAttempts).toHaveLength(0);
    const rejectedCallbackResponses = stagesB.responses().filter(({ path }) => path === '/api/v1/auth/callback/google');
    expect(rejectedCallbackResponses).toHaveLength(1);
    expect(rejectedCallbackResponses[0]).toMatchObject({ status: 302, redirect: { sameOrigin: true, path: '/login' } });

    await pageB.getByTestId('google-signin').click();
    await expect(pageB.getByTestId('account-email')).toBeVisible();
    expect(retryAttempts).toHaveLength(1);
    expect(retryAttempts[0]!.usesS256).toBe(true);
    expect(await meStatus(pageB)).toBe(200);
    expect((await safeCookieMetadata(contextB, baseURL!, 'session')).length).toBeGreaterThan(0);
    await pageB.reload();
    await expect(pageB.getByTestId('account-email')).toBeVisible();
    expect(await meStatus(pageB)).toBe(200);
    expect(await pageB.evaluate(() => location.pathname)).toBe('/');
    expect(stagesB.requestCount('/api/v1/auth/sign-in/social')).toBe(1);

    process.stdout.write(`[F004_HANDOFF_EVIDENCE] ${JSON.stringify({
      scenario: 'independent-context-reject-then-fresh-retry',
      engine: browser.browserType().name(),
      engineVersion: browser.version(),
      contextAStartRequests: stagesA.requests().filter(({ path }) => path === '/api/v1/auth/sign-in/social'),
      contextAStateCookieCount: contextAStateCookies.length,
      contextBStateCookieCountBeforeCallback: contextBStateCookiesBeforeCallback.length,
      rejectedCallbackResponses,
      meStatusBeforeRetry: 401,
      sessionCookiePresentBeforeRetry: false,
      automaticOAuthStartCountBeforeRetry: 0,
      freshRetryStartRequests: stagesB.requests().filter(({ path }) => path === '/api/v1/auth/sign-in/social'),
      freshRetryCallbackResponses: stagesB.responses().filter(({ path }) => path === '/api/v1/auth/callback/google' && path === '/api/v1/auth/callback/google').slice(1),
      meStatusAfterRetry: await meStatus(pageB),
      reloadMeStatus: await meStatus(pageB),
      sessionCookiePresentAfterRetry: (await safeCookieMetadata(contextB, baseURL!, 'session')).length > 0,
      freshRetryReturnPath: await pageB.evaluate(() => location.pathname),
    })}\n`);
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
  }
});

test('a replayed callback cannot recreate a revoked session', async ({ page }) => {
  assertIsolatedDatabase();
  const attempts = await installFakeGoogle(page);
  await openSignIn(page, '/items/f004-replay');
  await signInWithGoogle(page);
  const replayURL = attempts[0]!.callbackURL;
  expect(await meStatus(page)).toBe(200);

  await page.getByTestId('sign-out').click();
  await expect(page.getByTestId('email')).toBeVisible();
  expect(await meStatus(page)).toBe(401);

  await page.evaluate((callbackURL) => window.location.assign(callbackURL), replayURL);
  await expectRecovery(page, /could not be verified/i);
  expect(await meStatus(page)).toBe(401);
  await expect(page.getByTestId('account-email')).toHaveCount(0);
});

test('same-page duplicate activation starts only one OAuth attempt', async ({ page }) => {
  assertIsolatedDatabase();
  const attempts = await installFakeGoogle(page);
  let starts = 0;
  await page.route('**/api/v1/auth/sign-in/social', async (route) => {
    starts += 1;
    await route.continue();
  });
  await openSignIn(page, '/');

  await page.getByTestId('google-signin').evaluate((button) => {
    const click = new MouseEvent('click', { bubbles: true });
    button.dispatchEvent(click);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  await expect(page.getByTestId('account-email')).toHaveText(
    FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email,
  );
  expect(starts).toBe(1);
  expect(attempts).toHaveLength(1);
});

test('sign-in and recovery controls fit small screens and support keyboard or touch', async ({ page }, testInfo) => {
  assertIsolatedDatabase();
  const modes: ProviderMode[] = ['missing-state', 'success'];
  const attempts = await installFakeGoogle(page, modes);
  const returnPath = '/reviews/f004-accessibility?source=mobile#note';
  await openSignIn(page, returnPath);

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const documentFits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(documentFits).toBe(true);
    expect(await page.getByTestId('google-signin').evaluate((button) => button.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await expect(page.getByLabel('Email')).toBeVisible();
  }

  const googleButton = page.getByTestId('google-signin');
  if (testInfo.project.name === 'desktop-chromium-auth') {
    await googleButton.focus();
    await page.keyboard.press('Enter');
  } else {
    await googleButton.tap();
  }

  await expectRecovery(page, /fresh attempt/i);
  const retryButton = page.getByTestId('google-signin');
  if (testInfo.project.name === 'desktop-chromium-auth') {
    await retryButton.focus();
    await page.keyboard.press('Enter');
  } else {
    await retryButton.tap();
  }

  await expect(page.getByTestId('account-email')).toHaveText(
    FAKE_GOOGLE_PROFILES[FAKE_GOOGLE_CODES.newUser].email,
  );
  expect(attempts).toHaveLength(2);
  expect(await page.evaluate(() => `${location.pathname}${location.search}${location.hash}`)).toBe(returnPath);
});
