import { afterEach, describe, expect, it, vi } from 'vitest';
import { dailyConditionMatches, parsePositivePrice } from '../../worker/src/domain/price-events/threshold';
import {
  firstEligibleSession,
  latestPublishedSession,
  nextTradingSessionAfter,
  priceCheckAt,
  sessionForDate,
  UnsupportedCalendarRange,
} from '../../worker/src/domain/price-events/us-equity-calendar';
import type { DailyBarRequest } from '../../worker/src/app/ports/daily-market-data';
import { TwelveDataDailyProvider } from '../../worker/src/adapters/marketdata/twelvedata-daily';
import {
  AlphaVantageDailyProvider,
  type AlphaVantageRequestTiming,
} from '../../worker/src/adapters/marketdata/alpha-vantage-daily';
import { selectDailyMarketDataProvider } from '../../worker/src/adapters/marketdata/daily';
import type { Env } from '../../worker/src/env';

afterEach(() => vi.unstubAllGlobals());

function fakeAlphaTiming(startAt = 0): AlphaVantageRequestTiming {
  let currentTime = startAt;
  return {
    now: () => currentTime,
    wait: async (milliseconds) => { currentTime += milliseconds; },
    timeoutSignal: () => new AbortController().signal,
  };
}

function splitRequest(overrides: Partial<DailyBarRequest> = {}): DailyBarRequest {
  return {
    symbol: 'AAPL', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD', sessions: [],
    ...overrides,
  };
}

describe('daily price conditions', () => {
  it('uses the completed daily high and low, including equality without requiring the close to cross', () => {
    expect(dailyConditionMatches('upper', '100.00', '100', '98')).toBe(true);
    expect(dailyConditionMatches('lower', '98.0', '103', '98')).toBe(true);
    expect(dailyConditionMatches('upper', '100.01', '100', '98')).toBe(false);
    expect(dailyConditionMatches('lower', '97.99', '103', '98')).toBe(false);
  });

  it('compares decimal strings exactly and rejects zero, negative, malformed, and non-finite values', () => {
    expect(dailyConditionMatches('upper', '0.300000000000', '0.3', '0.2')).toBe(true);
    expect(dailyConditionMatches('lower', '100000000000000000000000', '100000000000000000000001', '99999999999999999999999.999')).toBe(true);
    for (const value of ['0', '0.000', '-1', '+1', '1e3', 'Infinity', 'NaN', '.2', '01.2', '1.1234567890123']) {
      expect(() => parsePositivePrice(value)).toThrow();
    }
  });
});

describe('bounded US regular-session calendar', () => {
  it('skips weekends and exchange holidays and identifies early closes', () => {
    expect(sessionForDate('2026-09-26')).toBeNull();
    expect(sessionForDate('2026-09-07')).toBeNull();
    expect(nextTradingSessionAfter('2026-09-04').sessionDate).toBe('2026-09-08');
    expect(sessionForDate('2026-11-27')).toMatchObject({ earlyClose: true, closeLocalTime: '13:00' });
  });

  it('resolves daylight-saving opening times, activation boundaries, and delayed publication', () => {
    expect(new Date(sessionForDate('2026-03-06')!.openAt).toISOString()).toBe('2026-03-06T14:30:00.000Z');
    expect(new Date(sessionForDate('2026-03-09')!.openAt).toISOString()).toBe('2026-03-09T13:30:00.000Z');
    expect(firstEligibleSession(Date.parse('2026-09-28T13:00:00.000Z')).sessionDate).toBe('2026-09-28');
    expect(firstEligibleSession(Date.parse('2026-09-28T13:30:01.000Z')).sessionDate).toBe('2026-09-29');
    expect(firstEligibleSession(Date.parse('2026-09-28T20:00:00.000Z')).sessionDate).toBe('2026-09-29');
    expect(new Date(priceCheckAt('2026-09-28')).toISOString()).toBe('2026-09-29T14:00:00.000Z');
    expect(latestPublishedSession(Date.parse('2026-09-29T13:59:59.000Z'))?.sessionDate).toBe('2026-09-25');
    expect(latestPublishedSession(Date.parse('2026-09-29T14:00:00.000Z'))?.sessionDate).toBe('2026-09-28');
  });

  it('blocks dates outside the documented calendar range', () => {
    expect(() => sessionForDate('2029-01-02')).toThrow(UnsupportedCalendarRange);
    expect(() => firstEligibleSession(Date.parse('2029-01-02T15:00:00.000Z'))).toThrow(UnsupportedCalendarRange);
  });
});

