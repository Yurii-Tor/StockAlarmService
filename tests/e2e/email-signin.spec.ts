import { expect, test } from '@playwright/test';
import {
  assertIsolatedDatabase,
  consumeEmailSignInMessages,
  emailSignInChallengeStatuses,
  expireEmailSignInChallenge,
  latestEmailSignInMessage,
  setEmailSignInLastSentAt,
  uniqueEmail,
} from './helpers';

test('mobile code entry preserves pasted leading zeroes and keeps resend and email editing usable', async ({ page }) => {
  assertIsolatedDatabase();
  await page.clock.install({ time: new Date('2026-10-03T00:00:00Z') });
  const sends: Array<{ email: string; callbackURL: string }> = [];
  let verificationBody: { email: string; code: string } | null = null;

  await page.route('**/api/v1/auth/methods', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      magicLink: { available: true, transport: 'fake', transportConfigured: false },
      google: { available: true },
      apple: { available: false },
    }),
  }));
  await page.route('**/api/v1/auth/email-sign-in/request', async (route) => {
    const body = route.request().postDataJSON() as { email: string; callbackURL: string };
    sends.push(body);
    if (sends.length === 2) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'throttled', retryAfterSeconds: 47 }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'sent', expiresAt: Date.now() + 900_000, resendAfterSeconds: 60 }),
    });
  });
  await page.route('**/api/v1/auth/email-sign-in/verify-code', async (route) => {
    verificationBody = route.request().postDataJSON() as { email: string; code: string };
    await route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Synthetic invalid code.' }),
    });
  });

  await page.goto('/login');
  await page.getByLabel('Email').fill('mobile-code@example.test');
  await page.getByTestId('send-email-signin').tap();
  await expect(page.getByTestId('email-signin-code')).toBeVisible();

  const code = page.getByLabel('Six-digit sign-in code');
  await expect(code).toHaveAttribute('type', 'text');
  await expect(code).toHaveAttribute('inputmode', 'numeric');
  await expect(code).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(code).toHaveAttribute('maxlength', '6');
  await code.fill('000042');
  await expect(code).toHaveValue('000042');
  const resend = page.getByTestId('resend-email-signin');
  await expect(resend).toBeDisabled();
  await expect(resend).toContainText('60 seconds');
  await page.getByTestId('verify-email-signin-code').tap();
  await expect(page.getByRole('alert')).toContainText('incorrect, expired, or already used');
  expect(verificationBody).toEqual({ email: 'mobile-code@example.test', code: '000042' });

  await page.clock.fastForward(60_001);
  await expect(resend).toBeEnabled();
  await resend.tap();
  await expect(page.getByRole('status')).toContainText('No new email was sent');
  await expect(page.getByRole('status')).toContainText('47 seconds');
  await expect(page.getByTestId('email-signin-code')).toBeVisible();
  await expect(resend).toBeDisabled();
  await expect(resend).toContainText('47 seconds');

  await page.getByTestId('change-signin-email').tap();
  const emailInput = page.getByLabel('Email');
  await expect(emailInput).toHaveValue('mobile-code@example.test');
  await emailInput.fill('changed-address@example.test');
  await expect(page.getByTestId('send-email-signin')).toBeDisabled();
  await page.clock.fastForward(47_001);
  await expect(page.getByTestId('send-email-signin')).toBeEnabled();
  await page.getByTestId('send-email-signin').tap();
  await expect(page.getByTestId('email-signin-code-sent')).toContainText('changed-address@example.test');

  expect(sends).toHaveLength(3);
  expect(sends.map(({ email: value }) => value)).toEqual([
    'mobile-code@example.test',
    'mobile-code@example.test',
    'changed-address@example.test',
  ]);
  expect(sends.every(({ callbackURL }) => callbackURL.startsWith('/'))).toBe(true);
  await expect(page.getByTestId('google-signin')).toBeVisible();
});

