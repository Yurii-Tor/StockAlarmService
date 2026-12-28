import {
  DailyMarketDataUnavailable,
  type DailyBarRequest,
  type DailyMarketDataProvider,
  type DailyCorporateAction,
  type DailyPriceHistory,
} from '../../app/ports/daily-market-data';

const BASE_URL = 'https://api.twelvedata.com/time_series';
const REQUEST_TIMEOUT_MS = 8_000;

interface TwelveDataValue {
  datetime?: unknown;
  open?: unknown;
  high?: unknown;
  low?: unknown;
  close?: unknown;
}

interface TwelveDataResponse {
  status?: unknown;
  code?: unknown;
  meta?: {
    symbol?: unknown;
    name?: unknown;
    exchange?: unknown;
    mic_code?: unknown;
    currency?: unknown;
    exchange_timezone?: unknown;
    type?: unknown;
    interval?: unknown;
  };
  values?: TwelveDataValue[];
  splits?: Array<{ date?: unknown; description?: unknown; ratio?: unknown }>;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function providerError(body: TwelveDataResponse, status: number, endpoint: 'time_series' | 'splits', headers?: Headers): DailyMarketDataUnavailable {
  const code = Number(body.code);
  const effectiveStatus = status || code;
  const retryAfterValue = headers?.get('retry-after');
  let retryAfterMs: number | null = null;
  if (retryAfterValue) {
    const seconds = Number(retryAfterValue);
    if (Number.isFinite(seconds) && seconds >= 0) retryAfterMs = Math.max(1_000, seconds * 1_000);
    else {
      const deadline = Date.parse(retryAfterValue);
      if (Number.isFinite(deadline)) retryAfterMs = Math.max(1_000, deadline - Date.now());
    }
  }
  if (effectiveStatus === 401) {
    return new DailyMarketDataUnavailable(
      'Twelve Data rejected the configured key.', false, null, false,
      'provider_credentials_rejected', endpoint, status || null,
    );
  }
  if (effectiveStatus === 403) {
    return new DailyMarketDataUnavailable(
      'Twelve Data denied access to this endpoint or plan.', false, null, false,
      'provider_endpoint_entitlement', endpoint, status || null,
    );
  }
  if (effectiveStatus === 429) {
    return new DailyMarketDataUnavailable(
      'Twelve Data request limit reached.', true, retryAfterMs, true,
      'provider_burst_limit', endpoint, status || null,
    );
  }
  const retryable = status >= 500 || code >= 500;
  return new DailyMarketDataUnavailable(
    'Twelve Data did not return a complete history response.', retryable, null, false,
    retryable ? 'provider_transient' : 'provider_response_rejected', endpoint, status || null,
  );
}

function normalizedIssuer(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/**
 * Daily unadjusted OHLC adapter. Ticker text is never accepted as listing
 * proof: the caller must validate exchange MIC, currency, and symbol metadata
 * against the saved listing on every response.
 */
export class TwelveDataDailyProvider implements DailyMarketDataProvider {
  readonly name = 'twelvedata';
  private readonly verifiedIssuerNames = new Map<string, string>();

  constructor(private readonly apiKey: string) {}

  private listingKey(request: DailyBarRequest): string {
    return `${request.symbol.toUpperCase()}|${request.mic.toUpperCase()}|${request.currency.toUpperCase()}`;
  }

  async getDailyBars(request: DailyBarRequest): Promise<DailyPriceHistory> {
    if (request.sessions.length === 0) throw new TypeError('At least one expected trading session is required.');
    const url = new URL(BASE_URL);
    url.searchParams.set('symbol', request.symbol);
    url.searchParams.set('exchange', request.exchange);
    url.searchParams.set('interval', '1day');
    url.searchParams.set('start_date', request.sessions[0]!.sessionDate);
    url.searchParams.set('end_date', request.sessions[request.sessions.length - 1]!.sessionDate);
    url.searchParams.set('adjust', 'none');

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json', Authorization: `apikey ${this.apiKey}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new DailyMarketDataUnavailable('Twelve Data request timed out or failed.', true, null, false, 'provider_transport_failure', 'time_series');
    }

    let body: TwelveDataResponse;
    try {
      body = await response.json() as TwelveDataResponse;
    } catch {
      throw new DailyMarketDataUnavailable('Twelve Data returned unreadable JSON.', true, null, false, 'provider_response_unreadable', 'time_series', response.status);
    }
    if (!response.ok || body.status !== 'ok' || !Array.isArray(body.values)) {
      throw providerError(body, response.status, 'time_series', response.headers);
    }

    const symbol = text(body.meta?.symbol);
    const exchange = text(body.meta?.exchange);
    const mic = text(body.meta?.mic_code);
    const currency = text(body.meta?.currency);
    const timeZone = text(body.meta?.exchange_timezone);
    const name = this.verifiedIssuerNames.get(this.listingKey(request));
    if (!symbol || !name || !exchange || !mic || !currency || !timeZone ||
        body.meta?.type !== 'Common Stock' || body.meta?.interval !== '1day') {
      throw new DailyMarketDataUnavailable('The daily price response omitted verified listing metadata.', false, null, false, 'provider_data_invalid', 'time_series');
    }

    const bars = body.values.map((value) => {
      const providerTimestamp = text(value.datetime);
      const open = text(value.open);
      const high = text(value.high);
      const low = text(value.low);
      const close = text(value.close);
      if (!providerTimestamp || !open || !high || !low || !close) {
        throw new DailyMarketDataUnavailable('The daily price response contained an incomplete OHLC bar.', false);
      }
      const sessionDate = providerTimestamp.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
        throw new DailyMarketDataUnavailable('The daily price response contained an invalid session date.', false);
      }
      return { sessionDate, providerTimestamp, open, high, low, close };
    });

    return {
      provider: this.name, symbol, exchange, mic, currency, timeZone, feed: 'time_series', priceBasis: 'raw', adjustmentMode: 'none',
      securityIdentity: {
        scheme: 'TWELVE_DATA_LISTING',
        value: `${symbol.toUpperCase()}|${mic.toUpperCase()}|${normalizedIssuer(name)}`.toLowerCase(),
        issuerName: name,
      },
      bars,
    };
  }