describe('Twelve Data daily adapter contract', () => {
  const request: DailyBarRequest = {
    symbol: 'AAPL', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD',
    savedSecurityIdentity: { type: 'FIGI', value: 'BBG000B9XRY4', issuerName: 'Apple Inc' },
    sessions: [{
      sessionDate: '2026-09-28', openAt: 0, closeAt: 1, timeZone: 'America/New_York',
      openLocalTime: '09:30', closeLocalTime: '16:00', earlyClose: false,
    }],
  };

  it('requests daily unadjusted OHLC and keeps the key in the authorization header', async () => {
    const mock = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname.endsWith('/splits')
      ? Response.json({ meta: { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ', mic_code: 'XNAS', currency: 'USD' }, splits: [] })
      : Response.json({
          status: 'ok',
          meta: { symbol: 'AAPL', exchange: 'NASDAQ', mic_code: 'XNAS', currency: 'USD', exchange_timezone: 'America/New_York', type: 'Common Stock', interval: '1day' },
          values: [{ datetime: '2026-09-28', open: '100', high: '101', low: '99', close: '100.5' }],
        }));
    vi.stubGlobal('fetch', mock);
    const provider = new TwelveDataDailyProvider('fixture-secret');
    await provider.getSplitEvents(request);
    const result = await provider.getDailyBars(request);
    const input = mock.mock.calls[1]?.[0];
    const init = mock.mock.calls[1]?.[1];
    expect(String(input)).toContain('interval=1day');
    expect(String(input)).toContain('adjust=none');
    expect(String(input)).not.toContain('fixture-secret');
    expect(new Headers(init?.headers).get('Authorization')).toBe('apikey fixture-secret');
    expect(result).toMatchObject({
      provider: 'twelvedata', symbol: 'AAPL', mic: 'XNAS', currency: 'USD', adjustmentMode: 'none',
      securityIdentity: { scheme: 'TWELVE_DATA_LISTING', issuerName: 'Apple Inc' },
    });
    expect(result.bars[0]).toMatchObject({ sessionDate: '2026-09-28', high: '101', close: '100.5' });
  });

  it('rejects incomplete listing metadata and sanitizes an auth/plan rejection', async () => {
    const incomplete = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname.endsWith('/splits')
      ? Response.json({ meta: { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ', mic_code: 'XNAS', currency: 'USD' }, splits: [] })
      : Response.json({
          status: 'ok',
          meta: { symbol: 'AAPL', exchange: 'NASDAQ', currency: 'USD', exchange_timezone: 'America/New_York', type: 'Common Stock', interval: '1day' },
          values: [{ datetime: '2026-09-28', open: '100', high: '101', low: '99', close: '100' }],
        }));
    vi.stubGlobal('fetch', incomplete);
    const provider = new TwelveDataDailyProvider('fixture-secret');
    await provider.getSplitEvents(request);
    await expect(provider.getDailyBars(request)).rejects.toMatchObject({ retryable: false, failureCategory: 'provider_data_invalid' });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ status: 'error', code: 401, message: 'secret must never be echoed' }, { status: 401 })));
    await expect(new TwelveDataDailyProvider('fixture-secret').getSplitEvents(request)).rejects.toMatchObject({
      retryable: false, failureCategory: 'provider_credentials_rejected', message: 'Twelve Data rejected the configured key.',
    });
  });

  it('rejects a bar that omits any required OHLC component', async () => {
    const mock = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname.endsWith('/splits')
      ? Response.json({ meta: { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ', mic_code: 'XNAS', currency: 'USD' }, splits: [] })
      : Response.json({
          status: 'ok',
          meta: { symbol: 'AAPL', exchange: 'NASDAQ', mic_code: 'XNAS', currency: 'USD', exchange_timezone: 'America/New_York', type: 'Common Stock', interval: '1day' },
          values: [{ datetime: '2026-09-28', high: '101', low: '99', close: '100' }],
        }));
    vi.stubGlobal('fetch', mock);
    const provider = new TwelveDataDailyProvider('fixture-secret');
    await provider.getSplitEvents(request);
    await expect(provider.getDailyBars(request)).rejects.toMatchObject({
      retryable: false,
      message: 'The daily price response contained an incomplete OHLC bar.',
    });
  });

  it('reads split events with listing identity and rejects a mismatched corporate-action response', async () => {
    const mock = vi.fn<typeof fetch>(async () => Response.json({
      meta: { symbol: 'AAPL', name: 'Apple Inc', mic_code: 'XNAS', currency: 'USD' },
      splits: [{ date: '2026-09-28', description: '2 for 1', ratio: '2' }],
    }));
    vi.stubGlobal('fetch', mock);
    const provider = new TwelveDataDailyProvider('fixture-secret');
    const identity = splitRequest();
    await expect(provider.getSplitEvents(identity)).resolves.toEqual([
      { effectiveDate: '2026-09-28', description: '2 for 1', ratio: '2' },
    ]);
    expect(String(mock.mock.calls[0]?.[0])).toContain('/splits?');
    expect(new Headers(mock.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('apikey fixture-secret');

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      meta: { symbol: 'AAPL', name: 'Apple Inc', mic_code: 'XNYS', currency: 'USD' },
      splits: [],
    })));
    await expect(provider.getSplitEvents(identity)).rejects.toMatchObject({ retryable: false });
  });
});