test('real local email flow recovers the original code after reload and keeps its protected destination and session', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  if (!baseURL) throw new Error('The isolated browser server did not provide a base URL.');

  const email = uniqueEmail('t006-reload');
  await page.goto('/settings/email');
  await expect(page.getByLabel('Email')).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByTestId('send-email-signin').tap();
  await expect(page.getByTestId('email-signin-code')).toBeVisible();

  const message = await latestEmailSignInMessage(baseURL);
  expect(message.to).toBe(email);
  expect(message.subject).toContain('code and link');
  const code = message.text.match(/Your StockAlarm sign-in code is: ([0-9]{6})/)?.[1];
  expect(code).toMatch(/^[0-9]{6}$/);

  // Make the local fixture's cooldown deterministic; the API and D1 claim are real.
  setEmailSignInLastSentAt(email, Date.now() - 5_000);
  await page.reload();
  await expect(page.getByLabel('Email')).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByTestId('send-email-signin').tap();
  await expect(page.getByRole('status')).toContainText('No new email was sent');
  await expect(page.getByTestId('use-existing-email-code')).toBeEnabled();
  await expect(page.getByTestId('email-signin-code')).toHaveCount(0);

  await page.getByTestId('use-existing-email-code').tap();
  await expect(page.getByTestId('email-signin-code')).toBeVisible();
  await expect(page.getByRole('status')).toContainText('does not send a new email');
  expect(emailSignInChallengeStatuses(email)).toEqual(['active']);

  const storedValues = await page.evaluate(() => [
    ...Object.keys(sessionStorage).map((key) => sessionStorage.getItem(key) ?? ''),
    ...Object.keys(localStorage).map((key) => localStorage.getItem(key) ?? ''),
  ].join('\n'));
  expect(storedValues).not.toContain(email);
  expect(storedValues).not.toContain(code!);
  expect(storedValues).not.toContain('token=');

  await page.getByLabel('Six-digit sign-in code').fill(code!);
  await page.getByTestId('verify-email-signin-code').tap();
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/settings/email');
  expect(emailSignInChallengeStatuses(email)).toEqual(['consumed']);
  await expect(consumeEmailSignInMessages(baseURL)).resolves.toHaveLength(0);

  await page.reload();
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/settings/email');
});

test('cold manual code entry works without browser storage and shows the real expired-code error', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  if (!baseURL) throw new Error('The isolated browser server did not provide a base URL.');

  await page.addInitScript(() => {
    const unavailable = () => { throw new DOMException('Storage unavailable', 'SecurityError'); };
    Object.defineProperty(window, 'sessionStorage', { configurable: true, get: unavailable });
    Object.defineProperty(window, 'localStorage', { configurable: true, get: unavailable });
  });

  const email = uniqueEmail('t006-expired');
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByTestId('send-email-signin').tap();
  const message = await latestEmailSignInMessage(baseURL);
  const code = message.text.match(/Your StockAlarm sign-in code is: ([0-9]{6})/)?.[1];
  expect(code).toMatch(/^[0-9]{6}$/);
  expireEmailSignInChallenge(email);

  await page.reload();
  await expect(page.getByLabel('Email')).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await expect(page.getByTestId('use-existing-email-code')).toBeEnabled();
  await page.getByTestId('use-existing-email-code').tap();
  await page.getByLabel('Six-digit sign-in code').fill(code!);
  await page.getByTestId('verify-email-signin-code').tap();

  await expect(page.getByRole('alert')).toContainText('incorrect, expired, or already used');
  await expect(page.getByTestId('email-signin-code')).toBeVisible();
});

test('a delivery error leaves the email form usable and does not claim success', async ({ page }) => {
  assertIsolatedDatabase();
  await page.route('**/api/v1/auth/methods', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      magicLink: { available: true, transport: 'fake', transportConfigured: false },
      google: { available: false },
      apple: { available: false },
    }),
  }));
  await page.route('**/api/v1/auth/email-sign-in/request', (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ message: 'Synthetic delivery failure.' }),
  }));

  await page.goto('/login');
  await page.getByLabel('Email').fill('mail-failure@example.test');
  await page.getByTestId('send-email-signin').tap();

  await expect(page.getByRole('alert')).toContainText('We could not send the email');
  await expect(page.getByLabel('Email')).toHaveValue('mail-failure@example.test');
  await expect(page.getByTestId('email-signin-code')).toHaveCount(0);
  await expect(page.getByTestId('send-email-signin')).toBeEnabled();
});

test('the email link landing waits for an explicit Continue action and hides the token before posting it', async ({ page }) => {
  assertIsolatedDatabase();
  let postedToken: string | null = null;
  await page.route('**/api/v1/auth/email-sign-in/verify-link', async (route) => {
    postedToken = (route.request().postDataJSON() as { token: string }).token;
    await route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Synthetic expired link.' }),
    });
  });

  const token = 'A'.repeat(43);
  const preview = await page.goto(`/api/v1/auth/email-sign-in/link#token=${token}`);
  expect(preview?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Continue to StockAlarm' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled();
  expect(new URL(page.url()).hash).toBe('');
  expect(postedToken).toBeNull();

  await page.getByRole('button', { name: 'Continue' }).tap();
  await expect.poll(() => postedToken).toBe(token);
  await expect(page.getByRole('status')).toContainText('could not be used');
});
