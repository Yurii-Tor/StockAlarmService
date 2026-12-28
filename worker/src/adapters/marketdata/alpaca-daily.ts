import { Temporal } from '@js-temporal/polyfill';
import {
  alpacaIssuerMatchesSavedListing,
  type DailyBarRequest,
  type DailyCorporateAction,
  type DailyMarketDataProvider,
  type DailyPriceHistory,
} from '../../app/ports/daily-market-data';
import {
  DailyMarketDataUnavailable,
} from '../../app/ports/daily-market-data';

const MARKET_DATA_BASE = 'https://data.alpaca.markets';
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_PAGES = 3;
const MAX_BARS = 10_000;
const MAX_CORPORATE_ACTIONS = 1_000;
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function failure(
  message: string,
  category: ConstructorParameters<typeof DailyMarketDataUnavailable>[4],
  functionName: string,
  status: number | null = null,
  retryable = false,
  retryAfterMs: number | null = null,
  quota = false,
): DailyMarketDataUnavailable {
  return new DailyMarketDataUnavailable(message, retryable, retryAfterMs, quota, category, functionName, status);
}

function retryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1_000, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(1_000, date - Date.now()) : null;
}

function rateLimitRetryAfter(headers: Headers): number | null {
  const explicit = retryAfter(headers.get('retry-after'));
  if (explicit !== null) return explicit;
  const resetSeconds = Number(headers.get('x-ratelimit-reset'));
  return Number.isFinite(resetSeconds) && resetSeconds > 0
    ? Math.max(1_000, resetSeconds * 1_000 - Date.now())
    : null;
}

/** Keep JSON numeric lexemes as strings so provider prices do not round through JS Number. */
function parseJsonWithDecimalStrings(source: string): unknown {
  let result = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length;) {
    const character = source[index]!;
    if (inString) {
      result += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      index += 1;
      continue;
    }
    if (character === '"') {
      inString = true;
      result += character;
      index += 1;
      continue;
    }
    if (character === '-' || (character >= '0' && character <= '9')) {
      const match = source.slice(index).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (match) {
        result += JSON.stringify(match[0]);
        index += match[0].length;
        continue;
      }
    }
    result += character;
    index += 1;
  }
  return JSON.parse(result) as unknown;
}

function micForExchange(exchange: string): string | null {
  switch (exchange.trim().toUpperCase()) {
    case 'NASDAQ': return 'XNAS';
    case 'NYSE': return 'XNYS';
    default: return null;
  }
}

function validDate(value: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try {
    Temporal.PlainDate.from(value, { overflow: 'reject' });
    return true;
  } catch {
    return false;
  }
}

function positiveDecimal(value: unknown): string | null {
  const candidate = text(value);
  if (!candidate || !/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(candidate)) return null;
  const number = Number(candidate);
  return Number.isFinite(number) && number > 0 ? candidate : null;
}

export type AlpacaTradingEnvironment = 'paper' | 'live';

/**
 * Alpaca historical SIP daily bars plus split history. This adapter pins the
 * feed and adjustment basis on every request and verifies the trading-host
 * asset record against the saved ticker, MIC, and issuer label.
 */
export class AlpacaDailyMarketDataProvider implements DailyMarketDataProvider {
  readonly name = 'alpaca';
  private readonly assetBase: string;