describe('Alpha Vantage daily adapter contract', () => {
  const request: DailyBarRequest = {
    symbol: 'AAPL', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD',
    savedSecurityIdentity: { type: 'ISIN', value: 'US0378331005', issuerName: 'Apple Inc.' },
    sessions: [{
      sessionDate: '2026-09-25', openAt: 0, closeAt: 1, timeZone: 'America/New_York',
      openLocalTime: '09:30', closeLocalTime: '16:00', earlyClose: false,
    }],
  };

  it('validates the listing and returns only expected raw daily OHLC dates', async () => {
    const mock = vi.fn<typeof fetch>(async (input) => {
      const functionName = new URL(String(input)).searchParams.get('function');
      if (functionName === 'OVERVIEW') return Response.json({ Symbol: 'AAPL', Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'Common Stock', Name: 'Apple Inc.', CIK: '320193' });
      return Response.json({
        'Meta Data': { '2. Symbol': 'AAPL', '5. Time Zone': 'US/Eastern' },
        'Time Series (Daily)': {
          '2026-09-28': { '1. open': '345', '2. high': '348', '3. low': '342', '4. close': '346' },
          '2026-09-25': { '1. open': '336.04', '2. high': '341.67', '3. low': '334.53', '4. close': '341.07' },
        },
      });
    });
    vi.stubGlobal('fetch', mock);

    const result = await new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getDailyBars(request);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(new URL(String(mock.mock.calls[1]?.[0])).searchParams.get('outputsize')).toBe('compact');
    expect(result).toMatchObject({ provider: 'alpha-vantage', symbol: 'AAPL', mic: 'XNAS', currency: 'USD', timeZone: 'America/New_York', adjustmentMode: 'none', securityIdentity: { scheme: 'CIK', value: '0000320193', issuerName: 'Apple Inc.' } });
    expect(result.bars).toEqual([{
      sessionDate: '2026-09-25', providerTimestamp: '2026-09-25',
      open: '336.04', high: '341.67', low: '334.53', close: '341.07',
    }]);
  });

  it('parses split coverage and rejects a mismatched listing', async () => {
    const mock = vi.fn<typeof fetch>(async () => Response.json({
      symbol: 'AAPL', data: [{ effective_date: '2020-08-31', split_factor: '4.0000' }],
    }));
    vi.stubGlobal('fetch', mock);
    const provider = new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming());
    const identity = splitRequest();
    await expect(provider.getSplitEvents(identity)).resolves.toEqual([
      { effectiveDate: '2020-08-31', description: 'Split factor 4.0000', ratio: '4.0000' },
    ]);
    expect(new URL(String(mock.mock.calls[0]?.[0])).searchParams.get('function')).toBe('SPLITS');

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      symbol: 'MSFT', data: [{ effective_date: '2020-08-31', split_factor: '4.0000' }],
    })));
    await expect(provider.getSplitEvents(identity)).rejects.toMatchObject({ retryable: false });
  });

  it('rejects unsupported listings and a provider name that conflicts with the saved identifier issuer', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      Symbol: 'AAPL', Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'ETF', Name: 'Apple Inc.', CIK: '320193',
    })));
    await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getDailyBars(request)).rejects.toMatchObject({ retryable: false });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      Symbol: 'AAPL', Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'Common Stock', Name: 'Different Issuer Inc.', CIK: '123456',
    })));
    await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getDailyBars(request)).rejects.toThrow(/issuer name did not match/);

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      Symbol: 'AAPL', Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'Common Stock', Name: 'Apple Inc.',
    })));
    await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getDailyBars(request)).rejects.toThrow(/CIK metadata/);
  });

  it('classifies quota, explicit entitlement, explicit key rejection, and incidental API-key text without false-success data', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      Note: 'The API rate limit is 25 requests per day.',
    }, { status: 429, headers: { 'retry-after': '3600' } })));
    await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getSplitEvents(splitRequest()))
      .rejects.toMatchObject({
      retryable: true, providerQuota: true, retryAfterMs: 3_600_000,
      failureCategory: 'provider_daily_quota', providerFunction: 'SPLITS', httpStatus: 429,
    });

    for (const [payload, expected] of [
      [{ Information: 'This endpoint is available under a premium subscription.' }, 'provider_endpoint_entitlement'],
      [{ 'Error Message': 'Invalid API key. Please retry.' }, 'provider_credentials_rejected'],
      [{ Information: 'See the API key help page for account settings.' }, 'provider_response_rejected'],
      [{ 'Error Message': 'Invalid API call.' }, 'provider_response_rejected'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json(payload)));
      await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getSplitEvents(splitRequest()))
        .rejects.toMatchObject({
        retryable: false, providerQuota: false, failureCategory: expected,
        providerFunction: 'SPLITS', httpStatus: 200,
      });
    }

    const ambiguousHttpReplies = [
      {
        status: 401,
        payload: { Note: 'The daily plan allows 25 requests per day; premium subscriptions are available.' },
        expected: 'provider_credentials_rejected',
      },
      {
        status: 403,
        payload: { Information: 'This endpoint is available under a premium subscription; the free plan allows 25 requests per day.' },
        expected: 'provider_endpoint_entitlement',
      },
      {
        status: 403,
        payload: { Information: 'Please spread requests out to 1 request per second; premium plans are available.' },
        expected: 'provider_access_forbidden',
      },
      {
        status: 403,
        payload: { Information: 'Access denied.' },
        expected: 'provider_access_forbidden',
      },
    ] as const;
    for (const reply of ambiguousHttpReplies) {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json(reply.payload, { status: reply.status })));
      await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getSplitEvents(splitRequest()))
        .rejects.toMatchObject({
        retryable: false, providerQuota: false, failureCategory: reply.expected,
        providerFunction: 'SPLITS', httpStatus: reply.status,
      });
    }

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      Note: 'API key fixture-secret was rate limited',
    })));
    await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getSplitEvents(splitRequest()))
      .rejects.toMatchObject({
      retryable: true, retryAfterMs: 24 * 60 * 60_000,
      failureCategory: 'provider_daily_quota', providerFunction: 'SPLITS', httpStatus: 200,
    });
    try {
      await new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getSplitEvents(splitRequest());
    } catch (error) {
      expect(String(error)).not.toContain('fixture-secret');
    }
  });

  it('keeps burst, HTTP authentication, and transient failures distinct without retrying', async () => {
    const identity = splitRequest();
    const cases = [
      {
        response: Response.json({ Note: 'Please spread requests out to 1 request per second; the daily plan allows 25 requests per day.' }),
        expected: { failureCategory: 'provider_burst_limit', retryable: true, providerQuota: false, httpStatus: 200 },
      },
      {
        response: Response.json({ 'Error Message': 'Invalid API key.' }, { status: 401 }),
        expected: { failureCategory: 'provider_credentials_rejected', retryable: false, providerQuota: false, httpStatus: 401 },
      },
      {
        response: Response.json({ error: 'temporarily unavailable' }, { status: 503 }),
        expected: { failureCategory: 'provider_transient', retryable: true, providerQuota: false, httpStatus: 503 },
      },
    ] as const;

    for (const { response, expected } of cases) {
      const mock = vi.fn<typeof fetch>(async () => response);
      vi.stubGlobal('fetch', mock);
      await expect(new AlphaVantageDailyProvider('fixture-secret', fakeAlphaTiming()).getSplitEvents(identity))
        .rejects.toMatchObject({ ...expected, providerFunction: 'SPLITS' });
      expect(mock).toHaveBeenCalledTimes(1);
    }
  });

  it('spaces concurrent operations on one instance and creates request timeouts only at each actual start', async () => {
    let currentTime = 10_000;
    const starts: Array<{ functionName: string | null; at: number }> = [];
    const waits: number[] = [];
    const timeoutStarts: Array<{ at: number; milliseconds: number }> = [];
    const mock = vi.fn<typeof fetch>(async (input) => {
      const functionName = new URL(String(input)).searchParams.get('function');
      starts.push({ functionName, at: currentTime });
      if (functionName === 'SPLITS') {
        return Response.json({ symbol: 'AAPL', data: [{ effective_date: '2020-08-31', split_factor: '4.0000' }] });
      }
      if (functionName === 'OVERVIEW') {
        return Response.json({ Symbol: 'AAPL', Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'Common Stock', Name: 'Apple Inc.', CIK: '320193' });
      }
      return Response.json({
        'Meta Data': { '2. Symbol': 'AAPL', '5. Time Zone': 'US/Eastern' },
        'Time Series (Daily)': {
          '2026-09-25': { '1. open': '336.04', '2. high': '341.67', '3. low': '334.53', '4. close': '341.07' },
        },
      });
    });
    vi.stubGlobal('fetch', mock);
    const timing: AlphaVantageRequestTiming = {
      now: () => currentTime,
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        currentTime += milliseconds;
      },
      timeoutSignal: (milliseconds) => {
        timeoutStarts.push({ at: currentTime, milliseconds });
        return new AbortController().signal;
      },
    };
    const provider = new AlphaVantageDailyProvider('fixture-secret', timing);
    const identity = {
      symbol: 'AAPL', exchange: 'NASDAQ' as const, mic: 'XNAS', currency: 'USD',
      savedSecurityIdentity: request.savedSecurityIdentity ?? {
        type: 'ISIN' as const, value: 'US0378331005', issuerName: 'Apple Inc.',
      },
      sessions: [],
    };

    const [splits, history] = await Promise.all([
      provider.getSplitEvents(identity),
      provider.getDailyBars(request),
    ]);

    expect(splits).toHaveLength(1);
    expect(history.bars).toHaveLength(1);
    expect(starts.map(({ functionName }) => functionName)).toEqual(['SPLITS', 'OVERVIEW', 'TIME_SERIES_DAILY']);
    expect(starts.map(({ at }) => at)).toEqual([10_000, 11_200, 12_400]);
    expect(waits).toEqual([1_200, 1_200]);
    expect(timeoutStarts).toEqual(starts.map(({ at }) => ({ at, milliseconds: 8_000 })));
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('keeps the pacing queue usable after a transport timeout', async () => {
    let currentTime = 0;
    const starts: number[] = [];
    let calls = 0;
    const mock = vi.fn<typeof fetch>(async () => {
      starts.push(currentTime);
      calls += 1;
      if (calls === 1) throw new DOMException('Synthetic timeout.', 'TimeoutError');
      return Response.json({ symbol: 'AAPL', data: [] });
    });
    vi.stubGlobal('fetch', mock);
    const timing: AlphaVantageRequestTiming = {
      now: () => currentTime,
      wait: async (milliseconds) => { currentTime += milliseconds; },
      timeoutSignal: () => new AbortController().signal,
    };
    const provider = new AlphaVantageDailyProvider('fixture-secret', timing);
    const identity = splitRequest();

    await expect(provider.getSplitEvents(identity))
      .rejects.toMatchObject({ retryable: true, providerQuota: false, message: 'Alpha Vantage request timed out or failed.' });
    await expect(provider.getSplitEvents(identity)).resolves.toEqual([]);
    expect(starts).toEqual([0, 1_200]);
    expect(mock).toHaveBeenCalledTimes(2);
  });
});

