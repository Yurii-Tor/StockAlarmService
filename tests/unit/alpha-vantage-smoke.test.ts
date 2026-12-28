import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseAlphaVantageSmokeArgs,
  runAlphaVantageSmoke,
} from '../../worker/src/adapters/marketdata/alpha-vantage-smoke';
import type { AlphaVantageRequestTiming } from '../../worker/src/adapters/marketdata/alpha-vantage-daily';
import { latestPublishedSession } from '../../worker/src/domain/price-events/us-equity-calendar';

afterEach(() => vi.unstubAllGlobals());

const now = Date.parse('2026-10-06T15:00:00.000Z');
const validInput = {
  symbol: 'AAPL',
  exchange: 'NASDAQ',
  savedSecurityIdentity: { type: 'ISIN', value: 'US0378331005', issuerName: 'Apple Inc.' },
};

describe('Alpha Vantage live smoke helper', () => {
  it('runs the selected adapter through split, overview, and daily responses with the saved identity', async () => {
    const session = latestPublishedSession(now)!;
    let clock = 10_000;
    const requestStarts: number[] = [];
    const pacingWaits: number[] = [];
    const timeoutStarts: Array<{ at: number; milliseconds: number }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      requestStarts.push(clock);
      switch (url.searchParams.get('function')) {
        case 'SPLITS':
          return Response.json({ symbol: 'AAPL', data: [{ effective_date: '2020-08-31', split_factor: '4.0000' }] });
        case 'OVERVIEW':
          return Response.json({
            Symbol: 'AAPL', Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'Common Stock',
            Name: 'Apple Inc.', CIK: '320193',
          });
        case 'TIME_SERIES_DAILY':
          return Response.json({
            'Meta Data': { '2. Symbol': 'AAPL', '5. Time Zone': 'US/Eastern' },
            'Time Series (Daily)': {
              [session.sessionDate]: {
                '1. open': '100.00', '2. high': '112.00', '3. low': '99.00', '4. close': '111.00',
              },
            },
          });
        default:
          return Response.json({ 'Error Message': 'Unexpected Alpha Vantage function.' }, { status: 400 });
      }
    });
    vi.stubGlobal('fetch', fetchMock);
    const requestTiming: AlphaVantageRequestTiming = {
      now: () => clock,
      wait: async (milliseconds) => {
        pacingWaits.push(milliseconds);
        clock += milliseconds;
      },
      timeoutSignal: (milliseconds) => {
        timeoutStarts.push({ at: clock, milliseconds });
        return new AbortController().signal;
      },
    };

    const parsed = parseAlphaVantageSmokeArgs(['aapl', 'nasdaq', 'isin', 'US0378331005', 'Apple Inc.']);
    expect(parseAlphaVantageSmokeArgs(['AAPL', 'NASDAQ', 'FIGI', 'BBG000B9XRY4', 'Apple Inc.'])
      .savedSecurityIdentity.type).toBe('FIGI');
    const result = await runAlphaVantageSmoke(parsed, 'synthetic-test-key-only', now, requestTiming);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('function')))
      .toEqual(['SPLITS', 'OVERVIEW', 'TIME_SERIES_DAILY']);
    expect(requestStarts).toEqual([10_000, 11_200, 12_400]);
    expect(pacingWaits).toEqual([1_200, 1_200]);
    expect(timeoutStarts).toEqual(requestStarts.map((at) => ({ at, milliseconds: 8_000 })));
    expect(result).toMatchObject({
      provider: 'alpha-vantage',
      symbol: 'AAPL',
      mic: 'XNAS',
      currency: 'USD',
      sessionDate: session.sessionDate,
      splitEventCount: 1,
      bar: { sessionDate: session.sessionDate, high: '112.00', low: '99.00' },
    });
  });

  it('rejects missing or malformed identity and issuer input before any provider request', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const invalidInputs: unknown[] = [
      { symbol: 'AAPL', exchange: 'NASDAQ' },
      { ...validInput, savedSecurityIdentity: { ...validInput.savedSecurityIdentity, value: '  ' } },
      { ...validInput, savedSecurityIdentity: { type: 'FIGI', value: 'not-a-figi', issuerName: 'Apple Inc.' } },
      { ...validInput, savedSecurityIdentity: { type: 'ISIN', value: 'US0378331004', issuerName: 'Apple Inc.' } },
      { ...validInput, savedSecurityIdentity: { ...validInput.savedSecurityIdentity, issuerName: '   ' } },
      { ...validInput, savedSecurityIdentity: { ...validInput.savedSecurityIdentity, issuerName: '---' } },
      { ...validInput, savedSecurityIdentity: { ...validInput.savedSecurityIdentity, issuerName: 'Apple\u0000 Inc.' } },
    ];

    for (const input of invalidInputs) {
      await expect(runAlphaVantageSmoke(input, 'synthetic-test-key-only', now)).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops on the first quota response and keeps the configured key out of the error', async () => {
    const apiKey = 'synthetic-test-key-only';
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(
      { Note: 'The API rate limit is 25 requests per day.' },
      { status: 429 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    let failure: unknown;
    try {
      await runAlphaVantageSmoke(validInput, apiKey, now);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ message: 'Daily price checks are paused until the provider cooldown expires.' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(failure)).not.toContain(apiKey);
  });

  it('treats the observed one-per-second notice as a short burst retry despite daily-plan and premium wording', async () => {
    const information = 'Thank you for using Alpha Vantage! Please consider spreading out your free API requests more sparingly ' +
      '(1 request per second). You may subscribe to any of the premium plans at [URL removed] to lift the free key rate limit ' +
      '(25 requests per day), raise the per-second burst limit, and instantly unlock all premium endpoints.';
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ Information: information }));
    vi.stubGlobal('fetch', fetchMock);

    let failure: unknown;
    try {
      await runAlphaVantageSmoke(validInput, 'synthetic-test-key-only', now);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      message: 'Alpha Vantage per-second request limit reached; price work is deferred briefly.',
      retryable: true,
      retryAfterMs: 1_200,
      providerQuota: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(failure)).not.toContain('synthetic-test-key-only');
    expect(String(failure)).not.toContain('[URL removed]');
  });
});
