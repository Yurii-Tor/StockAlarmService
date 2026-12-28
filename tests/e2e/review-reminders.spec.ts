import { expect, test } from '@playwright/test';
import {
  dispatcherTestAction,
  latestMagicLinkUrl,
  assertIsolatedDatabase,
  seedDirectory,
  signIn,
  uniqueEmail,
} from './helpers';

test.describe('strategy review reminders', () => {
  test('serves the prepared StockAlarm manifest and icons from nested app routes', async ({ page }) => {
    assertIsolatedDatabase();
    const documentResponse = await page.goto('/items/icon-foundation-probe');
    expect(documentResponse?.status()).toBe(200);
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');

    const manifestResponse = await page.request.get('/manifest.webmanifest');
    expect(manifestResponse.status()).toBe(200);
    expect(manifestResponse.headers()['content-type']).toMatch(/application\/(manifest\+json|json)/);
    const manifest = await manifestResponse.json() as {
      id: string; name: string; short_name: string; start_url: string; scope: string; display: string;
      theme_color: string; background_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };
    expect(manifest).toMatchObject({
      id: '/', name: 'StockAlarm', short_name: 'StockAlarm', start_url: '/', scope: '/', display: 'standalone',
      theme_color: '#11151e', background_color: '#11151e',
    });
    expect(manifest.icons).toHaveLength(4);
    expect(manifest.icons.filter((icon) => icon.purpose === 'any').map((icon) => icon.sizes).sort()).toEqual(['192x192', '512x512']);
    expect(manifest.icons.filter((icon) => icon.purpose === 'maskable').map((icon) => icon.sizes).sort()).toEqual(['192x192', '512x512']);
    expect(manifest.icons.every((icon) => icon.type === 'image/png' && icon.src.startsWith('/icons/'))).toBe(true);

    const publicImages = [
      '/favicon.ico', '/icons/favicon-16.png', '/icons/favicon-32.png', '/icons/favicon-48.png',
      '/apple-touch-icon.png', ...manifest.icons.map((icon) => icon.src),
    ];
    const imageResponses = await page.evaluate(async (urls) => {
      const results: Array<{ url: string; status: number; contentType: string; byteLength: number; width: number | null; height: number | null }> = [];
      for (const url of urls) {
        const response = await fetch(url);
        const blob = await response.blob();
        let width: number | null = null;
        let height: number | null = null;
        if (blob.type.includes('image/png')) {
          const bitmap = await createImageBitmap(blob);
          width = bitmap.width;
          height = bitmap.height;
          bitmap.close();
        }
        results.push({ url, status: response.status, contentType: response.headers.get('content-type') ?? '', byteLength: blob.size, width, height });
      }
      return results;
    }, publicImages);
    expect(imageResponses).toHaveLength(9);
    for (const response of imageResponses) {
      expect(response.status, response.url).toBe(200);
      expect(response.contentType, response.url).toMatch(/^image\//);
      expect(response.byteLength, response.url).toBeGreaterThan(0);
    }
    const expectedSizes: Record<string, number> = {
      '/icons/favicon-16.png': 16,
      '/icons/favicon-32.png': 32,
      '/icons/favicon-48.png': 48,
      '/apple-touch-icon.png': 180,
      '/icons/icon-192.png': 192,
      '/icons/icon-512.png': 512,
      '/icons/icon-maskable-192.png': 192,
      '/icons/icon-maskable-512.png': 512,
    };
    for (const [url, size] of Object.entries(expectedSizes)) {
      const response = imageResponses.find((image) => image.url === url)!;
      expect(response).toMatchObject({ width: size, height: size });
    }
  });

  test('uses the supported POST flow when Google is configured', async ({ page }) => {
    assertIsolatedDatabase();
    await page.route('**/api/v1/auth/methods', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        magicLink: { available: true, transport: 'console', transportConfigured: false },
        google: { available: true },
        apple: { available: false },
      }),
    }));
    await page.route('**/api/v1/auth/sign-in/social', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ url: null }),
    }));

    const callbackURL = '/price-events/google-callback?source=email#details';
    await page.goto(callbackURL);
    const googleButton = page.getByTestId('google-signin');
    await expect(googleButton).toBeVisible();
    expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe(callbackURL);
    const [request] = await Promise.all([
      page.waitForRequest('**/api/v1/auth/sign-in/social'),
      googleButton.click(),
    ]);
    expect(request.method()).toBe('POST');
    expect(request.postDataJSON()).toMatchObject({ provider: 'google', callbackURL, disableRedirect: true });
    await expect(page.getByText('Google sign-in is not available')).toBeVisible();
  });

  test('preserves a protected item deep link while showing sign-in', async ({ page }) => {
    assertIsolatedDatabase();
    const callbackURL = '/items/item-callback?tab=thesis#current';
    await page.goto(callbackURL);
    await expect(page.getByTestId('email')).toBeVisible();
    const current = new URL(page.url());
    expect(current.pathname + current.search + current.hash).toBe(callbackURL);
  });

  test('edits and cancels a scheduled review from the item page', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('review-plan-crud'), baseURL!);

    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('Keep this original decision record.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    await page.getByTestId('review-date').fill('2040-01-01T12:00');
    await page.getByTestId('create-review').click();
    const plan = page.getByTestId('review-plans').locator('li').filter({ hasText: 'Version 1' });
    await expect(plan).toContainText('2040-01-01T12:00');

    await plan.getByRole('button', { name: 'Edit' }).click();
    await plan.locator('input[type="datetime-local"]').fill('2040-01-02T12:00');
    await plan.getByRole('button', { name: 'Save changes' }).click();
    await expect(plan).toContainText('2040-01-02T12:00');

    await plan.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(plan).toHaveCount(0);
  });

  test('keeps the draft mounted when an intent refresh fails', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('draft-retention'), baseURL!);
    let calls = 0;
    await page.route('**/api/v1/investment-items/draft-from-instrument', async (route) => {
      calls += 1;
      if (calls === 1) await route.continue();
      else await route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"temporary test failure"}' });
    });

    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await expect(page.getByTestId('asset-card')).toBeVisible();
    await page.getByTestId('thesis').fill('Keep this multiline draft.\nThis line must survive refresh.');
    await page.getByTestId('intent-open').click();

    await expect(page.getByText('temporary test failure')).toBeVisible();
    await expect(page.getByTestId('thesis')).toHaveValue('Keep this multiline draft.\nThis line must survive refresh.');
  });

  test('never offers the previous instrument while another draft loads or fails', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('draft-listing-change'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await expect(page.getByTestId('asset-card')).toContainText('MSFT');
    await page.getByTestId('thesis').fill('This belongs to Microsoft only.');

    let releaseDraft: () => void = () => {};
    const draftGate = new Promise<void>((resolve) => { releaseDraft = resolve; });
    let failNextDraft = true;
    await page.route('**/api/v1/investment-items/draft-from-instrument', async (route) => {
      if (failNextDraft) {
        failNextDraft = false;
        await draftGate;
        await route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"new listing is temporarily unavailable"}' });
      } else {
        await route.continue();
      }
    });

    await page.getByRole('button', { name: '← Back', exact: true }).click();
    await page.getByTestId('ticker-search').fill('AAPL');
    await page.getByTestId('search-results').getByRole('button').first().click();
    try {
      await expect(page.getByText('Loading instrument…')).toBeVisible();
      await expect(page.getByTestId('asset-card')).toHaveCount(0);
      await expect(page.getByTestId('save')).toHaveCount(0);
    } finally {
      releaseDraft();
    }
    await expect(page.getByText('new listing is temporarily unavailable')).toBeVisible();
    await expect(page.getByTestId('save')).toHaveCount(0);

    await page.getByRole('link', { name: 'Choose a different instrument' }).click();
    await page.getByTestId('ticker-search').fill('AAPL');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await expect(page.getByTestId('asset-card')).toContainText('AAPL');
    await expect(page.getByTestId('thesis')).toHaveValue('');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('AAPL');
  });

  test('uses the new current strategy for creation and retains old bindings when editing', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('review-current-version'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('Original strategy.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    await page.getByTestId('review-date').fill('2040-03-01T12:00');
    await page.getByTestId('create-review').click();
    const plans = page.getByTestId('review-plans').locator('li');
    await expect(plans).toHaveCount(1);

    await page.getByTestId('review-date').fill('2040-03-01T13:00');
    await page.getByTestId('create-review').click();
    await expect(plans).toHaveCount(2);
    const originalPlan = plans.filter({ hasText: '2040-03-01T12:00' });
    await originalPlan.getByRole('button', { name: 'Edit', exact: true }).click();
    let reminderEditor = plans.filter({ has: page.getByRole('button', { name: 'Save changes', exact: true }) });
    await expect(reminderEditor.getByTestId('edit-review-version-info')).toContainText('version 1');
    await expect(reminderEditor.locator('select')).toHaveCount(0);
    await reminderEditor.locator('input[type="datetime-local"]').fill('2040-03-03T12:00');
    await reminderEditor.getByRole('button', { name: 'Save changes' }).click();
    await expect(plans.filter({ hasText: '2040-03-03T12:00' })).toContainText('version 1');

    await page.getByTestId('thesis-editor').fill('Revised strategy.');
    await page.getByTestId('save-thesis').click();
    await expect(page.getByText('version 2 of 2')).toBeVisible();
    await expect(page.getByTestId('review-version')).toContainText('current strategy version 2');
    await page.getByTestId('review-date').fill('2040-03-02T12:00');
    await page.getByTestId('create-review').click();
    await expect(plans).toHaveCount(3);
    await expect(plans.filter({ hasText: '2040-03-02T12:00' })).toContainText('version 2');

    const updatedOriginalPlan = plans.filter({ hasText: '2040-03-03T12:00' });
    await updatedOriginalPlan.getByRole('button', { name: 'Edit', exact: true }).click();
    reminderEditor = plans.filter({ has: page.getByRole('button', { name: 'Save changes', exact: true }) });
    const versionSelect = reminderEditor.getByTestId('edit-review-version');
    await expect(versionSelect.locator('option:checked')).toHaveText('Version 1');
    await versionSelect.focus();
    await versionSelect.press('ArrowUp');
    await expect(versionSelect.locator('option:checked')).toHaveText('Version 2');
    await versionSelect.press('ArrowDown');
    await expect(versionSelect.locator('option:checked')).toHaveText('Version 1');
    await versionSelect.press('ArrowUp');
    await expect(versionSelect.locator('option:checked')).toHaveText('Version 2');
    await reminderEditor.getByRole('button', { name: 'Save changes' }).click();
    await expect(plans.filter({ hasText: '2040-03-03T12:00' })).toContainText('version 2');
    await expect(plans.filter({ hasText: '2040-03-01T13:00' })).toContainText('version 1');
  });

  test('keeps Watch strategy versions readable and current without a position or a page reload', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('strategy-version-ux'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('intent-watching').click();
    const versionOne = 'Watching without a position.\nKeep this second line exactly.';
    await page.getByTestId('thesis').fill(versionOne);
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;

    await expect(page.getByTestId('position')).toContainText('Watching — no position recorded.');
    await expect(page.getByTestId('thesis-editor')).toHaveValue(versionOne);
    await expect(page.getByTestId('current-thesis-version')).toContainText('version 1 of 1');
    await expect(page.getByTestId('review-version')).toContainText('current strategy version 1');
    await expect(page.getByTestId('review-version').locator('select')).toHaveCount(0);
    await page.getByTestId('show-history').click();
    await expect(page.getByText('Only version 1 is saved so far.')).toBeVisible();
    await expect(page.getByTestId('thesis-history')).toContainText(versionOne);

    await page.getByTestId('review-date').fill('2041-05-01T12:00');
    await page.getByTestId('create-review').click();
    const plans = page.getByTestId('review-plans').locator('li');
    await expect(plans).toHaveCount(1);
    await expect(plans.first()).toContainText('version 1');

    const versionTwo = 'New catalyst still intact.\nA missed milestone would disprove it.';
    await page.getByTestId('thesis-editor').fill(versionTwo);
    await expect(page.getByTestId('thesis-unsaved')).toBeVisible();
    await expect(page.getByTestId('review-date')).toHaveCount(0);
    await page.getByTestId('review-plans').getByRole('button', { name: 'Edit strategy' }).click();
    await expect(page.getByTestId('thesis-editor')).toBeFocused();

    await page.setViewportSize({ width: 360, height: 760 });
    await expect(page.getByTestId('thesis-editor')).toBeVisible();
    expect(await page.locator('body').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.route(`**/api/v1/investment-items/${itemId}/thesis`, async (route) => {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Storage unavailable.' }) });
    });
    await page.getByTestId('save-thesis').click();
    await expect(page.getByTestId('thesis-save-error')).toBeVisible();
    await expect(page.getByTestId('thesis-editor')).toHaveValue(versionTwo);
    await page.unroute(`**/api/v1/investment-items/${itemId}/thesis`);
    await page.getByTestId('save-thesis').click();
    await expect(page.getByTestId('current-thesis-version')).toContainText('version 2 of 2');
    await expect(page.getByTestId('review-version')).toContainText('current strategy version 2');
    await expect(page.getByTestId('review-date')).toBeVisible();
    await page.getByTestId('show-history').click();
    await expect(page.getByTestId('thesis-history').getByText(versionOne)).toBeVisible();
    await expect(page.getByTestId('thesis-editor')).toHaveValue(versionTwo);

    await page.getByTestId('review-date').fill('2041-05-02T12:00');
    await page.getByTestId('create-review').click();
    await expect(plans).toHaveCount(2);
    await expect(plans.filter({ hasText: '2041-05-01T12:00' })).toContainText('version 1');
    await expect(plans.filter({ hasText: '2041-05-02T12:00' })).toContainText('version 2');
    await page.reload();
    await expect(page.getByTestId('current-thesis-version')).toContainText('version 2 of 2');
    await expect(page.getByTestId('thesis-editor')).toHaveValue(versionTwo);
    await page.getByTestId('show-history').click();
    await expect(page.getByTestId('thesis-history').getByText(versionOne)).toBeVisible();
    await expect(page.getByTestId('thesis-history').getByText(versionTwo)).toBeVisible();
  });

  test('shows a neutral disabled-price state while strategy saves and reminders remain available', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('price-disabled-ux'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('Version one remains useful.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    const priceRules = page.getByTestId('price-rules');
    const routePattern = `**/api/v1/investment-items/${itemId}/price-rules`;
    type PriceFailure = 'feature' | 'network' | { status: number; detail: string };
    let failure: PriceFailure = 'feature';
    await page.route(routePattern, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      if (failure === 'network') {
        await route.abort('failed');
        return;
      }
      if (failure === 'feature') {
        await route.fulfill({
          status: 503,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            type: 'about:blank',
            title: 'Price Monitoring Unavailable',
            status: 503,
            detail: 'Configure PRICE_EVENTS_OWNER_USER_ID before enabling daily price features.',
            code: 'price_feature_unavailable',
          }),
        });
        return;
      }
      await route.fulfill({
        status: failure.status,
        contentType: 'application/problem+json',
        body: JSON.stringify({ type: 'about:blank', title: 'Request Failed', status: failure.status, detail: failure.detail }),
      });
    });

    await page.reload();
    await expect(priceRules.getByTestId('price-feature-unavailable')).toHaveText('Daily price alerts are not active yet.');
    await expect(priceRules).not.toContainText('PRICE_EVENTS_OWNER_USER_ID');
    await expect(priceRules.getByRole('alert')).toHaveCount(0);
    await expect(priceRules.getByRole('button')).toHaveCount(0);
    await expect(priceRules.getByLabel('Threshold in USD')).toHaveCount(0);

    const versionTwo = 'Version two stays editable beside the inactive price panel.';
    await page.getByTestId('thesis-editor').fill(versionTwo);
    await page.getByTestId('save-thesis').click();
    await expect(page.getByTestId('current-thesis-version')).toContainText('version 2 of 2');
    await page.getByTestId('review-date').fill('2041-06-02T12:00');
    await page.getByTestId('create-review').click();
    const plan = page.getByTestId('review-plans').locator('li').filter({ hasText: '2041-06-02T12:00' });
    await expect(plan).toContainText('version 2');

    const nonGateFailures: Array<{ status: number; detail: string }> = [
      { status: 401, detail: 'Sign in to view price conditions.' },
      { status: 403, detail: 'Price access is forbidden.' },
      { status: 500, detail: 'Price service failed.' },
      { status: 503, detail: 'Price service is temporarily unavailable.' },
    ];
    for (const scenario of nonGateFailures) {
      failure = scenario;
      await page.reload();
      await expect(priceRules.getByRole('alert')).toHaveText(scenario.detail);
      await expect(priceRules.getByTestId('price-feature-unavailable')).toHaveCount(0);
    }

    failure = 'network';
    await page.reload();
    await expect(priceRules.getByRole('alert')).toBeVisible();
    await expect(priceRules.getByTestId('price-feature-unavailable')).toHaveCount(0);
  });

  test('shows the active Alpaca source and bounded retry state while Alpha is unavailable', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('price-fallback-source-ux'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('The original strategy remains attached during provider recovery.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    const nextCheckAt = Date.now() + 60 * 60_000;
    const diagnostic = 'Daily price source failure: provider=alpaca; category=provider_transport_failure; function=corporate_actions; http_status=unknown.';
    const rule = {
      id: 'price-rule-alpaca-wait',
      itemId,
      symbol: 'MSFT',
      displayName: 'Microsoft Corporation',
      exchange: 'NASDAQ',
      mic: 'XNAS',
      currency: 'USD',
      direction: 'upper' as const,
      threshold: '450',
      versionId: 'strategy-version-1',
      versionNo: 1,
      channels: ['in_app', 'email'],
      state: 'active' as const,
      simulation: false,
      revision: 1,
      activatedAt: nextCheckAt - 24 * 60 * 60_000,
      firstSessionDate: '2026-10-01',
      lastCheckedSessionDate: null,
      processedThroughSessionDate: null,
      gapFrom: null,
      blockedReason: 'The Alpaca response could not be validated; the scheduler will retry automatically.',
      provider: 'alpha-vantage',
      activeProvider: 'alpaca',
      providerWorkStatus: 'active' as const,
      providerNextCheckAt: nextCheckAt,
      providerErrorCode: 'provider_transport_failure',
      providerErrorSummary: diagnostic,
    };
    await page.route(`**/api/v1/investment-items/${itemId}/price-rules`, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          unsupportedReason: null,
          rules: [rule],
          events: [],
          gaps: [],
          listing: { symbol: 'MSFT', displayName: 'Microsoft Corporation', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD' },
          provider: 'alpha-vantage',
          fallbackProvider: 'alpaca',
          fallbackBlockedReason: null,
          simulation: false,
          blockedReason: null,
          calendar: {
            timeZone: 'America/New_York',
            regularSession: '09:30–16:00 America/New_York; early closes vary.',
            firstEligibleSession: '2026-10-01',
            source: 'test fixture',
            supportedFrom: '2025-01-01',
            supportedThrough: '2027-12-31',
          },
        }),
      });
    });

    const priceRules = page.getByTestId('price-rules');
    await page.reload();
    await expect(priceRules.getByTestId('price-provider-selection')).toContainText('Primary source: Alpha Vantage. Fallback source: Alpaca · SIP.');
    await expect(priceRules.getByTestId('active-price-provider')).toHaveText('Saved primary provider: Alpha Vantage');
    await expect(priceRules.getByTestId('price-provider-status')).toHaveText(diagnostic);
    await expect(priceRules.locator('li')).toContainText('Next scheduled check:');
    await expect(priceRules.locator('li')).toContainText('eligible from 2026-10-01');
    await expect(priceRules).toContainText('It does not report an exact crossing time or place a trade.');
  });

  test('requires an explicit retry acknowledgement and refreshes after a revision conflict', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('price-retry-ux'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('The saved strategy remains attached to this condition.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    const priceRules = page.getByTestId('price-rules');
    const eligibleDate = '2025-10-01';
    const blockedReason = 'Alpha Vantage did not return the requested market data.';
    const providerErrorSummary =
      'Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=200.';
    const firstRule = {
      id: 'price-rule-legacy',
      itemId,
      symbol: 'MSFT',
      displayName: 'Microsoft Corporation',
      exchange: 'NASDAQ',
      mic: 'XNAS',
      currency: 'USD',
      direction: 'upper' as const,
      threshold: '450',
      versionId: 'strategy-version-1',
      versionNo: 1,
      channels: ['in_app', 'email'],
      state: 'blocked' as const,
      simulation: false,
      revision: 1,
      activatedAt: 1759276800000,
      firstSessionDate: eligibleDate,
      lastCheckedSessionDate: null,
      processedThroughSessionDate: null,
      gapFrom: null,
      blockedReason,
      provider: 'alpha-vantage',
      providerErrorCode: 'provider_response_rejected',
      providerErrorSummary,
    };
    type MockRule = Omit<typeof firstRule, 'state' | 'revision' | 'blockedReason'> & {
      state: 'blocked' | 'active';
      revision: number;
      blockedReason: string | null;
    };
    let currentRule: MockRule = firstRule;
    const responseBody = () => ({
      supported: true,
      unsupportedReason: null,
      rules: [currentRule],
      events: [],
      gaps: [],
      listing: { symbol: 'MSFT', displayName: 'Microsoft Corporation', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD' },
      provider: 'alpha-vantage',
      simulation: false,
      blockedReason: null,
      calendar: {
        timeZone: 'America/New_York',
        regularSession: '09:30–16:00 America/New_York; early closes vary.',
        firstEligibleSession: eligibleDate,
        source: 'test fixture',
        supportedFrom: '2025-01-01',
        supportedThrough: '2027-12-31',
      },
    });
    await page.route(`**/api/v1/investment-items/${itemId}/price-rules`, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(responseBody()) });
    });

    const attempts: Array<{ key: string; body: Record<string, unknown> }> = [];
    let releaseFinalResponse = () => {};
    const finalResponseGate = new Promise<void>((resolve) => { releaseFinalResponse = resolve; });
    let markFinalRequestStarted = () => {};
    const finalRequestStarted = new Promise<void>((resolve) => { markFinalRequestStarted = resolve; });
    await page.route(`**/api/v1/price-rules/${firstRule.id}/recover`, async (route) => {
      const request = route.request();
      attempts.push({ key: request.headers()['idempotency-key'] ?? '', body: request.postDataJSON() });
      if (attempts.length === 1) {
        await route.abort('failed');
        return;
      }
      if (attempts.length === 2) {
        currentRule = { ...currentRule, revision: 2 };
        await route.fulfill({
          status: 409,
          contentType: 'application/problem+json',
          body: JSON.stringify({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'The rule revision is stale.' }),
        });
        return;
      }
      if (attempts.length === 3) {
        markFinalRequestStarted();
        await finalResponseGate;
        currentRule = { ...currentRule, state: 'active', revision: 3, blockedReason: null };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ recovered: true, ruleId: firstRule.id, revision: 2, affectedRuleCount: 2, nextCheckAt: 1760000000000 }),
        });
        return;
      }
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Unexpected extra retry.' }) });
    });

    currentRule = {
      ...firstRule,
      providerErrorSummary: providerErrorSummary.replace('http_status=200', 'http_status=403'),
    };
    await page.reload();
    await expect(priceRules.getByTestId('retry-price-check')).toHaveCount(0);
    currentRule = firstRule;
    await page.reload();
    await expect(priceRules.locator('li')).toContainText(`eligible from ${eligibleDate}`);
    await expect(priceRules.getByTestId('retry-price-check')).toBeVisible();
    await priceRules.getByTestId('retry-price-check').click();
    const confirmation = priceRules.getByTestId('price-retry-confirmation');
    await expect(confirmation).toContainText('Provider readiness is unknown. Confirming requests one technical retry');
    await expect(confirmation).toContainText('original eligible date and strategy version 1 stay unchanged');
    await expect(confirmation).toContainText('its selected notifications may be created');
    await expect(confirmation).toContainText('Other blocked Alpha conditions for this listing');
    await expect(confirmation.getByTestId('confirm-price-retry')).toBeEnabled();

    await confirmation.getByTestId('confirm-price-retry').click();
    await expect(priceRules.getByRole('alert')).toBeVisible();
    expect(attempts).toHaveLength(1);
    const firstAttempt = attempts[0]!;
    expect(firstAttempt.key).not.toBe('');
    expect(firstAttempt.body).toEqual({ revision: 1, acknowledgeUnknownReadiness: true });
    await confirmation.getByTestId('confirm-price-retry').click();
    await expect(priceRules.getByTestId('retry-price-check')).toBeVisible();
    await expect(priceRules.getByRole('status')).toContainText('current state was refreshed');
    expect(attempts).toHaveLength(2);
    const conflictAttempt = attempts[1]!;
    expect(conflictAttempt.key).toBe(firstAttempt.key);
    expect(conflictAttempt.body).toEqual({ revision: 1, acknowledgeUnknownReadiness: true });

    await priceRules.getByTestId('retry-price-check').click();
    const refreshedConfirmation = priceRules.getByTestId('price-retry-confirmation');
    const pendingRequest = refreshedConfirmation.getByTestId('confirm-price-retry').click();
    await finalRequestStarted;
    await expect(refreshedConfirmation.getByTestId('confirm-price-retry')).toHaveText('Requesting retry…');
    await expect(refreshedConfirmation.getByTestId('confirm-price-retry')).toBeDisabled();
    await expect(refreshedConfirmation.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(attempts).toHaveLength(3);
    const acceptedAttempt = attempts[2]!;
    expect(acceptedAttempt.key).not.toBe(firstAttempt.key);
    expect(acceptedAttempt.body).toEqual({ revision: 2, acknowledgeUnknownReadiness: true });
    releaseFinalResponse();
    await pendingRequest;

    await expect(priceRules).toContainText('One technical retry was queued for this condition and 1 other blocked condition sharing the same listing.');
    await expect(priceRules.locator('li')).toContainText('active');
    expect(attempts).toHaveLength(3);
  });

  test('opens one monitoring warning and recovers the persisted legacy Alpha diagnostic on the next alarm', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('price-legacy-recovery'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('The original thesis remains attached to this price condition.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const versionTwo = 'The original V2 strategy remains unchanged during recovery.';
    await page.getByTestId('thesis-editor').fill(versionTwo);
    await page.getByTestId('save-thesis').click();
    await expect(page.getByTestId('current-thesis-version')).toContainText('version 2 of 2');

    const priceRules = page.getByTestId('price-rules');
    await priceRules.getByLabel('Threshold in USD').fill('101');
    await priceRules.getByLabel('Choose channels').check();
    await priceRules.getByLabel('In app').check();
    await priceRules.getByLabel('Email').check();
    await priceRules.getByRole('button', { name: 'Save condition' }).click();
    await expect(priceRules.getByText('Price condition saved.')).toBeVisible();
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    const createdResponse = await page.request.get(`/api/v1/investment-items/${itemId}/price-rules`);
    expect(createdResponse.status()).toBe(200);
    const created = await createdResponse.json() as { rules: Array<{ id: string; revision: number; versionNo: number }> };
    expect(created.rules).toHaveLength(1);
    expect(created.rules[0]).toMatchObject({ revision: 1, versionNo: 2 });

    const meResponse = await page.request.get('/api/v1/me');
    expect(meResponse.status()).toBe(200);
    const me = await meResponse.json() as { user: { id: string } };
    await dispatcherTestAction(baseURL!, 'configure-alpha-alpaca-fallback', {
      ownerId: me.user.id, alphaFixture: 'response-rejected', alpacaFixture: 'hit',
    });
    await dispatcherTestAction(baseURL!, 'seed-legacy-alpha-response-rejection', {
      ownerId: me.user.id, ruleId: created.rules[0]!.id,
    });

    await dispatcherTestAction(baseURL!, 'run-alarm');
    await dispatcherTestAction(baseURL!, 'run-alarm');
    await page.goto('/notifications');
    await expect(page.getByText('Price monitoring is blocked', { exact: true })).toHaveCount(1);
    const warning = page.getByRole('link', { name: 'View price monitoring' });
    await expect(warning).toHaveAttribute('href', `/items/${itemId}`);
    await warning.click();
    await expect(page).toHaveURL(`/items/${itemId}`);
    const legacyDiagnostic =
      'Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=200.';
    await expect(priceRules.getByTestId('active-price-provider')).toHaveText('Saved primary provider: Alpha Vantage');
    await expect(priceRules.getByTestId('price-provider-status')).toHaveText(legacyDiagnostic);
    await expect(priceRules.locator('li')).toContainText('eligible from 2026-10-01');
    await priceRules.getByTestId('retry-price-check').click();
    const confirmation = priceRules.getByTestId('price-retry-confirmation');
    await expect(confirmation).toContainText('original eligible date and strategy version 2 stay unchanged');
    await confirmation.getByTestId('confirm-price-retry').click();
    await expect(priceRules.getByRole('status')).toContainText('One technical retry was queued for this condition.');

    const beforeAlarm = await dispatcherTestAction<{
      priceRules: Array<{ state: string; revision: number; blocked_reason: string | null }>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
      priceEvents: unknown[];
    }>(baseURL!, 'inspect');
    expect(beforeAlarm.priceRules).toContainEqual(expect.objectContaining({
      state: 'active', revision: 1, blocked_reason: null,
    }));
    expect(beforeAlarm.priceEvents).toHaveLength(0);
    expect(beforeAlarm.syntheticAlphaHttpRequests).toBe(0);
    expect(beforeAlarm.syntheticAlpacaHttpRequests).toBe(0);

    await dispatcherTestAction(baseURL!, 'run-alarm');
    const recovered = await dispatcherTestAction<{
      priceEvents: Array<Record<string, unknown>>;
      priceRules: Array<{ id: string; state: string; revision: number }>;
      deliveries: Array<{ state: string }>;
      emailPreviews: Array<{ text: string }>;
      inboxCount: number;
      notificationCount: number;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaProviderRequests: number;
      syntheticAlpacaHttpRequests: number;
    }>(baseURL!, 'inspect');
    expect(recovered.priceEvents).toHaveLength(1);
    expect(recovered.priceEvents[0]).toMatchObject({
      rule_id: created.rules[0]!.id,
      rule_revision: 1,
      session_date: '2026-10-01',
      version_no: 2,
      strategy_snapshot: versionTwo,
      data_provider: 'alpaca',
      provider_feed: 'sip',
      price_basis: 'raw',
      simulation: 0,
    });
    expect(recovered.priceRules).toContainEqual(expect.objectContaining({ id: created.rules[0]!.id, state: 'triggered', revision: 1 }));
    expect(recovered.inboxCount).toBe(2);
    expect(recovered.notificationCount).toBe(2);
    expect(recovered.deliveries).toHaveLength(2);
    expect(recovered.emailPreviews).toHaveLength(2);
    const warnings = recovered.emailPreviews.filter(({ text }) => text.includes(`/items/${itemId}`));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.text).not.toContain(versionTwo);
    expect(recovered.emailPreviews.filter(({ text }) => text.includes(`Original strategy:\n${versionTwo}`))).toHaveLength(1);
    expect(recovered.syntheticAlphaHttpRequests).toBeGreaterThan(0);
    expect(recovered.syntheticAlpacaProviderRequests).toBeGreaterThan(0);
  });

  test('pins a price condition to its original strategy and opens the simulated daily event evidence', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await dispatcherTestAction(baseURL!, 'configure-price-provider', {});
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('price-event-snapshot'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    const versionOne = 'Revenue growth remains durable.\nA falling renewal rate would disprove it.';
    await page.getByTestId('thesis').fill(versionOne);
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    await expect(page.getByTestId('position')).toContainText('Watching — no position recorded.');

    const priceRules = page.getByTestId('price-rules');
    await expect(priceRules).toContainText('Simulation data');
    await expect(priceRules).toContainText(/First eligible session if saved now: \d{4}-\d{2}-\d{2}\./);
    await page.getByLabel('Threshold in USD').fill('-1');
    await priceRules.getByRole('button', { name: 'Save condition' }).click();
    await expect(priceRules.getByRole('alert')).toBeVisible();
    await expect(page.getByLabel('Threshold in USD')).toHaveValue('-1');
    await page.getByLabel('Threshold in USD').fill('100');
    await priceRules.getByLabel('Choose channels').check();
    await priceRules.getByLabel('Email').check();
    await priceRules.getByRole('button', { name: 'Save condition' }).click();
    await expect(priceRules.getByText('Price condition saved.')).toBeVisible();
    await expect(priceRules).toContainText('version 1');
    await expect(priceRules).toContainText('active · simulation');

    await page.getByLabel('Threshold in USD').fill('200');
    await priceRules.getByRole('button', { name: 'Save condition' }).click();
    await expect(priceRules.locator('li')).toHaveCount(2);

    const versionTwo = 'New channel mix stays profitable.\nA margin break would invalidate it.';
    await page.getByTestId('thesis-editor').fill(versionTwo);
    await page.getByTestId('save-thesis').click();
    await expect(page.getByTestId('current-thesis-version')).toContainText('version 2 of 2');

    await dispatcherTestAction(baseURL!, 'run-price-work', {
      listingKey: JSON.stringify(['fake', 'XNAS', 'USD', 'MSFT']),
      now: Date.now() + 7 * 24 * 60 * 60_000,
    });
    await dispatcherTestAction(baseURL!, 'run-alarm');
    const inspected = await dispatcherTestAction<{
      priceEvents: Array<{ id: string; item_id: string; version_no: number }>;
      emailPreviews: Array<{ eventId: string; subject: string; text: string }>;
    }>(baseURL!, 'inspect');
    const event = inspected.priceEvents.find((row) => row.item_id === itemId && row.version_no === 1);
    if (!event) throw new Error('The first strategy version did not produce its expected simulated price event.');
    const email = inspected.emailPreviews.find((preview) => preview.text.includes(`/price-events/${event.id}`));
    if (!email) throw new Error('The console email preview did not contain the simulated price-event deep link.');
    expect(email.text).toContain('Strategy version: V1.');
    expect(email.text).toContain(`Original strategy:\n${versionOne}`);
    const deepLink = email.text.match(/https?:\/\/[^\s]+/)?.[0];
    if (!deepLink) throw new Error('The captured email has no absolute price-event link.');
    const deepLinkPath = new URL(deepLink).pathname;
    expect(deepLinkPath).toBe(`/price-events/${event.id}`);
    await page.goto(deepLinkPath);
    await expect(page).toHaveURL(/\/price-events\/[0-9a-f-]+$/);
    await expect(page.getByTestId('price-event-snapshot')).toHaveText(versionOne);
    await expect(page.getByText('Simulation fixture. This is not live market data.')).toBeVisible();
    await expect(page.getByText('This condition was observed during the session; it does not identify an exact crossing time, execution price, or order.')).toBeVisible();
    await page.goto(`/items/${itemId}`);
    await expect(page.getByTestId('thesis-editor')).toHaveValue(versionTwo);
    await expect(priceRules).toContainText('triggered · simulation');
    const triggeredRule = priceRules.locator('li').filter({ hasText: 'High at or above 100 USD' });
    await triggeredRule.getByRole('button', { name: 'Rearm' }).click();
    await expect(priceRules.getByTestId('rebind-price-strategy')).toBeVisible();
    await priceRules.getByTestId('rebind-price-strategy').check();
    await priceRules.getByRole('button', { name: 'Rearm condition' }).click();
    await expect(priceRules).toContainText('A new one-shot revision was armed.');
    await expect(triggeredRule).toContainText('Version 2');
    await expect(priceRules.locator('li').filter({ hasText: 'High at or above 200 USD' })).toContainText('Version 1');
    await expect(priceRules.getByRole('link').filter({ hasText: 'version 1' })).toBeVisible();
  });

  test('reuses the create key after a lost response and ignores simultaneous submissions', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('review-create-retry'), baseURL!);
    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('One reminder per saved intent.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    await page.getByTestId('review-date').fill('2040-04-01T12:00');
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;
    const keys: string[] = [];
    await page.route(`**/api/v1/investment-items/${itemId}/review-plans`, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      if (keys.length === 1) await route.abort('failed');
      else await route.fulfill({ response });
    });

    // Both submits occur before React can repaint the disabled button.
    await page.getByTestId('create-review').evaluate((button) => {
      const form = button.closest('form');
      form?.requestSubmit();
      form?.requestSubmit();
    });
    await expect(page.getByTestId('review-plans').getByRole('alert')).toBeVisible();
    expect(keys).toHaveLength(1);
    await page.getByTestId('create-review').click();
    const plans = page.getByTestId('review-plans').locator('li');
    await expect(plans).toHaveCount(1);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe('');
    expect(keys[1]).toBe(keys[0]);

    // An unchanged click remains the same intent even after success.
    await page.getByTestId('create-review').click();
    await expect.poll(() => keys.length).toBe(3);
    await expect(page.getByTestId('create-review')).toBeEnabled();
    await expect(plans).toHaveCount(1);
    expect(keys).toHaveLength(3);
    expect(keys[2]).toBe(keys[0]);

    // Changing the requested date is a new intentional reminder.
    await page.getByTestId('review-date').fill('2040-04-02T12:00');
    await page.getByTestId('create-review').click();
    await expect(plans).toHaveCount(2);
    expect(keys).toHaveLength(4);
    expect(keys[3]).not.toBe(keys[0]);
  });

  test('fires a due review and returns to its saved snapshot after magic-link sign-in', async ({ browser, page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    const email = uniqueEmail('review-deep-link');
    await signIn(page, email, baseURL!);

    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('Version 1 remains the decision record.\nKeep the newline.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;

    const subscriptionId = '22222222-2222-4222-8222-222222222222';
    const pushConfig = await page.evaluate(async () => {
      const response = await fetch('/api/v1/push/config');
      return { status: response.status, body: await response.json() as { sessionGeneration: number } };
    });
    expect(pushConfig.status).toBe(200);
    const pushRegistration = await page.evaluate(async ({ id, generation }) => {
      const response = await fetch('/api/v1/push/subscriptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscriptionId: id, platform: 'desktop_web', sessionGeneration: generation }),
      });
      return { status: response.status, body: await response.json() };
    }, { id: subscriptionId, generation: pushConfig.body.sessionGeneration });
    expect(pushRegistration).toEqual({ status: 200, body: { registered: true } });

    await page.getByTestId('review-date').fill('2000-01-01T12:00');
    await page.getByLabel('Push (OS notification)').check();
    await page.getByTestId('create-review').click();
    await expect(page.getByText(/2000-01-01T12:00/)).toBeVisible();

    await page.getByTestId('thesis-editor').fill('Version 2 changes the view.');
    await page.getByTestId('save-thesis').click();
    await expect(page.getByText('version 2 of 2')).toBeVisible();

    await dispatcherTestAction(baseURL!, 'run-alarm');
    const inspected = await dispatcherTestAction<{
      occurrences: Array<{ id: string; item_id: string }>;
      pushDeliveries: Array<{
        idempotency_key: string;
        state: string;
        attempt_count: number;
        provider_message_id: string | null;
        deep_link: string;
      }>;
    }>(baseURL!, 'inspect');
    const occurrenceId = inspected.occurrences.find((occurrence) => occurrence.item_id === itemId)?.id;
    if (!occurrenceId) throw new Error('The dispatcher did not materialize the due review.');
    const pushDelivery = inspected.pushDeliveries.find((delivery) => delivery.deep_link === `/reviews/${occurrenceId}`);
    expect(pushDelivery).toMatchObject({
      state: 'captured_local',
      attempt_count: 1,
      provider_message_id: expect.stringMatching(/^synthetic-/),
      deep_link: `/reviews/${occurrenceId}`,
    });

    const inbox = await page.evaluate(async () => {
      const response = await fetch('/api/v1/push/notifications');
      return { status: response.status, body: await response.json() };
    });
    expect(inbox.status).toBe(200);
    expect(inbox.body).toMatchObject({
      unreadCount: 1,
      items: [expect.objectContaining({ deepLink: `/reviews/${occurrenceId}`, pushState: 'captured_local' })],
    });

    const callbackURL = `${pushDelivery!.deep_link}?source=reminder#saved-version`;
    const signedOut = await browser.newContext();
    const freshPage = await signedOut.newPage();
    await freshPage.goto(callbackURL);
    await expect(freshPage.getByTestId('email')).toBeVisible();
    const current = new URL(freshPage.url());
    expect(current.pathname + current.search + current.hash).toBe(callbackURL);
    const magicLinkRequest = await freshPage.request.post(`${baseURL}/api/v1/auth/sign-in/magic-link`, {
      headers: { origin: baseURL! },
      data: { email, callbackURL },
    });
    expect(magicLinkRequest.status()).toBe(200);

    const verificationURL = await latestMagicLinkUrl(baseURL!);
    const verification = new URL(verificationURL);
    expect(verification.pathname).toBe('/api/v1/auth/magic-link/verify');
    expect(verification.searchParams.get('callbackURL')).toBe(callbackURL);
    try {
      await freshPage.goto(verificationURL, { waitUntil: 'domcontentloaded' });
    } catch {
      throw new Error('Magic-link verification navigation failed.');
    }
    const landed = new URL(freshPage.url());
    expect(landed.pathname + landed.search + landed.hash).toBe(callbackURL);
    expect(await freshPage.getByTestId('review-snapshot').evaluate((node) => node.textContent)).toBe(
      'Version 1 remains the decision record.\nKeep the newline.',
    );
    await expect(freshPage.getByTestId('review-note')).toHaveValue('');
    await freshPage.getByLabel('Schedule another review').check();
    await freshPage.getByTestId('next-review-date').fill('2040-02-01T12:00');
    const nextVersion = freshPage.getByTestId('next-review-version');
    await expect(nextVersion.locator('option:checked')).toHaveText('Version 2');
    await nextVersion.focus();
    await nextVersion.press('ArrowDown');
    await expect(nextVersion.locator('option:checked')).toHaveText('Version 1');
    await nextVersion.press('ArrowUp');
    await expect(nextVersion.locator('option:checked')).toHaveText('Version 2');
    await freshPage.getByTestId('complete-review').click();
    await expect(freshPage.getByText('Review completed')).toBeVisible();
    expect(await freshPage.getByTestId('review-snapshot').evaluate((node) => node.textContent)).toBe(
      'Version 1 remains the decision record.\nKeep the newline.',
    );
    await signedOut.close();
  });

  test('completes a review with notes and schedules one follow-up', async ({ page, baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
    await signIn(page, uniqueEmail('review-complete'), baseURL!);

    await page.goto('/add');
    await page.getByTestId('ticker-search').fill('MSFT');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('thesis').fill('The saved strategy remains unchanged.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    const itemId = new URL(page.url()).pathname.split('/').at(-1)!;

    await page.getByTestId('review-date').fill('2000-01-01T12:00');
    await page.getByTestId('create-review').click();
    await expect(page.getByText(/2000-01-01T12:00/)).toBeVisible();
    await dispatcherTestAction(baseURL!, 'run-alarm');
    const inspected = await dispatcherTestAction<{
      occurrences: Array<{ id: string; item_id: string }>;
    }>(baseURL!, 'inspect');
    const occurrenceId = inspected.occurrences.find((occurrence) => occurrence.item_id === itemId)?.id;
    if (!occurrenceId) throw new Error('The dispatcher did not materialize the due review.');

    await page.goto(`/reviews/${occurrenceId}`);
    await expect(page.getByTestId('review-snapshot')).toHaveText('The saved strategy remains unchanged.');
    await page.getByTestId('review-note').fill('The thesis still holds.\nCheck again next month.');
    await page.getByLabel('Schedule another review').check();
    await page.getByTestId('next-review-date').fill('2040-02-01T12:00');
    await expect(page.getByTestId('next-review-version-info')).toContainText('current saved strategy version 1');
    await expect(page.getByTestId('next-review-version')).toHaveCount(0);
    await page.getByTestId('complete-review').click();

    await expect(page.getByText('Review completed')).toBeVisible();
    await expect(page.getByText('The thesis still holds.\nCheck again next month.')).toBeVisible();
    await expect(page.getByText('A follow-up reminder is scheduled.')).toBeVisible();
    await expect(page.getByTestId('review-snapshot')).toHaveText('The saved strategy remains unchanged.');
  });
});
