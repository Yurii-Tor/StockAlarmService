import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DailyBarRequest } from '../../worker/src/app/ports/daily-market-data';
import { AlpacaDailyMarketDataProvider } from '../../worker/src/adapters/marketdata/alpaca-daily';

afterEach(() => vi.unstubAllGlobals());

const request: DailyBarRequest = {
  symbol: 'AAPL',
  exchange: 'NASDAQ',
  mic: 'XNAS',
  currency: 'USD',
  savedSecurityIdentity: { type: 'FIGI', value: 'BBG000B9XRY4', issuerName: 'APPLE INC' },
  sessions: [{
    sessionDate: '2026-10-01', openAt: 0, closeAt: 1, timeZone: 'America/New_York',
    openLocalTime: '09:30', closeLocalTime: '16:00', earlyClose: false,
  }],
};

const assetId = '00000000-0000-4000-8000-000000000001';
const secretKey = 'synthetic-alpaca-secret-never-in-url';

function asset(overrides: Record<string, unknown> = {}) {
  return {
    id: assetId,
    class: 'us_equity',
    exchange: 'NASDAQ',
    symbol: 'AAPL',
    name: 'Apple Inc. Common Stock',
    status: 'active',
    ...overrides,
  };
}

function split(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ca-fixture-1',
    symbol: 'AAPL',
    process_date: '2026-09-30',
    ex_date: '2026-10-01',
    old_rate: 1,
    new_rate: 4,
    cusip: '037833100',
    ...overrides,
  };
}

function barsResponse(bars: unknown[], nextPageToken: unknown = null) {
  return { bars: { AAPL: bars }, next_page_token: nextPageToken };
}

function bar(overrides: Record<string, unknown> = {}) {
  return {
    // Alpaca's daily-bar timestamp is UTC midnight at the New York session date.
    t: '2026-10-01T04:00:00Z',
    o: 100,
    h: 112,
    l: 98,
    c: 111,
    ...overrides,
  };
}

function fixtureFetch(handler: (url: URL, init: RequestInit | undefined) => Response) {
  const mock = vi.fn<typeof fetch>(async (input, init) => handler(new URL(String(input)), init));
  vi.stubGlobal('fetch', mock);
  return mock;
}

