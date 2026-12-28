import {
  DailyMarketDataUnavailable,
  type DailyBarRequest,
  type DailyCorporateAction,
  type DailyMarketDataProvider,
  type DailyProviderSecurityIdentity,
  type DailyPriceHistory,
} from '../../app/ports/daily-market-data';

const BASE_URL = 'https://www.alphavantage.co/query';
const REQUEST_TIMEOUT_MS = 8_000;
const MIN_REQUEST_START_INTERVAL_MS = 1_200;
const BURST_RATE_RETRY_MS = MIN_REQUEST_START_INTERVAL_MS;
const DAILY_QUOTA_RETRY_MS = 24 * 60 * 60_000;

type JsonObject = Record<string, unknown>;

export interface AlphaVantageRequestTiming {
  now(): number;
  wait(milliseconds: number): Promise<void>;
  timeoutSignal(milliseconds: number): AbortSignal;
}

const SYSTEM_TIMING: AlphaVantageRequestTiming = {
  now: () => Date.now(),
  wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  timeoutSignal: (milliseconds) => AbortSignal.timeout(milliseconds),
};

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function micForExchange(exchange: string): string | null {
  switch (exchange.trim().toUpperCase()) {
    case 'NASDAQ': return 'XNAS';
    case 'NYSE': return 'XNYS';
    default: return null;
  }
}

function retryAfterMs(value: string | null, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1_000, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(1_000, date - now) : null;
}

function providerFailure(
  payload: JsonObject | null,
  status: number,
  headerRetryMs: number | null,
  functionName: string,
): DailyMarketDataUnavailable {
  const detail = [payload?.Note, payload?.Information, payload?.['Error Message']]
    .map(text)
    .filter((value): value is string => value !== null)
    .join(' ')
    .toLowerCase();
  const explicitCredentialRejection =
    /\b(?:invalid|incorrect|unrecognized|unknown)\s+(?:alpha vantage\s+)?(?:api\s+)?key\b/.test(detail) ||
    /\b(?:api\s+)?key\s+(?:is\s+)?(?:invalid|incorrect|unrecognized)\b/.test(detail);
  const explicitEndpointEntitlement =
    /\b(?:this|the|requested|selected)?\s*(?:api\s+)?(?:endpoint|function)\b.{0,64}\b(?:is\s+)?(?:available|restricted|limited|requires?|accessible)\b.{0,40}\b(?:premium|paid|subscription|plan)\b/.test(detail) ||
    /\b(?:premium|paid)\s+(?:subscription|plan)\b.{0,64}\b(?:required|needed)\b.{0,64}\b(?:endpoint|function)\b/.test(detail) ||
    /\b(?:upgrade|subscribe)\b.{0,64}\b(?:premium|paid|subscription|plan)\b.{0,64}\b(?:to access|for access to)\b.{0,32}\b(?:endpoint|function)\b/.test(detail);
  if (status === 401 || explicitCredentialRejection) {
    return new DailyMarketDataUnavailable(
      'Alpha Vantage rejected the configured key or endpoint entitlement.', false, null, false,
      'provider_credentials_rejected', functionName, status,
    );
  }
  if (status === 403) {
    if (explicitEndpointEntitlement) {
      return new DailyMarketDataUnavailable(
        'Alpha Vantage rejected the configured key or endpoint entitlement.', false, null, false,
        'provider_endpoint_entitlement', functionName, status,
      );
    }
    return new DailyMarketDataUnavailable(
      'Alpha Vantage forbade the request; the reason could not be established.', false, null, false,
      'provider_access_forbidden', functionName, status,
    );
  }
  if (status >= 500) {
    return new DailyMarketDataUnavailable(
      'Alpha Vantage is temporarily unavailable.', true, headerRetryMs, false,
      'provider_transient', functionName, status,
    );
  }
  const burstRate = /\b(?:1\s+request\s+per\s+second|requests?\s+per\s+second|calls?\s+per\s+second|per[- ]second\s+burst|burst\s+(?:rate|limit))\b/.test(detail);
  if (burstRate) {
    return new DailyMarketDataUnavailable(
      'Alpha Vantage per-second request limit reached; price work is deferred briefly.',
      true,
      headerRetryMs ?? BURST_RATE_RETRY_MS,
      false,
      'provider_burst_limit',
      functionName,
      status,
    );
  }
  const quota = status === 429 || /rate limit(?:ed)?|call frequency|requests per day|calls per day|too many requests/.test(detail);
  if (quota) {
    return new DailyMarketDataUnavailable(
      'Daily price checks are paused until the provider cooldown expires.',
      true,
      headerRetryMs ?? DAILY_QUOTA_RETRY_MS,
      true,
      'provider_daily_quota',
      functionName,
      status,
    );
  }
  if (explicitEndpointEntitlement) {
    return new DailyMarketDataUnavailable(
      'Alpha Vantage rejected the configured key or endpoint entitlement.', false, null, false,
      'provider_endpoint_entitlement', functionName, status,
    );
  }
  return new DailyMarketDataUnavailable(
    'Alpha Vantage did not return the requested market data.', false, null, false,
    'provider_response_rejected', functionName, status,
  );
}

