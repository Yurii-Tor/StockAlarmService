import { expect, test } from '@playwright/test';
import { assertIsolatedDatabase, seedDirectory, signIn, uniqueEmail } from './helpers';

test.describe('sign out', () => {
  test('revokes the session, blocks history and deep-link restoration, and keeps user data across account switching', async ({
    page,
    baseURL,
    browserName,
  }, testInfo) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    expect(browserName).toBe('chromium');
    expect(testInfo.project.name).toMatch(/^(mobile-chromium|desktop-chromium-sign-out)$/);

    const firstEmail = uniqueEmail('sign-out-first');
    const secondEmail = uniqueEmail('sign-out-second');
    await page.goto('/login');
    await expect(page.getByTestId('email')).toBeVisible();
    await expect(page.getByTestId('sign-out')).toHaveCount(0);
    await signIn(page, firstEmail, baseURL!);
    await expect(page.getByTestId('account-email')).toHaveText(firstEmail);
    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 320, height: 844 });
      const noHorizontalOverflow = await page.evaluate(() => {
        const browser = globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
          window: { innerWidth: number };
        };
        return browser.document.documentElement.scrollWidth <= browser.window.innerWidth;
      });
      expect(noHorizontalOverflow).toBe(true);
    }

    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('AAPL');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('Keep this decision and its reminder after sign-out.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    const itemPath = new URL(page.url()).pathname;

    await page.getByTestId('review-date').fill('2040-01-01T12:00');
    await page.getByTestId('create-review').click();
    const savedPlan = page.getByTestId('review-plans').locator('li');
    await expect(savedPlan).toHaveCount(1);
    await expect(savedPlan).toContainText('2040-01-01T12:00');

    const settingsBefore = await page.evaluate(async () => {
      const response = await fetch('/api/v1/me');
      if (!response.ok) throw new Error(`Session read failed: ${response.status}`);
      return (await response.json() as { settings: unknown }).settings;
    });

    await page.goto('/settings/email');
    await expect(page.getByTestId('sign-out')).toBeVisible();
    await page.goto(itemPath);
    const signOut = page.getByTestId('sign-out');
    await expect(signOut).toBeVisible();
    const touchHeight = await signOut.evaluate((button) => button.getBoundingClientRect().height);
    expect(touchHeight).toBeGreaterThanOrEqual(44);
    const activateSignOut = async () => {
      if (testInfo.project.name === 'mobile-chromium') {
        const box = await signOut.boundingBox();
        if (!box) throw new Error('The mobile sign-out button has no visible touch target.');
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      } else {
        await signOut.focus();
        await page.keyboard.press('Enter');
      }
    };
    const [signOutResponse] = await Promise.all([
      page.waitForResponse((response) =>
        response.url().includes('/api/v1/auth/sign-out') && response.request().method() === 'POST',
      ),
      activateSignOut(),
    ]);
    expect(signOutResponse.status()).toBe(200);
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId('email')).toBeVisible();
    await expect(page.getByTestId('sign-out')).toHaveCount(0);

    const remainingSessionCookies = (await page.context().cookies(baseURL!))
      .filter((cookie) => cookie.name.toLowerCase().includes('session_token'));
    expect(remainingSessionCookies).toHaveLength(0);
    const protectedStatus = await page.evaluate(async () => {
      const [me, items] = await Promise.all([
        fetch('/api/v1/me'),
        fetch('/api/v1/investment-items'),
      ]);
      return { me: me.status, items: items.status };
    });
    expect(protectedStatus).toEqual({ me: 401, items: 401 });

    await page.reload();
    await expect(page.getByTestId('email')).toBeVisible();
    await page.goto(itemPath);
    await expect(page.getByTestId('email')).toBeVisible();
    await expect(page.getByRole('heading', { name: /AAPL/ })).toHaveCount(0);
    await page.goBack();
    await expect(page.getByTestId('email')).toBeVisible();

    await signIn(page, secondEmail, baseURL!);
    await expect(page.getByTestId('account-email')).toHaveText(secondEmail);
    await expect(page.getByTestId('item-list')).toHaveCount(0);
    const otherAccountItemStatus = await page.evaluate(async (path) =>
      (await fetch(`/api/v1${path.replace('/items/', '/investment-items/')}`)).status,
    itemPath);
    expect(otherAccountItemStatus).toBe(404);

    await page.getByTestId('sign-out').click();
    await expect(page.getByTestId('email')).toBeVisible();
    await signIn(page, firstEmail, baseURL!);
    await expect(page.getByTestId('account-email')).toHaveText(firstEmail);
    await expect(page.getByTestId('item-list')).toContainText('AAPL');
    const settingsAfter = await page.evaluate(async () => {
      const response = await fetch('/api/v1/me');
      if (!response.ok) throw new Error(`Session read failed: ${response.status}`);
      return (await response.json() as { settings: unknown }).settings;
    });
    expect(settingsAfter).toEqual(settingsBefore);

    await page.goto(itemPath);
    await expect(page.getByTestId('review-plans').locator('li')).toContainText('2040-01-01T12:00');
  });

  test('keeps the user signed in after HTTP and network failures and blocks duplicate requests', async ({
    page,
    baseURL,
  }) => {
    assertIsolatedDatabase();
    await signIn(page, uniqueEmail('sign-out-retry'), baseURL!);
    await page.goto('/settings/email');
    const signOut = page.getByTestId('sign-out');
    let calls = 0;
    let releaseRequest = () => {};
    const held = new Promise<void>((resolve) => { releaseRequest = resolve; });
    await page.route('**/api/v1/auth/sign-out', async (route) => {
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/problem+json',
          body: JSON.stringify({ title: 'Sign out not confirmed', status: 503 }),
        });
        return;
      }
      await held;
      await route.abort('internetdisconnected');
    });

    const httpFailureResponse = await Promise.all([
      page.waitForResponse((response) =>
        response.url().includes('/api/v1/auth/sign-out') && response.request().method() === 'POST',
      ),
      signOut.click(),
    ]).then(([response]) => response);
    expect(httpFailureResponse.status()).toBe(503);
    await expect(page.getByRole('alert')).toHaveText('Could not confirm sign-out. Check your connection and try again.');
    await expect(page.getByTestId('account-email')).toBeVisible();
    await expect(signOut).toBeEnabled();
    expect(await page.evaluate(async () => (await fetch('/api/v1/me')).status)).toBe(200);

    const requestStarted = page.waitForRequest((request) =>
      request.url().includes('/api/v1/auth/sign-out') && request.method() === 'POST',
    );
    const clickRequest = signOut.click();
    await requestStarted;
    await expect(signOut).toBeDisabled();
    await expect(signOut).toHaveText('Signing out…');
    await signOut.dispatchEvent('click');
    await expect.poll(() => calls).toBe(2);
    releaseRequest();
    await clickRequest;

    await expect(page.getByRole('alert')).toHaveText('Could not confirm sign-out. Check your connection and try again.');
    await expect(page.getByTestId('account-email')).toBeVisible();
    await expect(signOut).toBeEnabled();
    const sessionStatus = await page.evaluate(async () =>
      (await fetch('/api/v1/me')).status,
    );
    expect(sessionStatus).toBe(200);

    await page.unroute('**/api/v1/auth/sign-out');
    const [retryResponse] = await Promise.all([
      page.waitForResponse((response) =>
        response.url().includes('/api/v1/auth/sign-out') && response.request().method() === 'POST',
      ),
      signOut.click(),
    ]);
    expect(retryResponse.status()).toBe(200);
    await expect(page.getByTestId('email')).toBeVisible();
  });
});
