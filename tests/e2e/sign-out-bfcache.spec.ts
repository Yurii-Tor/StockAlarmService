import { expect, test, type Page } from '@playwright/test';
import { assertIsolatedDatabase, seedDirectory, signIn, uniqueEmail } from './helpers';

type RestoreSnapshot = {
  persisted: boolean;
  bodyVisibility: string;
  gate: string | null;
  accountStillInSnapshot: boolean;
  priorItemStillInSnapshot: boolean;
};

type RestoreEnvironment = {
  __f005PageShows?: RestoreSnapshot[];
  PageTransitionEvent: new (type: string, init?: { persisted?: boolean }) => { persisted: boolean };
  addEventListener: (type: string, callback: (event: { persisted: boolean }) => void) => void;
  dispatchEvent: (event: unknown) => boolean;
  document: {
    body: { textContent: string | null };
    documentElement: { getAttribute: (name: string) => string | null };
    querySelector: (selector: string) => unknown | null;
  };
  getComputedStyle: (element: unknown) => { visibility: string };
};

async function installRestoreRecorder(page: Page) {
  await page.addInitScript(() => {
    const target = globalThis as unknown as RestoreEnvironment;
    target.__f005PageShows = [];
    target.addEventListener('pageshow', (event) => {
      target.__f005PageShows?.push({
        persisted: event.persisted,
        bodyVisibility: target.getComputedStyle(target.document.body).visibility,
        gate: target.document.documentElement.getAttribute('data-session-restore'),
        accountStillInSnapshot: Boolean(target.document.querySelector('[data-testid="account-email"]')),
        priorItemStillInSnapshot: target.document.body.textContent?.includes('AAPL') ?? false,
      });
    });
  });
}

async function fireLifecycleEvent(page: Page, type: 'pagehide' | 'pageshow') {
  return page.evaluate((eventType) => {
    const target = globalThis as unknown as RestoreEnvironment;
    const event = new target.PageTransitionEvent(eventType, { persisted: true });
    target.dispatchEvent(event);
    return event.persisted;
  }, type);
}