function providerDataInvalid(message: string, functionName: string): DailyMarketDataUnavailable {
  return new DailyMarketDataUnavailable(
    message, false, null, false, 'provider_data_invalid', functionName,
  );
}

function apiError(payload: JsonObject): boolean {
  return Boolean(text(payload.Note) || text(payload.Information) || text(payload['Error Message']));
}

function normalizedIssuerName(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function normalizedCik(value: unknown): string | null {
  const raw = text(value);
  if (!raw || !/^\d{1,10}$/.test(raw)) return null;
  return raw.padStart(10, '0');
}

/**
 * Free-tier daily raw OHLCV plus same-day listing and split verification.
 * Every listing check deliberately re-reads its Overview and split history;
 * one check therefore reserves three requests and does not depend on an
 * indefinite metadata cache.
 */
export class AlphaVantageDailyProvider implements DailyMarketDataProvider {
  readonly name = 'alpha-vantage';
  private lastRequestStartedAt: number | null = null;
  private requestStartQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly apiKey: string,
    private readonly timing: AlphaVantageRequestTiming = SYSTEM_TIMING,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async fetchPaced(url: URL): Promise<Response> {
    const previous = this.requestStartQueue;
    let release!: () => void;
    this.requestStartQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    let response: Promise<Response>;
    try {
      if (this.lastRequestStartedAt !== null) {
        const elapsed = this.timing.now() - this.lastRequestStartedAt;
        const waitMs = MIN_REQUEST_START_INTERVAL_MS - elapsed;
        if (waitMs > 0) await this.timing.wait(waitMs);
      }

      response = this.fetcher(url, {
        headers: { accept: 'application/json' },
        signal: this.timing.timeoutSignal(REQUEST_TIMEOUT_MS),
      });
      this.lastRequestStartedAt = this.timing.now();
    } finally {
      release();
    }
    return response;
  }

  private async request(functionName: string, symbol: string): Promise<JsonObject> {
    if (!this.apiKey) {
      throw new DailyMarketDataUnavailable(
        'Configure the Alpha Vantage API key before checking prices.', false, null, false,
        'local_configuration', functionName,
      );
    }
    const url = new URL(BASE_URL);
    url.searchParams.set('function', functionName);
    url.searchParams.set('symbol', symbol);
    if (functionName === 'TIME_SERIES_DAILY') url.searchParams.set('outputsize', 'compact');
    url.searchParams.set('apikey', this.apiKey);

    let response: Response;
    try {
      response = await this.fetchPaced(url);
    } catch {
      throw new DailyMarketDataUnavailable(
        'Alpha Vantage request timed out or failed.', true, null, false,
        'provider_transport_failure', functionName,
      );
    }

    const retryMs = retryAfterMs(response.headers.get('retry-after'), Date.now());
    let payload: JsonObject | null;
    try {
      payload = object(await response.json());
    } catch {
      if (response.status === 429 || response.status === 403 || response.status === 401 || response.status >= 500) {
        throw providerFailure(null, response.status, retryMs, functionName);
      }
      throw new DailyMarketDataUnavailable(
        'Alpha Vantage returned unreadable JSON.', true, null, false,
        'provider_response_unreadable', functionName, response.status,
      );
    }
    if (!payload || !response.ok || apiError(payload)) {
      throw providerFailure(payload, response.status, retryMs, functionName);
    }
    return payload;
  }

  async getDailyBars(request: DailyBarRequest): Promise<DailyPriceHistory> {
    if (request.sessions.length === 0) throw new TypeError('At least one expected trading session is required.');
    const savedIdentity = request.savedSecurityIdentity;
    if (!savedIdentity?.value.trim() || !savedIdentity.issuerName.trim()) {
      throw new DailyMarketDataUnavailable(
        'A saved ISIN or FIGI and issuer name are required to verify this security with Alpha Vantage.', false, null, false,
        'local_validation', 'OVERVIEW',
      );
    }

    const overview = await this.request('OVERVIEW', request.symbol);
    const symbol = text(overview.Symbol);
    const exchange = text(overview.Exchange);
    const currency = text(overview.Currency);
    const assetType = text(overview.AssetType);
    const issuerName = text(overview.Name);
    const cik = normalizedCik(overview.CIK);
    const mic = exchange ? micForExchange(exchange) : null;
    const supportedAsset = assetType?.toLowerCase() === 'common stock';
    if (!symbol || !exchange || !currency || !supportedAsset || !mic || !issuerName || !cik ||
        symbol.toUpperCase() !== request.symbol.toUpperCase() ||
        exchange.toUpperCase() !== request.exchange.toUpperCase() ||
        mic !== request.mic.toUpperCase() || currency.toUpperCase() !== request.currency.toUpperCase()) {
      throw providerDataInvalid(
        'Alpha Vantage did not return a supported common-stock listing with symbol, venue, currency, name, and CIK metadata.',
        'OVERVIEW',
      );
    }
    if (normalizedIssuerName(issuerName) !== normalizedIssuerName(savedIdentity.issuerName)) {
      throw providerDataInvalid('Alpha Vantage issuer name did not match the saved security; price monitoring is blocked.', 'OVERVIEW');
    }

    const response = await this.request('TIME_SERIES_DAILY', request.symbol);
    const metadata = object(response['Meta Data']);
    const metadataSymbol = text(metadata?.['2. Symbol']);
    const providerTimeZone = text(metadata?.['5. Time Zone']);
    const timezone = providerTimeZone === 'US/Eastern' || providerTimeZone === 'America/New_York'
      ? 'America/New_York'
      : null;
    const values = object(response['Time Series (Daily)']);
    if (!metadataSymbol || metadataSymbol.toUpperCase() !== request.symbol.toUpperCase() || !timezone || !values) {
      throw providerDataInvalid('Alpha Vantage omitted the daily-series symbol, time zone, or raw OHLCV data.', 'TIME_SERIES_DAILY');
    }

    const expectedDates = new Set(request.sessions.map((session) => session.sessionDate));
    const bars = Object.entries(values)
      .filter(([date]) => expectedDates.has(date))
      .map(([sessionDate, raw]) => {
        const value = object(raw);
        const open = text(value?.['1. open']);
        const high = text(value?.['2. high']);
        const low = text(value?.['3. low']);
        const close = text(value?.['4. close']);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate) || !open || !high || !low || !close) {
          throw providerDataInvalid('Alpha Vantage returned an incomplete daily OHLC bar.', 'TIME_SERIES_DAILY');
        }
        return { sessionDate, providerTimestamp: sessionDate, open, high, low, close };
      })
      .sort((left, right) => left.sessionDate.localeCompare(right.sessionDate));

    return {
      provider: this.name,
      symbol,
      exchange,
      mic,
      currency: currency.toUpperCase(),
      timeZone: timezone,
      feed: 'TIME_SERIES_DAILY',
      priceBasis: 'raw',
      adjustmentMode: 'none',
      securityIdentity: { scheme: 'CIK', value: cik, issuerName } satisfies DailyProviderSecurityIdentity,
      bars,
    };
  }

  async getSplitEvents(request: DailyBarRequest): Promise<DailyCorporateAction[]> {
    const response = await this.request('SPLITS', request.symbol);
    const symbol = text(response.symbol);
    const data = response.data;
    if (symbol?.toUpperCase() !== request.symbol.toUpperCase() || !Array.isArray(data)) {
      throw providerDataInvalid('Alpha Vantage split history did not match the saved listing.', 'SPLITS');
    }

    return data.map((raw) => {
      const split = object(raw);
      const effectiveDate = text(split?.effective_date);
      const ratio = text(split?.split_factor);
      if (!effectiveDate || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) || !ratio) {
        throw providerDataInvalid('Alpha Vantage returned an incomplete split event.', 'SPLITS');
      }
      return { effectiveDate, description: `Split factor ${ratio}`, ratio };
    });
  }
}