describe('Alpaca daily adapter', () => {
  it('reads corporate actions through the native Worker fetch transport', async () => {
    const provider = new AlpacaDailyMarketDataProvider('fixture-native-fetch', secretKey, 'paper');
    await expect(provider.getSplitEvents(request)).resolves.toEqual([]);
  });

  it('validates the paper asset and requests exact raw SIP bars with current response shape and decimal lexemes', async () => {
    const mock = fixtureFetch((url) => {
      if (url.hostname === 'paper-api.alpaca.markets') return Response.json(asset());
      return new Response(
        '{"bars":{"AAPL":[{"t":"2026-10-01T04:00:00Z","o":100,"h":112.123456789012,"l":98,"c":111.987654321098}]},"next_page_token":null}',
        { headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await new AlpacaDailyMarketDataProvider('fixture-key-id', secretKey, 'paper').getDailyBars(request);

    expect(mock).toHaveBeenCalledTimes(2);
    const assetUrl = new URL(String(mock.mock.calls[0]?.[0]));
    expect(assetUrl.pathname).toBe('/v2/assets/AAPL');
    expect(assetUrl.hostname).toBe('paper-api.alpaca.markets');
    const barsUrl = new URL(String(mock.mock.calls[1]?.[0]));
    expect(barsUrl.pathname).toBe('/v2/stocks/bars');
    expect(barsUrl.searchParams).toMatchObject({});
    expect(barsUrl.searchParams.get('symbols')).toBe('AAPL');
    expect(barsUrl.searchParams.get('timeframe')).toBe('1Day');
    expect(barsUrl.searchParams.get('feed')).toBe('sip');
    expect(barsUrl.searchParams.get('adjustment')).toBe('raw');
    expect(barsUrl.searchParams.get('asof')).toBe('-');
    expect(barsUrl.searchParams.get('start')).toBe('2026-10-01');
    expect(barsUrl.searchParams.get('end')).toBe('2026-10-01');
    for (const [, init] of mock.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('APCA-API-KEY-ID')).toBe('fixture-key-id');
      expect(headers.get('APCA-API-SECRET-KEY')).toBe(secretKey);
    }
    expect(String(mock.mock.calls[1]?.[0])).not.toContain(secretKey);
    expect(result).toMatchObject({
      provider: 'alpaca', symbol: 'AAPL', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD',
      timeZone: 'America/New_York', feed: 'sip', priceBasis: 'raw', adjustmentMode: 'none',
      securityIdentity: { scheme: 'ALPACA_ASSET_ID', value: assetId, issuerName: 'Apple Inc. Common Stock' },
      bars: [{
        sessionDate: '2026-10-01', providerTimestamp: '2026-10-01T04:00:00Z',
        open: '100', high: '112.123456789012', low: '98', close: '111.987654321098',
      }],
    });
  });

  it('uses the live trading asset host when configured for live', async () => {
    const mock = fixtureFetch((url) => url.hostname === 'api.alpaca.markets'
      ? Response.json(asset())
      : Response.json(barsResponse([bar()])));
    await new AlpacaDailyMarketDataProvider('fixture-key-id', secretKey, 'live').getDailyBars(request);
    expect(new URL(String(mock.mock.calls[0]?.[0])).hostname).toBe('api.alpaca.markets');
  });

  it('follows bar pagination and rejects a missing or mismatched symbol page', async () => {
    let page = 0;
    const mock = fixtureFetch((url) => {
      if (url.pathname.startsWith('/v2/assets/')) return Response.json(asset());
      page += 1;
      if (page === 1) return Response.json(barsResponse([], 'next-1'));
      expect(url.searchParams.get('page_token')).toBe('next-1');
      return Response.json(barsResponse([bar()]));
    });
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(request))
      .resolves.toMatchObject({ bars: [expect.objectContaining({ sessionDate: '2026-10-01' })] });
    expect(mock).toHaveBeenCalledTimes(3);

    fixtureFetch((url) => url.pathname.startsWith('/v2/assets/')
      ? Response.json(asset())
      : Response.json({ bars: { MSFT: [bar()] }, next_page_token: null }));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(request))
      .rejects.toMatchObject({ failureCategory: 'provider_data_invalid', providerFunction: 'bars' });
  });

  it('rejects incomplete or overlong bar pagination without accepting partial history', async () => {
    let calls = 0;
    fixtureFetch((url) => {
      if (url.pathname.startsWith('/v2/assets/')) return Response.json(asset());
      calls += 1;
      return Response.json(barsResponse([], `page-${calls}`));
    });
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(request))
      .rejects.toMatchObject({ failureCategory: 'provider_data_invalid', providerFunction: 'bars_pagination' });
    expect(calls).toBe(3);

    fixtureFetch((url) => url.pathname.startsWith('/v2/assets/')
      ? Response.json(asset())
      : Response.json({ bars: { AAPL: [] } }));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(request))
      .rejects.toMatchObject({ failureCategory: 'provider_data_invalid', providerFunction: 'bars' });
  });

  it('rejects changed issuer, venue, inactive or non-equity asset metadata before reading bars', async () => {
    for (const invalid of [
      asset({ name: 'Different Issuer Inc.' }),
      asset({ name: 'Apple Inc. Class A Common Stock' }),
      asset({ symbol: 'MSFT' }),
      asset({ exchange: 'NYSE' }),
      asset({ status: 'inactive' }),
      asset({ class: 'crypto' }),
      asset({ id: 'not-a-stable-provider-id' }),
    ]) {
      const mock = fixtureFetch(() => Response.json(invalid));
      await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(request))
        .rejects.toMatchObject({ failureCategory: 'provider_data_invalid', providerFunction: 'assets' });
      expect(mock).toHaveBeenCalledTimes(1);
    }
  });

  it('requires a saved issuer identity and rejects missing or malformed OHLC fields', async () => {
    const noIdentity = { ...request, savedSecurityIdentity: null };
    fixtureFetch(() => Response.json(asset()));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(noIdentity))
      .rejects.toMatchObject({ failureCategory: 'local_validation' });

    fixtureFetch((url) => url.pathname.startsWith('/v2/assets/')
      ? Response.json(asset())
      : Response.json(barsResponse([bar({ c: null })])));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getDailyBars(request))
      .rejects.toMatchObject({ failureCategory: 'provider_data_invalid', providerFunction: 'bars' });
  });

  it('parses optional corporate-action groups and uses ex_date rather than the process-date filter', async () => {
    const mock = fixtureFetch((_url) => Response.json({
      corporate_actions: { forward_splits: [split()] },
      next_page_token: null,
    }));
    const result = await new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents({
      ...request, corporateActionAsOfDate: '2026-10-05',
    });
    const url = new URL(String(mock.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/v1/corporate-actions');
    expect(url.searchParams.get('symbols')).toBe('AAPL');
    expect(url.searchParams.get('types')).toBe('forward_split,reverse_split,unit_split');
    expect(url.searchParams.get('region')).toBe('us');
    expect(url.searchParams.get('start')).toBe('1970-01-01');
    expect(url.searchParams.get('end')).toBe('2026-10-05');
    expect(url.searchParams.get('data_quality')).toBe('complete');
    expect(result).toEqual([{ effectiveDate: '2026-10-01', description: 'forward_splits 1:4 (ca-fixture-1)', ratio: '4' }]);
  });

  it('accepts absent optional action groups, follows corporate-action pages, and returns all split families', async () => {
    let page = 0;
    const mock = fixtureFetch((url) => {
      page += 1;
      if (page === 1) return Response.json({
        corporate_actions: { forward_splits: [split()] }, next_page_token: 'ca-page-2',
      });
      expect(url.searchParams.get('page_token')).toBe('ca-page-2');
      return Response.json({
        corporate_actions: { reverse_splits: [split({ id: 'ca-fixture-2', ex_date: '2026-10-02', new_cusip: '037833100', new_rate: 1 })] },
        next_page_token: null,
      });
    });
    const result = await new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents(request);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(result.map((action) => action.effectiveDate)).toEqual(['2026-10-01', '2026-10-02']);
    expect(result.map((action) => action.ratio)).toEqual(['4', '1']);
  });

  it('rejects missing action objects, malformed present groups, malformed actions, and incomplete pagination', async () => {
    for (const body of [
      { next_page_token: null },
      { corporate_actions: { forward_splits: {} }, next_page_token: null },
      { corporate_actions: { forward_splits: [split({ symbol: 'MSFT' })] }, next_page_token: null },
    ]) {
      fixtureFetch(() => Response.json(body));
      await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents(request))
        .rejects.toMatchObject({ failureCategory: 'provider_data_invalid' });
    }

    let calls = 0;
    fixtureFetch(() => {
      calls += 1;
      return Response.json({ corporate_actions: {}, next_page_token: `page-${calls}` });
    });
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents(request))
      .rejects.toMatchObject({ failureCategory: 'provider_data_invalid', providerFunction: 'corporate_actions_pagination' });
    expect(calls).toBe(3);
  });

  it('classifies credential, entitlement, quota, and transport failures without exposing provider details', async () => {
    fixtureFetch(() => Response.json({ message: secretKey }, { status: 401 }));
    await expect(new AlpacaDailyMarketDataProvider('fixture-key-id', secretKey, 'paper').getDailyBars(request))
      .rejects.toMatchObject({
        failureCategory: 'provider_credentials_rejected', retryable: false,
        message: 'Alpaca rejected the configured credentials.',
      });

    fixtureFetch(() => Response.json({ message: 'subscription detail must not escape' }, { status: 403 }));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents(request))
      .rejects.toMatchObject({ failureCategory: 'provider_endpoint_entitlement', retryable: false });

    fixtureFetch(() => Response.json({ message: 'raw private provider text' }, {
      status: 429, headers: { 'retry-after': '120' },
    }));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents(request))
      .rejects.toMatchObject({
        failureCategory: 'provider_burst_limit', providerQuota: false, retryable: true,
        retryAfterMs: 120_000, httpStatus: 429,
      });

    const resetAt = Math.ceil(Date.now() / 1_000) + 120;
    fixtureFetch(() => Response.json({ message: 'rate limit reached' }, {
      status: 429, headers: { 'x-ratelimit-reset': String(resetAt) },
    }));
    await expect(new AlpacaDailyMarketDataProvider('key', 'secret', 'paper').getSplitEvents(request))
      .rejects.toMatchObject({
        failureCategory: 'provider_burst_limit', providerQuota: false, retryable: true,
        retryAfterMs: expect.any(Number), httpStatus: 429,
      });

    fixtureFetch(() => { throw new Error(secretKey); });
    await expect(new AlpacaDailyMarketDataProvider('key', secretKey, 'paper').getSplitEvents(request))
      .rejects.toMatchObject({ failureCategory: 'provider_transport_failure', retryable: true });
  });
});