describe('daily provider activation gate', () => {
  function selection(overrides: Record<string, string>): Env {
    return {
      ...overrides,
    } as unknown as Env;
  }

  it('requires the owner ID, all explicit provider attestations, and confines fixtures to tests', () => {
    const noProvider = selectDailyMarketDataProvider(selection({ DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage' }));
    expect(noProvider.provider).toBeNull();
    expect(noProvider.simulationOnly).toBe(false);

    const missingRights = selectDailyMarketDataProvider(selection({
      DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
      ALPHA_VANTAGE_API_KEY: 'fixture-key',
      PRICE_EVENTS_LIVE_ENABLED: 'true',
      PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
      PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'false',
      PRICE_EVENTS_OWNER_USER_ID: 'verified-owner-id',
    }));
    expect(missingRights.provider).toBeNull();

    const selected = selectDailyMarketDataProvider(selection({
      DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
      ALPHA_VANTAGE_API_KEY: 'fixture-key',
      PRICE_EVENTS_LIVE_ENABLED: 'true',
      PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
      PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
      PRICE_EVENTS_OWNER_USER_ID: 'verified-owner-id',
    }));
    expect(selected.provider?.name).toBe('alpha-vantage');

    const missingOwner = selectDailyMarketDataProvider(selection({
      DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
      ALPHA_VANTAGE_API_KEY: 'fixture-key',
      PRICE_EVENTS_LIVE_ENABLED: 'true',
      PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
      PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
    }));
    expect(missingOwner.provider).toBeNull();
    expect(missingOwner.blockedReason).toContain('PRICE_EVENTS_OWNER_USER_ID');

    const fakeOutsideTest = selectDailyMarketDataProvider(selection({ DAILY_PRICE_DATA_PROVIDER: 'fake' }));
    expect(fakeOutsideTest.provider).toBeNull();
    expect(fakeOutsideTest.simulationOnly).toBe(false);

    const fakeInTest = selectDailyMarketDataProvider(selection({ DAILY_PRICE_DATA_PROVIDER: 'fake', DISPATCHER_TEST_MODE: 'true' }));
    expect(fakeInTest.provider?.name).toBe('fake');
    expect(fakeInTest.simulationOnly).toBe(true);
  });
});
