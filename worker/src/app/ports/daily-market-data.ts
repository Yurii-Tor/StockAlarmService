import type { USRegularSession } from '../../domain/price-events/us-equity-calendar';

/**
 * Alpaca labels the observed Apple asset as “Apple Inc. Common Stock”, while
 * the saved catalog issuer is “APPLE INC”. Remove only that trailing listing
 * descriptor; company and class differences remain significant.
 */
export function alpacaIssuerNameKey(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+common stock$/, '').trim().replace(/\s+/g, ' ');
}

export function alpacaIssuerMatchesSavedListing(providerName: string, savedName: string): boolean {
  return alpacaIssuerNameKey(providerName) === alpacaIssuerNameKey(savedName);
}

export interface DailyBarRequest {
  symbol: string;
  exchange: string;
  mic: string;
  currency: string;
  /** New York date through which late-published corporate actions should be checked. */
  corporateActionAsOfDate?: string;
  /** Catalog identity and issuer label used to bind a saved security to provider metadata. */
  savedSecurityIdentity?: { type: 'ISIN' | 'FIGI'; value: string; issuerName: string } | null;
  sessions: readonly USRegularSession[];
}

export interface DailyProviderSecurityIdentity {
  scheme: 'CIK' | 'ALPACA_ASSET_ID' | 'TWELVE_DATA_LISTING';
  value: string;
  issuerName: string;
}

export interface DailyPriceBar {
  sessionDate: string;
  providerTimestamp: string;
  open: string;
  high: string;
  low: string;
  close: string;
}

export interface DailyPriceHistory {
  provider: string;
  symbol: string;
  exchange: string;
  mic: string;
  currency: string;
  timeZone: string;
  /** Provider-native feed selected for the returned bars (for example, SIP). */
  feed: string;
  /** This contract accepts only unadjusted provider prices. */
  priceBasis: 'raw';
  adjustmentMode: 'none';
  /** Stable issuer identity returned by the provider, when the feed exposes one. */
  securityIdentity?: DailyProviderSecurityIdentity | null;
  bars: DailyPriceBar[];
}

export interface DailyCorporateAction {
  effectiveDate: string;
  description: string;
  ratio: string;
}

export type DailyMarketDataFailureCategory =
  | 'provider_burst_limit'
  | 'provider_daily_quota'
  | 'provider_credentials_rejected'
  | 'provider_endpoint_entitlement'
  | 'provider_access_forbidden'
  | 'provider_transient'
  | 'provider_transport_failure'
  | 'provider_response_unreadable'
  | 'provider_response_rejected'
  | 'provider_data_invalid'
  | 'local_configuration'
  | 'local_validation'
  | 'provider_unavailable';

export class DailyMarketDataUnavailable extends Error {
  constructor(
    message: string,
    readonly retryable = true,
    readonly retryAfterMs: number | null = null,
    readonly providerQuota = false,
    readonly failureCategory: DailyMarketDataFailureCategory = 'provider_unavailable',
    readonly providerFunction: string | null = null,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = 'DailyMarketDataUnavailable';
  }
}

export interface DailyMarketDataProvider {
  readonly name: string;
  getDailyBars(request: DailyBarRequest): Promise<DailyPriceHistory>;
  getSplitEvents(request: DailyBarRequest): Promise<DailyCorporateAction[]>;
}
