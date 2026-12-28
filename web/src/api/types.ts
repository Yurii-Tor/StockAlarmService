/** Response shapes from the Worker API. Mirrors worker/src/app types. */

export type QuoteFreshness = 'realtime' | 'delayed' | 'stale' | 'unavailable';

export interface SearchResult {
  /** `provider:symbol`. No stored row exists until the user saves. */
  instrumentRef: string;
  symbol: string;
  displayName: string;
  assetType: string;
  exchange: string | null;
  mic: string | null;
  currency: string | null;
  isin: string | null;
  figi: string | null;
  isMonitorable: boolean;
  /** False when the directory has no venue/currency for this symbol. */
  metadataKnown: boolean;
  disambiguationLabel: string;
  isAmbiguousSymbol: boolean;
  primaryLine: string;
  secondaryLine: string;
}

export interface SearchResponse {
  results: SearchResult[];
  requiresDisambiguation: boolean;
}

export interface Quote {
  instrumentRef: string;
  price: string | null;
  currency: string | null;
  quoteAsOf: string | null;
  retrievedAt: string;
  delayMinutes: number;
  freshness: QuoteFreshness;
  ageSeconds: number | null;
  /** The server's verdict on whether the word "current" may be used (§B.2). */
  mayBeCalledCurrent: boolean;
  freshnessLabel: string;
  source: string;
  previousClose: string | null;
  dayOpen: string | null;
  dayHigh: string | null;
  dayLow: string | null;
  cached: boolean;
}

export interface InvestmentItemDraft {
  instrumentRef: string;
  symbol: string;
  name: string;
  assetType: string;
  exchange: string | null;
  mic: string | null;
  currency: string | null;
  isin: string | null;
  figi: string | null;
  createdAt: string;
  timezone: string;
  status: 'watching' | 'open';
  isMonitorable: boolean;
}

export interface LotDraft {
  boughtAt: string;
  entryPrice: string | null;
  entryPriceSource: 'latest_quote' | 'manual';
  quoteAsOf: string | null;
  currency: string | null;
  fees: string;
  quantity: null;
  brokerName: string | null;
}

export interface DraftResponse {
  investmentItemDraft: InvestmentItemDraft;
  lotDraft: LotDraft | null;
  quote: Quote;
  defaultReviewPlan: { mode: string; channels: string[] };
  requiredFields: string[];
}

export interface Me {
  user: { id: string; email: string; name: string | null };
  settings: {
    defaultTimezone: string;
    defaultNewItemStatus: string;
    defaultReviewChannels: string[];
    defaultPriceAlertChannels: string[];
    defaultPreReviewChannels: string[];
    prefillEntryPriceFromLatestQuote: boolean;
    lockScreenPrivacy: string;
    quietHours: {
      enabled: boolean;
      startLocalTime: string | null;
      endLocalTime: string | null;
      applyToEmail: boolean;
    };
    overdueDigestMode: string;
  } | null;
}

export interface AppNotification {
  id: string;
  eventId: string;
  occurrenceId: string;
  itemId: string;
  title: string;
  body: string;
  deepLink: string;
  readAt: number | null;
  createdAt: number;
  pushState: string | null;
  pushErrorCode: string | null;
  pushErrorSummary: string | null;
}

export interface NotificationCursor {
  createdAt: number;
  id: string;
}

export interface ItemSummary {
  id: string;
  symbol: string;
  displayName: string;
  assetType: string;
  exchange: string | null;
  currency: string;
  status: string;
  timezone: string;
  createdAt: number;
  instrumentRef: string | null;
  /** Per-currency only. Totals are never summed across items (FR-053). */
  totalQuantity: string | null;
  totalFees: string | null;
  averageEntryPrice: string | null;
  lotCount: number;
  hasThesis: boolean;
}

export interface ItemLot {
  id: string;
  boughtAt: number;
  quantity: string;
  entryPrice: string;
  currency: string;
  fees: string;
  brokerName: string | null;
  entryPriceSource: 'manual' | 'latest_quote';
  entryPriceQuoteAsOf: number | null;
}

export interface ItemDetail extends ItemSummary {
  lots: ItemLot[];
  thesis: { currentVersionId: string; currentVersionNo: number; body: string; versionCount: number } | null;
}

export interface CreateItemBody {
  instrumentRef?: string;
  manual?: {
    symbol: string;
    displayName: string;
    assetType: string;
    currency: string;
    exchange?: string | null;
  };
  intent: 'watching' | 'open';
  timezone?: string;
  lot?: {
    quantity: string;
    entryPrice: string;
    fees?: string;
    boughtAt?: number;
    brokerName?: string | null;
    entryPriceSource?: 'manual' | 'latest_quote';
    quoteAsOf?: number | null;
  };
  thesis?: { body: string; templateId?: string | null };
}

