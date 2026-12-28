import { expect, test, type Page } from '@playwright/test';
import { assertIsolatedDatabase, seedDirectory, signIn, uniqueEmail } from './helpers';

const DISPLAY_ZONE = 'Europe/Kyiv';

test.use({ timezoneId: 'America/Los_Angeles' });

async function useDisplayZoneForDrafts(page: Page, priceUnavailable = false): Promise<void> {
  await page.route('**/api/v1/investment-items/draft-from-instrument', async (route) => {
    const response = await route.fetch();
    const draft = await response.json() as {
      investmentItemDraft: { timezone: string };
      quote: { price: string | null };
      lotDraft: {
        entryPrice: string | null;
        entryPriceSource: 'latest_quote' | 'manual';
        quoteAsOf: string | null;
      } | null;
    };
    draft.investmentItemDraft.timezone = DISPLAY_ZONE;
    if (priceUnavailable) {
      draft.quote.price = null;
      if (draft.lotDraft) {
        draft.lotDraft.entryPrice = null;
        draft.lotDraft.entryPriceSource = 'manual';
        draft.lotDraft.quoteAsOf = null;
      }
    }
    await route.fulfill({ response, body: JSON.stringify(draft) });
  });
}

async function chooseMsft(page: Page, baseURL: string, intent: 'watching' | 'open', priceUnavailable = false): Promise<void> {
  await signIn(page, uniqueEmail('f006'), baseURL);
  await useDisplayZoneForDrafts(page, priceUnavailable);
  await page.goto('/add');
  await page.getByTestId('ticker-search').fill('MSFT');
  await page.getByTestId('search-results').getByRole('button').first().click();
  await expect(page.getByTestId('asset-card')).toBeVisible();
  if (intent === 'open') {
    await page.getByTestId('intent-open').click();
    await expect(page.getByTestId('purchase-section')).toBeVisible();
  }
}

async function currentItem(page: Page): Promise<{
  timezone: string;
  lots: Array<{
    boughtAt: number;
    quantity: string;
    entryPrice: string;
    fees: string;
    entryPriceSource: 'latest_quote' | 'manual';
  }>;
}> {
  return await page.evaluate(async () => {
    const itemId = window.location.pathname.split('/').pop();
    const response = await fetch(`/api/v1/investment-items/${itemId}`);
    return await response.json() as {
      timezone: string;
      lots: Array<{
        boughtAt: number;
        quantity: string;
        entryPrice: string;
        fees: string;
        entryPriceSource: 'latest_quote' | 'manual';
      }>;
    };
  });
}