  async getSplitEvents(request: DailyBarRequest): Promise<DailyCorporateAction[]> {
    const url = new URL('https://api.twelvedata.com/splits');
    url.searchParams.set('symbol', request.symbol);
    url.searchParams.set('exchange', request.exchange);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json', Authorization: `apikey ${this.apiKey}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new DailyMarketDataUnavailable('Twelve Data split request timed out or failed.', true, null, false, 'provider_transport_failure', 'splits');
    }
    let body: TwelveDataResponse;
    try {
      body = await response.json() as TwelveDataResponse;
    } catch {
      throw new DailyMarketDataUnavailable('Twelve Data split endpoint returned unreadable JSON.', true, null, false, 'provider_response_unreadable', 'splits', response.status);
    }
    if (!response.ok || !Array.isArray(body.splits)) throw providerError(body, response.status, 'splits', response.headers);
    const meta = body.meta;
    const name = text(meta?.name);
    if (text(meta?.symbol)?.toUpperCase() !== request.symbol.toUpperCase() ||
        text(meta?.mic_code)?.toUpperCase() !== request.mic.toUpperCase() ||
        text(meta?.currency)?.toUpperCase() !== request.currency.toUpperCase() || !name ||
        (request.savedSecurityIdentity &&
          normalizedIssuer(name) !== normalizedIssuer(request.savedSecurityIdentity.issuerName))) {
      throw new DailyMarketDataUnavailable('The corporate-action response did not match the saved listing.', false, null, false, 'provider_data_invalid', 'splits');
    }
    this.verifiedIssuerNames.set(this.listingKey(request), name);
    return body.splits.map((split) => {
      const effectiveDate = text(split.date);
      const description = text(split.description);
      const ratio = typeof split.ratio === 'number' && Number.isFinite(split.ratio)
        ? String(split.ratio)
        : text(split.ratio);
      if (!effectiveDate || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) || !description || !ratio) {
        throw new DailyMarketDataUnavailable('The corporate-action response contained an incomplete split event.', false);
      }
      return { effectiveDate, description, ratio };
    });
  }
}