/** 422 body from the API: which field failed and why. */
export interface FieldError {
  field: string;
  message: string;
}

export interface AuthMethods {
  magicLink: { available: boolean; transport: string; transportConfigured: boolean };
  google: { available: boolean };
  apple: { available: boolean; reason?: string };
}

export interface ReviewReminder {
  id: string;
  itemId: string;
  symbol: string;
  displayName: string;
  versionId: string;
  versionNo: number;
  scheduledAt: number;
  localDateTime: string;
  resolvedLocalDateTime: string;
  timezone: string;
  channels: string[] | null;
  state: 'scheduled' | 'due' | 'reviewed' | 'cancelled';
  revision: number;
  createdAt?: number;
}

export interface EmailDelivery {
  id: string;
  state: string;
  attemptCount: number;
  nextAttemptAt: number | null;
  acceptedAt: number | null;
  errorCode: string | null;
  errorSummary: string | null;
}

export interface ReviewEvent {
  id: string;
  reminderId: string;
  itemId: string;
  symbol: string;
  displayName: string;
  versionId: string;
  versionNo: number;
  strategySnapshot: string;
  scheduledAt: number;
  firedAt: number;
  localDateTime: string;
  resolvedLocalDateTime: string;
  timezone: string;
  state: 'due' | 'reviewed';
  note: string | null;
  reviewedAt: number | null;
  followUpReminderId: string | null;
  deliveries: EmailDelivery[];
}

export interface ReviewPlanInput {
  localDateTime: string;
  timezone: string;
  versionId: string;
  channels: string[] | null;
}

export interface PriceRule {
  id: string;
  itemId: string;
  symbol: string;
  displayName: string;
  exchange: string;
  mic: string;
  currency: string;
  direction: 'upper' | 'lower';
  threshold: string;
  versionId: string;
  versionNo: number;
  channels: string[] | null;
  state: 'active' | 'blocked' | 'disabled' | 'triggered' | 'paused';
  simulation: boolean;
  revision: number;
  activatedAt: number;
  firstSessionDate: string;
  lastCheckedSessionDate: string | null;
  processedThroughSessionDate?: string | null;
  gapFrom: string | null;
  blockedReason: string | null;
  provider: string;
  activeProvider: string | null;
  providerWorkStatus: 'active' | 'blocked' | null;
  providerNextCheckAt: number | null;
  providerErrorCode: string | null;
  providerErrorSummary: string | null;
}

export interface PriceEvent {
  id: string;
  itemId?: string;
  ruleId: string;
  ruleRevision: number;
  sessionDate: string;
  direction: 'upper' | 'lower';
  threshold: string;
  observedOpen: string;
  observedHigh: string;
  observedLow: string;
  observedClose: string;
  currency: string;
  timeZone: string;
  sessionOpenAt: number;
  sessionCloseAt: number;
  provider: string;
  providerFeed: string;
  priceBasis: string;
  providerIdentityScheme: string | null;
  providerIdentityValue: string | null;
  providerSymbol: string;
  exchange: string;
  mic: string;
  providerTimestamp: string;
  fetchedAt: number;
  adjustmentMode: string;
  versionId: string;
  versionNo: number;
  strategySnapshot: string;
  gapBefore: boolean | number;
  simulation: boolean | number;
  createdAt: number;
  deliveries: EmailDelivery[];
}

export interface PriceGap {
  sessionDate: string;
  attemptCount: number;
  state: 'retrying' | 'unrecoverable' | 'resolved';
  reason: string;
  lastAttemptAt: number;
}

export interface PriceRulesResponse {
  supported: boolean;
  unsupportedReason: string | null;
  rules: PriceRule[];
  events: PriceEvent[];
  gaps: PriceGap[];
  listing: { symbol: string | null; displayName: string; exchange: string | null; mic: string | null; currency: string | null };
  provider: string;
  fallbackProvider: string | null;
  fallbackBlockedReason: string | null;
  simulation: boolean;
  blockedReason: string | null;
  calendar: { timeZone: string; regularSession: string; firstEligibleSession: string | null; source: string; supportedFrom: string; supportedThrough: string };
}

export interface PriceRuleInput {
  direction: 'upper' | 'lower';
  threshold: string;
  currency: string;
  versionId: string;
  channels: string[] | null;
}

export interface EmailPreference {
  enabled: boolean;
  email: string;
  emailVerified: boolean;
}