test.describe('F006 mobile form regressions', () => {
  test.beforeAll(async ({ baseURL }) => {
    assertIsolatedDatabase();
    await seedDirectory(baseURL!);
  });

  test('saves comma decimals and a selected-zone historical purchase time across toggles and reload', async ({ page, baseURL }) => {
    await chooseMsft(page, baseURL!, 'open', true);
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('America/Los_Angeles');

    const quantity = page.getByTestId('quantity');
    await expect(quantity).toHaveAttribute('inputmode', 'decimal');
    await quantity.fill('');
    await quantity.focus();
    await page.keyboard.insertText('1,25');
    await expect(quantity).toHaveValue('1,25');
    await quantity.fill('125');
    await quantity.evaluate((element) => (element as HTMLInputElement).setSelectionRange(1, 1));
    await quantity.pressSequentially(',');
    await expect(quantity).toHaveValue('1,25');

    await page.getByTestId('entry-price').fill('123,45');
    await page.getByTestId('fees').fill('0,67');
    await page.getByTestId('bought-at').fill('2024-02-29T10:15');
    await page.getByTestId('retry-quote').click();
    await expect(page.getByTestId('entry-price')).toHaveValue('123,45');
    await expect(page.getByTestId('fees')).toHaveValue('0,67');
    await expect(page.getByTestId('bought-at')).toHaveValue('2024-02-29T10:15');

    await page.getByTestId('intent-watching').click();
    await expect(page.getByTestId('purchase-section')).toHaveCount(0);
    await page.getByTestId('intent-open').click();
    await expect(page.getByTestId('quantity')).toHaveValue('1,25');
    await expect(page.getByTestId('entry-price')).toHaveValue('123,45');
    await expect(page.getByTestId('fees')).toHaveValue('0,67');
    await expect(page.getByTestId('bought-at')).toHaveValue('2024-02-29T10:15');

    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
    await expect(page.getByTestId('position')).toContainText('1.25');
    await expect(page.getByTestId('position')).toContainText('123.45');
    await expect(page.getByTestId('position')).toContainText('0.67');

    const saved = await currentItem(page);
    expect(saved.timezone).toBe(DISPLAY_ZONE);
    expect(saved.lots[0]).toMatchObject({
      boughtAt: Date.parse('2024-02-29T08:15:00.000Z'),
      quantity: '1.25',
      entryPrice: '123.45',
      fees: '0.67',
      entryPriceSource: 'manual',
    });
    await expect(page.getByTestId('purchase-dates')).toContainText('2024-02-29 10:15 (Europe/Kyiv)');

    await page.reload();
    await expect(page.getByTestId('position')).toContainText('1.25');
    await expect(page.getByTestId('purchase-dates')).toContainText('2024-02-29 10:15 (Europe/Kyiv)');
  });

  test('keeps canonical dot-decimal API values and untouched quote provenance', async ({ page, baseURL }) => {
    await chooseMsft(page, baseURL!, 'open');
    await page.getByTestId('quantity').fill('1.25');
    await page.getByTestId('entry-price').fill('480,15');
    await page.getByTestId('fees').fill('0.67');
    await page.getByTestId('bought-at').fill('2024-02-29T10:15');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const saved = await currentItem(page);
    expect(saved.lots[0]).toMatchObject({
      quantity: '1.25',
      entryPrice: '480.15',
      fees: '0.67',
      entryPriceSource: 'latest_quote',
    });
  });

  test('shows the resolved local time when a purchase falls in a DST gap', async ({ page, baseURL }) => {
    await chooseMsft(page, baseURL!, 'open');
    await page.getByTestId('quantity').fill('1');
    await page.getByTestId('entry-price').fill('1');
    await page.getByTestId('bought-at').fill('2026-03-29T03:30');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const saved = await currentItem(page);
    expect(saved.lots[0]?.boughtAt).toBe(Date.parse('2026-03-29T01:30:00.000Z'));
    await expect(page.getByTestId('purchase-dates')).toContainText('2026-03-29 04:30 (Europe/Kyiv)');
  });

  test('rejects incomplete, mixed, and grouped decimals next to their fields without saving', async ({ page, baseURL }) => {
    await chooseMsft(page, baseURL!, 'open');
    await page.getByTestId('quantity').fill('1,');
    await page.getByTestId('entry-price').fill('123,45');
    await page.getByTestId('fees').fill('0,67');
    await page.getByTestId('bought-at').fill('2024-02-29T10:15');
    await page.getByTestId('save').click();
    await expect(page.locator('#quantity-error')).toContainText('Finish the digits');

    await page.getByTestId('quantity').fill('1,25');
    await page.getByTestId('entry-price').fill('123,4.5');
    await page.getByTestId('save').click();
    await expect(page.locator('#entry-price-error')).toContainText('one comma or dot');

    await page.getByTestId('entry-price').fill('123,45');
    await page.getByTestId('fees').fill('0,6,7');
    await page.getByTestId('save').click();
    await expect(page.locator('#fees-error')).toContainText('one comma or dot');

    await page.getByTestId('fees').fill('0,67');
    await page.getByTestId('bought-at').fill('');
    await page.getByTestId('save').click();
    await expect(page.locator('#bought-at-error')).toContainText('Choose a purchase date and time');
    await expect(page).toHaveURL(/\/add\?ref=/);
  });

  test('creates, edits, and rearms a fractional comma price threshold without changing rule semantics', async ({ page, baseURL }) => {
    await chooseMsft(page, baseURL!, 'watching');
    await page.getByTestId('thesis').fill('The durable growth thesis holds unless renewals fall.');
    await page.getByTestId('save').click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);

    const threshold = page.getByTestId('price-threshold');
    await expect(threshold).toBeVisible();
    await expect(threshold).toHaveAttribute('inputmode', 'decimal');
    await threshold.fill('1,1234567890123');
    await page.getByRole('button', { name: 'Save condition' }).click();
    await expect(page.locator('#price-threshold-error')).toContainText('12 digits');

    await threshold.fill('1,25');
    await page.getByRole('button', { name: 'Save condition' }).click();
    await expect(page.getByText('High at or above 1.25 USD')).toBeVisible();

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByTestId('price-threshold').fill('2,50');
    await page.getByRole('button', { name: 'Save new revision' }).click();
    await expect(page.getByText('High at or above 2.50 USD')).toBeVisible();

    await page.getByRole('button', { name: 'Disable', exact: true }).click();
    await page.getByRole('button', { name: 'Rearm', exact: true }).click();
    await page.getByTestId('price-threshold').fill('3,75');
    await page.getByRole('button', { name: 'Rearm condition' }).click();
    await expect(page.getByText('High at or above 3.75 USD')).toBeVisible();

    const finalRules = await page.evaluate(async () => {
      const itemId = window.location.pathname.split('/').pop();
      const response = await fetch(`/api/v1/investment-items/${itemId}/price-rules`);
      return await response.json() as { rules: Array<{ threshold: string; revision: number; versionNo: number; channels: string[] | null }> };
    });
    expect(finalRules.rules).toHaveLength(1);
    expect(finalRules.rules[0]).toMatchObject({ threshold: '3.75', revision: 4, versionNo: 1, channels: null });
  });
});
