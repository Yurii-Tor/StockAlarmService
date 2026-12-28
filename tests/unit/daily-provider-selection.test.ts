import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/src/env';
import { selectDailyMarketDataProvider } from '../../worker/src/adapters/marketdata/daily';

function readyProviderEnv(overrides: Partial<Env> = {}): Env {
  return {
    TEST_MIGRATIONS: [],
    DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
    PRICE_EVENTS_LIVE_ENABLED: 'true',
    PRICE_EVENTS_OWNER_USER_ID: 'test-owner',
    ALPHA_VANTAGE_API_KEY: 'synthetic-alpha-key',
    PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
    PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
    PRICE_EVENTS_ALPACA_FALLBACK_ENABLED: 'true',
    PRICE_EVENTS_ALPACA_SPLIT_COVERAGE_VERIFIED: 'true',
    PRICE_EVENTS_ALPACA_DISPLAY_RIGHTS_VERIFIED: 'true',
    ALPACA_API_KEY_ID: 'synthetic-alpaca-id',
    ALPACA_API_SECRET_KEY: 'synthetic-alpaca-secret',
    ALPACA_TRADING_ENV: 'paper',
    PRICE_EVENTS_TWELVE_DATA_FALLBACK_ENABLED: 'true',
    PRICE_EVENTS_TWELVE_DATA_SPLIT_COVERAGE_VERIFIED: 'true',
    PRICE_EVENTS_TWELVE_DATA_DISPLAY_RIGHTS_VERIFIED: 'true',
    PRICE_EVENTS_TWELVE_DATA_CREDIT_BUDGET_VERIFIED: 'true',
    TWELVE_DATA_API_KEY: 'synthetic-twelvedata-key',
    PRICE_EVENTS_FINNHUB_FALLBACK_ENABLED: 'true',
    PRICE_EVENTS_FINNHUB_RAW_DAILY_VERIFIED: 'true',
    PRICE_EVENTS_FINNHUB_SPLIT_COVERAGE_VERIFIED: 'true',
    FINNHUB_API_KEY: 'synthetic-finnhub-key',
    ...overrides,
  } as Env;
}

describe('daily provider selection', () => {
  it('keeps the primary first and orders independently eligible fallbacks', () => {
    const selection = selectDailyMarketDataProvider(readyProviderEnv());

    expect(selection.provider?.name).toBe('alpha-vantage');
    expect(selection.fallbackProviders?.map((provider) => provider.name)).toEqual(['alpaca', 'twelvedata']);
    expect(selection.fallbackProvider?.name).toBe('alpaca');
    expect(selection.fallbackBlockedReason).toContain('Finnhub does not currently expose a verified raw daily-bar adapter');
  });

  it('allows an independently eligible fallback when Alpha is not configured', () => {
    const selection = selectDailyMarketDataProvider(readyProviderEnv({
      ALPHA_VANTAGE_API_KEY: '',
      PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'false',
      PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'false',
    }));

    expect(selection.provider).toBeNull();
    expect(selection.fallbackProviders?.map((provider) => provider.name)).toEqual(['alpaca', 'twelvedata']);
  });

  it('does not infer Twelve Data eligibility from Alpha or Alpaca gates', () => {
    const selection = selectDailyMarketDataProvider(readyProviderEnv({
      PRICE_EVENTS_TWELVE_DATA_DISPLAY_RIGHTS_VERIFIED: 'false',
    }));

    expect(selection.fallbackProviders?.map((provider) => provider.name)).toEqual(['alpaca']);
    expect(selection.fallbackBlockedReason).toContain('Twelve Data fallback is enabled but still needs');
  });

  it('requires Twelve Data credit capacity as an independent readiness fact', () => {
    const selection = selectDailyMarketDataProvider(readyProviderEnv({
      PRICE_EVENTS_TWELVE_DATA_CREDIT_BUDGET_VERIFIED: 'false',
    }));

    expect(selection.fallbackProviders?.map((provider) => provider.name)).toEqual(['alpaca']);
    expect(selection.fallbackBlockedReason).toContain('verified credit budget');
  });

  it('never selects Finnhub while its daily adapter cannot provide verified raw prices', () => {
    const selection = selectDailyMarketDataProvider(readyProviderEnv());

    expect(selection.fallbackProviders?.map((provider) => provider.name)).not.toContain('finnhub');
    expect(selection.fallbackBlockedReason).toContain('Finnhub does not currently expose a verified raw daily-bar adapter');
  });
});