test('gates private snapshots while a restored session is revalidated', async ({
  page,
  baseURL,
  browserName,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-bfcache-sign-out', 'Runs in the dedicated Chromium session-restore project.');
  assertIsolatedDatabase();
  expect(browserName).toBe('chromium');

  const launchOptions = testInfo.project.use.launchOptions as { ignoreDefaultArgs?: string[] } | undefined;
  expect(launchOptions?.ignoreDefaultArgs).toContain('--disable-back-forward-cache');
  await installRestoreRecorder(page);
  await seedDirectory(baseURL!);

  const firstEmail = uniqueEmail('restore-first');
  const secondEmail = uniqueEmail('restore-second');
  await page.goto('/login');
  await signIn(page, firstEmail, baseURL!);
  await expect(page.getByTestId('account-email')).toHaveText(firstEmail);

  await page.goto('/add');
  await page.getByTestId('ticker-search').fill('AAPL');
  await page.getByTestId('search-results').getByRole('button').first().click();
  await page.getByTestId('thesis').fill('Keep this account private across restored history.');
  await page.getByTestId('save').click();
  await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
  await page.goto('/');
  await expect(page.getByTestId('item-list')).toContainText('AAPL');

  // Both pages retain account A's private DOM while a third page changes the
  // shared cookie. The lifecycle events model browser restoration because
  // this Playwright-managed Chromium delegate does not restore BFCache pages.
  const switchSnapshot = await page.context().newPage();
  await installRestoreRecorder(switchSnapshot);
  await switchSnapshot.goto('/');
  await expect(switchSnapshot.getByTestId('account-email')).toHaveText(firstEmail);
  await expect(switchSnapshot.getByTestId('item-list')).toContainText('AAPL');

  const sessionActor = await page.context().newPage();
  await sessionActor.goto('/settings/email');
  await expect(sessionActor.getByTestId('sign-out')).toBeVisible();
  await sessionActor.getByTestId('sign-out').click();
  await expect(sessionActor.getByTestId('email')).toBeVisible();

  expect(await fireLifecycleEvent(page, 'pagehide')).toBe(true);
  const logoutSnapshot = await page.evaluate(() => {
    const target = globalThis as unknown as RestoreEnvironment;
    return {
      bodyVisibility: target.getComputedStyle(target.document.body).visibility,
      gate: target.document.documentElement.getAttribute('data-session-restore'),
      accountStillInSnapshot: Boolean(target.document.querySelector('[data-testid="account-email"]')),
      priorItemStillInSnapshot: target.document.body.textContent?.includes('AAPL') ?? false,
    };
  });
  expect(logoutSnapshot).toEqual({
    bodyVisibility: 'hidden',
    gate: 'pending',
    accountStillInSnapshot: true,
    priorItemStillInSnapshot: true,
  });
  expect(await fireLifecycleEvent(page, 'pageshow')).toBe(true);
  const logoutRestore = await page.evaluate(() =>
    (globalThis as unknown as RestoreEnvironment).__f005PageShows?.at(-1) ?? null,
  );
  expect(logoutRestore).toMatchObject({
    persisted: true,
    bodyVisibility: 'hidden',
    gate: 'pending',
    accountStillInSnapshot: true,
    priorItemStillInSnapshot: true,
  });
  await expect(page.getByTestId('email')).toBeVisible();
  await expect(page.getByTestId('account-email')).toHaveCount(0);
  expect(await page.evaluate(async () => (await fetch('/api/v1/me')).status)).toBe(401);

  await signIn(sessionActor, secondEmail, baseURL!);
  await expect(sessionActor.getByTestId('account-email')).toHaveText(secondEmail);

  expect(await fireLifecycleEvent(switchSnapshot, 'pagehide')).toBe(true);
  const switchSnapshotGated = await switchSnapshot.evaluate(() => {
    const target = globalThis as unknown as RestoreEnvironment;
    return {
      bodyVisibility: target.getComputedStyle(target.document.body).visibility,
      gate: target.document.documentElement.getAttribute('data-session-restore'),
      accountStillInSnapshot: Boolean(target.document.querySelector('[data-testid="account-email"]')),
      priorItemStillInSnapshot: target.document.body.textContent?.includes('AAPL') ?? false,
    };
  });
  expect(switchSnapshotGated).toEqual({
    bodyVisibility: 'hidden',
    gate: 'pending',
    accountStillInSnapshot: true,
    priorItemStillInSnapshot: true,
  });
  expect(await fireLifecycleEvent(switchSnapshot, 'pageshow')).toBe(true);
  const accountSwitchRestore = await switchSnapshot.evaluate(() =>
    (globalThis as unknown as RestoreEnvironment).__f005PageShows?.at(-1) ?? null,
  );
  expect(accountSwitchRestore).toMatchObject({
    persisted: true,
    bodyVisibility: 'hidden',
    gate: 'pending',
    accountStillInSnapshot: true,
    priorItemStillInSnapshot: true,
  });
  await expect(switchSnapshot.getByTestId('account-email')).toHaveText(secondEmail);
  await expect(switchSnapshot).toHaveURL(/\/$/);
  await expect(switchSnapshot.getByTestId('item-list')).toHaveCount(0);
  await expect(switchSnapshot.getByText(/Nothing here yet/)).toBeVisible();

  const evidence = {
    engine: 'Chromium',
    restoreEvents: {
      afterLogout: logoutRestore,
      afterAccountSwitch: accountSwitchRestore,
    },
    mechanism: 'Playwright-managed Chromium dispatches a persisted PageTransitionEvent; cross-tab server session changes are real.',
  };
  console.log(`F005_SESSION_RESTORE_EVIDENCE ${JSON.stringify(evidence)}`);
  await testInfo.attach('f005-session-restore-evidence.json', {
    body: Buffer.from(JSON.stringify(evidence, null, 2)),
    contentType: 'application/json',
  });

  await switchSnapshot.close();
  await sessionActor.close();
  await expect(page.getByTestId('email')).toBeVisible();
  // Keep the original user's item intact when it signs back in.
  await signIn(page, firstEmail, baseURL!);
  await expect(page.getByTestId('account-email')).toHaveText(firstEmail);
  await expect(page.getByTestId('item-list')).toContainText('AAPL');
});
