import type { DailyMarketDataProvider } from '../../app/ports/daily-market-data';
import type { Env } from '../../env';
import { AlphaVantageDailyProvider, type AlphaVantageRequestTiming } from './alpha-vantage-daily';
import { AlpacaDailyMarketDataProvider } from './alpaca-daily';
import { FakeDailyMarketDataProvider } from './fake-daily';
import { TwelveDataDailyProvider } from './twelvedata-daily';

export interface DailyProviderSelection {
  provider: DailyMarketDataProvider | null;
  /** Ordered independent sources tried after the configured primary. */
  fallbackProviders?: DailyMarketDataProvider[];
  /** Compatibility alias for the first fallback. */
  fallbackProvider?: DailyMarketDataProvider | null;
  fallbackBlockedReason?: string | null;
  blockedReason: string | null;
  simulationOnly: boolean;
}

export function selectDailyMarketDataProvider(
  env: Env,
  requestTiming?: AlphaVantageRequestTiming,
): DailyProviderSelection {
  if (env.DAILY_PRICE_DATA_PROVIDER === 'fake') {
    if (env.DISPATCHER_TEST_MODE !== 'true') {
      return {
        provider: null,
        fallbackProviders: [],
        fallbackProvider: null,
        fallbackBlockedReason: null,
        blockedReason: 'Fixture market data is available only in the isolated local test environment.',
        simulationOnly: false,
      };
    }
    return { provider: new FakeDailyMarketDataProvider(), fallbackProviders: [], fallbackProvider: null, blockedReason: null, simulationOnly: true };
  }

  const configured = env.DAILY_PRICE_DATA_PROVIDER === 'alpha-vantage';
  if ((configured || env.PRICE_EVENTS_LIVE_ENABLED === 'true') && !env.PRICE_EVENTS_OWNER_USER_ID?.trim()) {
    return {
      provider: null,
      fallbackProviders: [],
      fallbackProvider: null,
      fallbackBlockedReason: null,
      blockedReason: 'Configure PRICE_EVENTS_OWNER_USER_ID with the owner’s existing verified account ID before enabling live daily prices.',
      simulationOnly: false,
    };
  }
  if (env.PRICE_EVENTS_LIVE_ENABLED !== 'true') {
    return {
      provider: null,
      fallbackProviders: [],
      fallbackProvider: null,
      fallbackBlockedReason: null,
      blockedReason: 'Live price events are off until the selected provider and owner-use conditions are verified.',
      simulationOnly: false,
    };
  }
  if (!configured) {
    return {
      provider: null,
      fallbackProviders: [],
      fallbackProvider: null,
      fallbackBlockedReason: null,
      blockedReason: 'Select Alpha Vantage before enabling daily price conditions.',
      simulationOnly: false,
    };
  }
  const alphaReady = Boolean(env.ALPHA_VANTAGE_API_KEY) &&
    env.PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED === 'true' &&
    env.PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED === 'true';
  const fallbackProviders: DailyMarketDataProvider[] = [];
  const fallbackBlockedReasons: string[] = [];
  if (env.PRICE_EVENTS_ALPACA_FALLBACK_ENABLED === 'true') {
    const tradingEnvironment = env.ALPACA_TRADING_ENV;
    const alpacaReady = Boolean(env.ALPACA_API_KEY_ID && env.ALPACA_API_SECRET_KEY) &&
      (tradingEnvironment === 'paper' || tradingEnvironment === 'live') &&
      env.PRICE_EVENTS_ALPACA_SPLIT_COVERAGE_VERIFIED === 'true' &&
      env.PRICE_EVENTS_ALPACA_DISPLAY_RIGHTS_VERIFIED === 'true' &&
      Boolean(env.PRICE_EVENTS_OWNER_USER_ID?.trim());
    if (alpacaReady) {
      fallbackProviders.push(new AlpacaDailyMarketDataProvider(
        env.ALPACA_API_KEY_ID!, env.ALPACA_API_SECRET_KEY!, tradingEnvironment as 'paper' | 'live',
      ));
    } else {
      fallbackBlockedReasons.push('Alpaca fallback is enabled but still needs credentials, a verified paper/live environment, split-coverage evidence, and display-rights evidence.');
    }
  }
  if (env.PRICE_EVENTS_TWELVE_DATA_FALLBACK_ENABLED === 'true') {
    if (env.TWELVE_DATA_API_KEY && env.PRICE_EVENTS_TWELVE_DATA_SPLIT_COVERAGE_VERIFIED === 'true' &&
        env.PRICE_EVENTS_TWELVE_DATA_DISPLAY_RIGHTS_VERIFIED === 'true' &&
        env.PRICE_EVENTS_TWELVE_DATA_CREDIT_BUDGET_VERIFIED === 'true') {
      fallbackProviders.push(new TwelveDataDailyProvider(env.TWELVE_DATA_API_KEY));
    } else {
      fallbackBlockedReasons.push('Twelve Data fallback is enabled but still needs credentials, split-coverage evidence, display-rights evidence, and a verified credit budget.');
    }
  }
  if (env.PRICE_EVENTS_FINNHUB_FALLBACK_ENABLED === 'true') {
    if (!env.FINNHUB_API_KEY || env.PRICE_EVENTS_FINNHUB_RAW_DAILY_VERIFIED !== 'true' ||
        env.PRICE_EVENTS_FINNHUB_SPLIT_COVERAGE_VERIFIED !== 'true') {
      fallbackBlockedReasons.push('Finnhub daily fallback still needs credentials, verified raw daily bars, and split-coverage evidence.');
    } else {
      // The currently documented Finnhub daily candle feed is split-adjusted. It
      // cannot be selected as raw-price input until an independently verified
      // unadjusted path and adapter exist.
      fallbackBlockedReasons.push('Finnhub does not currently expose a verified raw daily-bar adapter for price events.');
    }
  }
  const provider = alphaReady
    ? new AlphaVantageDailyProvider(env.ALPHA_VANTAGE_API_KEY!, requestTiming)
    : null;
  return {
    provider,
    fallbackProviders,
    fallbackProvider: fallbackProviders[0] ?? null,
    fallbackBlockedReason: fallbackBlockedReasons.length > 0 ? fallbackBlockedReasons.join(' ') : null,
    blockedReason: provider
      ? null
      : !env.ALPHA_VANTAGE_API_KEY
        ? 'Alpha Vantage credentials are unavailable; only an independently verified fallback can run.'
        : 'Alpha Vantage is unavailable until its market-data coverage and owner-use gates are verified.',
    simulationOnly: false,
  };
}

export { AlphaVantageDailyProvider, AlpacaDailyMarketDataProvider, FakeDailyMarketDataProvider, TwelveDataDailyProvider };