  constructor(
    private readonly apiKeyId: string,
    private readonly apiSecretKey: string,
    tradingEnvironment: AlpacaTradingEnvironment,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {
    this.assetBase = tradingEnvironment === 'paper'
      ? 'https://paper-api.alpaca.markets'
      : 'https://api.alpaca.markets';
  }

  private async getJson(url: URL, operation: string): Promise<JsonObject> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: {
          accept: 'application/json',
          'APCA-API-KEY-ID': this.apiKeyId,
          'APCA-API-SECRET-KEY': this.apiSecretKey,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw failure('Alpaca request timed out or failed.', 'provider_transport_failure', operation, null, true);
    }

    let payload: unknown;
    const body = await response.text().catch(() => '');
    try {
      payload = parseJsonWithDecimalStrings(body);
    } catch {
      if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500) {
        throw this.httpFailure(response.status, operation, response.headers.get('retry-after'), null,
          rateLimitRetryAfter(response.headers));
      }
      throw failure('Alpaca returned unreadable JSON.', 'provider_response_unreadable', operation, response.status, true);
    }
    const data = object(payload);
    if (!response.ok || !data) {
      const detail = text(data?.message)?.toLowerCase() ?? '';
      throw this.httpFailure(response.status, operation, response.headers.get('retry-after'), detail,
        rateLimitRetryAfter(response.headers));
    }
    return data;
  }

  private httpFailure(
    status: number,
    operation: string,
    retryHeader: string | null,
    detail: string | null,
    rateLimitRetryMs: number | null,
  ): DailyMarketDataUnavailable {
    const retryMs = retryAfter(retryHeader) ?? rateLimitRetryMs;
    if (status === 401) return failure('Alpaca rejected the configured credentials.', 'provider_credentials_rejected', operation, status);
    if (status === 403 || /subscription|entitlement|permission/.test(detail ?? '')) {
      return failure('Alpaca denied the requested market-data access.', 'provider_endpoint_entitlement', operation, status);
    }
    if (status === 429) {
      return failure('Alpaca request rate limit reached; this provider will cool down independently.',
        'provider_burst_limit', operation, status, true, retryMs);
    }
    if (status >= 500) return failure('Alpaca is temporarily unavailable.', 'provider_transient', operation, status, true, retryMs);
    return failure('Alpaca rejected the requested market data.', 'provider_response_rejected', operation, status);
  }

  private requireSavedIdentity(request: DailyBarRequest): { type: 'ISIN' | 'FIGI'; value: string; issuerName: string } {
    const identity = request.savedSecurityIdentity;
    if (!identity?.value.trim() || !identity.issuerName.trim()) {
      throw failure('A saved ISIN or FIGI and issuer name are required to verify this Alpaca listing.', 'local_validation', 'assets');
    }
    return identity;
  }

  private async getAssetIdentity(request: DailyBarRequest): Promise<{ value: string; issuerName: string }> {
    const saved = this.requireSavedIdentity(request);
    const url = new URL('/v2/assets/' + encodeURIComponent(request.symbol), this.assetBase);
    const asset = await this.getJson(url, 'assets');
    const id = text(asset.id);
    const symbol = text(asset.symbol);
    const exchange = text(asset.exchange);
    const name = text(asset.name);
    const assetClass = text(asset.class);
    const status = text(asset.status);
    const mic = exchange ? micForExchange(exchange) : null;
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
        !symbol || symbol.toUpperCase() !== request.symbol.toUpperCase() || !exchange || !mic ||
        mic !== request.mic.toUpperCase() || exchange.toUpperCase() !== request.exchange.toUpperCase() ||
        assetClass?.toLowerCase() !== 'us_equity' || status?.toLowerCase() !== 'active' || !name ||
        !alpacaIssuerMatchesSavedListing(name, saved.issuerName)) {
      throw failure('Alpaca asset metadata did not match the saved active listing and issuer.', 'provider_data_invalid', 'assets');
    }
    return { value: id.toLowerCase(), issuerName: name };
  }

  async getDailyBars(request: DailyBarRequest): Promise<DailyPriceHistory> {
    if (request.sessions.length === 0) throw new TypeError('At least one expected trading session is required.');
    const identity = await this.getAssetIdentity(request);
    const start = request.sessions[0]!.sessionDate;
    const end = request.sessions[request.sessions.length - 1]!.sessionDate;
    const bars: DailyPriceHistory['bars'] = [];
    const seenTokens = new Set<string>();
    let token: string | null = null;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL('/v2/stocks/bars', MARKET_DATA_BASE);
      url.searchParams.set('symbols', request.symbol);
      url.searchParams.set('timeframe', '1Day');
      url.searchParams.set('feed', 'sip');
      url.searchParams.set('adjustment', 'raw');
      url.searchParams.set('asof', '-');
      url.searchParams.set('currency', request.currency);
      url.searchParams.set('start', start);
      url.searchParams.set('end', end);
      url.searchParams.set('limit', String(MAX_BARS));
      url.searchParams.set('sort', 'asc');
      if (token) url.searchParams.set('page_token', token);
      const payload = await this.getJson(url, 'bars');
      const barsBySymbol = object(payload.bars);
      const isSingleSymbolArray = Array.isArray(payload.bars) &&
        text(payload.symbol)?.toUpperCase() === request.symbol.toUpperCase();
      const symbolBars = isSingleSymbolArray
        ? payload.bars
        : barsBySymbol?.[request.symbol];
      const symbolMapValid = !barsBySymbol ||
        Object.keys(barsBySymbol).every((symbol) => symbol.toUpperCase() === request.symbol.toUpperCase());
      if ((!isSingleSymbolArray && (!barsBySymbol || !symbolMapValid)) ||
          !Array.isArray(symbolBars) || !Object.hasOwn(payload, 'next_page_token')) {
        throw failure('Alpaca daily bars did not match the requested symbol or response schema.', 'provider_data_invalid', 'bars');
      }
      if (payload.currency !== undefined && payload.currency !== request.currency) {
        throw failure('Alpaca daily bars returned a different price currency.', 'provider_data_invalid', 'bars');
      }
      for (const raw of symbolBars) {
        const bar = object(raw);
        const timestamp = text(bar?.t);
        const open = positiveDecimal(bar?.o);
        const high = positiveDecimal(bar?.h);
        const low = positiveDecimal(bar?.l);
        const close = positiveDecimal(bar?.c);
        if (!timestamp || !open || !high || !low || !close) {
          throw failure('Alpaca returned an incomplete daily OHLC bar.', 'provider_data_invalid', 'bars');
        }
        let sessionDate: string;
        try {
          sessionDate = Temporal.Instant.from(timestamp).toZonedDateTimeISO('America/New_York').toPlainDate().toString();
        } catch {
          throw failure('Alpaca returned an invalid bar timestamp.', 'provider_data_invalid', 'bars');
        }
        bars.push({ sessionDate, providerTimestamp: timestamp, open, high, low, close });
      }
      const next = payload.next_page_token;
      if (next === null) {
        break;
      }
      if (typeof next !== 'string' || !next || seenTokens.has(next)) {
        throw failure('Alpaca returned an invalid or repeated bars page token.', 'provider_data_invalid', 'bars_pagination');
      }
      seenTokens.add(next);
      token = next;
      if (page === MAX_PAGES - 1) {
        throw failure('Alpaca daily-bar pagination exceeded the bounded page limit; coverage is incomplete.', 'provider_data_invalid', 'bars_pagination');
      }
    }

    return {
      provider: this.name,
      symbol: request.symbol,
      exchange: request.exchange,
      mic: request.mic,
      currency: request.currency,
      timeZone: 'America/New_York',
      feed: 'sip',
      priceBasis: 'raw',
      adjustmentMode: 'none',
      securityIdentity: { scheme: 'ALPACA_ASSET_ID', value: identity.value, issuerName: identity.issuerName },
      bars,
    };
  }

  async getSplitEvents(request: DailyBarRequest): Promise<DailyCorporateAction[]> {
    this.requireSavedIdentity(request);
    if (request.sessions.length === 0) throw new TypeError('At least one expected trading session is required.');
    const end = request.corporateActionAsOfDate ?? request.sessions[request.sessions.length - 1]!.sessionDate;
    const seenTokens = new Set<string>();
    let token: string | null = null;
    const result: DailyCorporateAction[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL('/v1/corporate-actions', MARKET_DATA_BASE);
      url.searchParams.set('symbols', request.symbol);
      url.searchParams.set('types', 'forward_split,reverse_split,unit_split');
      url.searchParams.set('region', 'us');
      // Alpaca filters by process_date. Read the supported history so an action
      // processed before the checked session can still protect raw-price alignment.
      url.searchParams.set('start', '1970-01-01');
      url.searchParams.set('end', end);
      url.searchParams.set('data_quality', 'complete');
      url.searchParams.set('limit', String(MAX_CORPORATE_ACTIONS));
      url.searchParams.set('sort', 'asc');
      if (token) url.searchParams.set('page_token', token);
      const payload = await this.getJson(url, 'corporate_actions');
      const corporateActions = object(payload.corporate_actions);
      if (!corporateActions || !Object.hasOwn(payload, 'next_page_token')) {
        throw failure('Alpaca corporate actions did not match the response schema.', 'provider_data_invalid', 'corporate_actions');
      }
      for (const [group, value] of Object.entries(corporateActions)) {
        if (!Array.isArray(value)) {
          throw failure('Alpaca corporate actions contained a malformed action group.', 'provider_data_invalid', 'corporate_actions');
        }
        if (group !== 'forward_splits' && group !== 'reverse_splits' && group !== 'unit_splits') continue;
        for (const raw of value) result.push(this.parseSplit(raw, group, request));
      }
      const next = payload.next_page_token;
      if (next === null) {
        break;
      }
      if (typeof next !== 'string' || !next || seenTokens.has(next)) {
        throw failure('Alpaca returned an invalid or repeated corporate-action page token.', 'provider_data_invalid', 'corporate_actions_pagination');
      }
      seenTokens.add(next);
      token = next;
      if (page === MAX_PAGES - 1) {
        throw failure('Alpaca corporate-action pagination exceeded the bounded page limit; split coverage is incomplete.', 'provider_data_invalid', 'corporate_actions_pagination');
      }
    }
    return result;
  }

  private parseSplit(raw: unknown, group: string, request: DailyBarRequest): DailyCorporateAction {
    const action = object(raw);
    const id = text(action?.id);
    const symbol = text(action?.symbol) ?? text(action?.old_symbol);
    const processDate = text(action?.process_date);
    const effectiveDate = text(action?.ex_date) ?? text(action?.effective_date);
    const oldRate = positiveDecimal(action?.old_rate);
    const newRate = positiveDecimal(action?.new_rate);
    const cusip = text(action?.cusip) ?? text(action?.old_cusip);
    const newCusip = text(action?.new_cusip);
    const saved = request.savedSecurityIdentity;
    const providerIsin = text(action?.isin) ?? text(action?.old_isin);
    if (!id || !symbol || symbol.toUpperCase() !== request.symbol.toUpperCase() ||
        !validDate(processDate) || !validDate(effectiveDate) || !oldRate || !newRate || !cusip ||
        (group !== 'forward_splits' && !newCusip) ||
        (saved?.type === 'ISIN' && providerIsin && providerIsin.toUpperCase() !== saved.value.toUpperCase())) {
      throw failure('Alpaca returned an incomplete split event or one for a different saved listing.', 'provider_data_invalid', 'corporate_actions');
    }
    const ratio = String(Number(newRate) / Number(oldRate));
    if (!Number.isFinite(Number(ratio)) || Number(ratio) <= 0) {
      throw failure('Alpaca returned an invalid split ratio.', 'provider_data_invalid', 'corporate_actions');
    }
    return { effectiveDate, description: `${group} ${oldRate}:${newRate} (${id})`, ratio };
  }
}
