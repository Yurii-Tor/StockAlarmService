import type { Env } from '../env';
import {
  ALPHA_RESPONSE_REJECTED_BLOCK_REASON,
  isRecoverableAlphaSplitsResponseRejection,
} from '../../../packages/shared/src/index';
import { createMailer, MailerError } from '../adapters/email/mailer';
import { sendOneSignalPush } from '../adapters/push/onesignal';
import { SystemClock } from '../adapters/time/system-clock';
import { AlphaVantageDailyProvider, type AlphaVantageRequestTiming } from '../adapters/marketdata/alpha-vantage-daily';
import { AlpacaDailyMarketDataProvider } from '../adapters/marketdata/alpaca-daily';
import { Temporal } from '@js-temporal/polyfill';
import {
  type DailyMarketDataProvider,
  type DailyPriceBar,
  type DailyCorporateAction,
  type DailyPriceHistory,
  type DailyMarketDataFailureCategory,
  type DailyBarRequest,
  DailyMarketDataUnavailable,
  alpacaIssuerMatchesSavedListing,
} from '../app/ports/daily-market-data';
import { FakeDailyMarketDataProvider, selectDailyMarketDataProvider, type DailyProviderSelection } from '../adapters/marketdata/daily';
import { comparePriceDecimals, dailyConditionMatches, parsePositivePrice } from '../domain/price-events/threshold';
import {
  firstEligibleSession,
  latestPublishedSession,
  nextTradingSessionAfter,
  priceCheckAt,
  sessionsFrom,
  US_EQUITY_TIME_ZONE,
  type USRegularSession,
} from '../domain/price-events/us-equity-calendar';

const BATCH_LIMIT = 20;
const SENDING_LEASE_MS = 5 * 60 * 1000;
const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const RECOVERY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const PRICE_RETRY_DELAYS_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
const PRICE_WORK_LIMIT = 2;
const PRICE_WINDOW_LIMIT = 30;
const PRICE_FETCH_LEASE_MS = 2 * 60_000;
const PRICE_PROVIDER_COOLDOWN_KEY = 'alpha_vantage_next_permitted_at';
const ALPACA_PROVIDER_COOLDOWN_KEY = 'alpaca_next_permitted_at';
const TWELVE_DATA_PROVIDER_COOLDOWN_KEY = 'twelve_data_next_permitted_at';
const FINNHUB_PROVIDER_COOLDOWN_KEY = 'finnhub_next_permitted_at';
const PROVIDER_UNAVAILABLE_PREFIX = 'daily_provider_unavailable_';
const PROVIDER_RETRY_STATE_PREFIX = 'daily_provider_retry_v1:';
const RULE_BLOCK_CAUSE_PREFIX = 'daily_rule_block_cause_v1:';
const PRICE_QUOTA_DEFAULT_COOLDOWN_MS = 24 * 60 * 60_000;
const DAILY_PROVIDER_NAMES = ['alpha-vantage', 'alpaca', 'twelvedata', 'finnhub', 'fake'] as const;
const ALPHA_REQUEST_RESERVATIONS_KEY = 'price_request_reservations_alpha-vantage';
const ALPACA_REQUEST_RESERVATIONS_KEY = 'price_request_reservations_alpaca';
const TWELVE_DATA_REQUEST_RESERVATIONS_KEY = 'price_request_reservations_twelvedata';
const FINNHUB_REQUEST_RESERVATIONS_KEY = 'price_request_reservations_finnhub';
const PROVIDER_REQUEST_RESERVATION_KEYS: Record<string, string> = {
  'alpha-vantage': ALPHA_REQUEST_RESERVATIONS_KEY,
  fake: ALPHA_REQUEST_RESERVATIONS_KEY,
  alpaca: ALPACA_REQUEST_RESERVATIONS_KEY,
  twelvedata: TWELVE_DATA_REQUEST_RESERVATIONS_KEY,
  finnhub: FINNHUB_REQUEST_RESERVATIONS_KEY,
};
const PRICE_REQUESTS_PER_PROVIDER: Record<string, number> = { 'alpha-vantage': 3, alpaca: 7, twelvedata: 2, finnhub: 2 };
const PRICE_APP_MINUTE_REQUEST_LIMITS: Record<string, number> = { 'alpha-vantage': 5, alpaca: 10, twelvedata: 10, finnhub: 10 };
const PRICE_APP_ROLLING_DAY_REQUEST_LIMITS: Record<string, number> = { 'alpha-vantage': 18, alpaca: 18, twelvedata: 18, finnhub: 18 };
const ALPHA_KEY_OR_ENTITLEMENT_FAILURE = 'Alpha Vantage rejected the configured key or endpoint entitlement.';
const RECOVERABLE_ALPHA_FAILURES = new Set<DailyMarketDataFailureCategory>([
  'provider_credentials_rejected',
  'provider_endpoint_entitlement',
  'provider_response_rejected',
]);
const SAFE_ALPHA_FUNCTIONS = new Set(['SPLITS', 'OVERVIEW', 'TIME_SERIES_DAILY']);
const SAFE_ALPACA_FUNCTIONS = new Set(['assets', 'bars', 'corporate_actions', 'bars_pagination', 'corporate_actions_pagination']);
const PROVIDER_FALLBACK_FAILURES = new Set<DailyMarketDataFailureCategory>([
  'provider_burst_limit', 'provider_daily_quota', 'provider_credentials_rejected',
  'provider_endpoint_entitlement', 'provider_access_forbidden', 'provider_response_rejected',
  'provider_response_unreadable', 'provider_transient', 'provider_transport_failure',
]);

function safeProviderFailureDiagnostic(provider: string, failure: DailyMarketDataUnavailable): {
  provider: string;
  code: DailyMarketDataFailureCategory;
  summary: string;
  providerFunction: string;
  httpStatus: number | null;
} {
  const functionSet = provider === 'alpha-vantage' ? SAFE_ALPHA_FUNCTIONS
    : provider === 'alpaca' ? SAFE_ALPACA_FUNCTIONS
      : provider === 'twelvedata' ? new Set(['time_series', 'splits'])
        : provider === 'finnhub' ? new Set(['stock_candle', 'stock_split']) : new Set<string>();
  const providerFunction = failure.providerFunction && functionSet.has(failure.providerFunction)
    ? failure.providerFunction
    : 'unknown';
  const httpStatus = Number.isInteger(failure.httpStatus) && failure.httpStatus! >= 100 && failure.httpStatus! <= 599
    ? failure.httpStatus!
    : null;
  const code = failure.failureCategory;
  return {
    provider,
    code,
    summary: `Daily price source failure: provider=${provider}; category=${code}; function=${providerFunction}; http_status=${httpStatus ?? 'unknown'}.`,
    providerFunction,
    httpStatus,
  };
}

interface PriceRequestReservation {
  at: number;
  count: number;
}

interface CapturedAlpacaReplayFixture {
  accounting: {
    rawResponseBodiesRetained: boolean;
    credentialsRetained: boolean;
    authHeadersRetained: boolean;
    opaqueTokensRetained: boolean;
  };
  asset: { status: number; response: Record<string, unknown> };
  bars: {
    paginationComplete: boolean;
    requestCoverage: { start: string; end: string; feed: string; adjustment: string; timeframe: string; currency: string };
    pages: Array<{ status: number; response: Record<string, unknown> }>;
  };
  corporateActions: {
    paginationComplete: boolean;
    requestCoverage: { processDateStart: string; processDateEnd: string; types: string[]; region: string; dataQuality: string };
    pages: Array<{ status: number; response: Record<string, unknown> }>;
  };
}

interface DeferredAlphaQuotaGate {
  started: Promise<void>;
  response: Promise<void>;
  signalStarted: () => void;
  releaseResponse: () => void;
}

function createDeferredAlphaQuotaGate(): DeferredAlphaQuotaGate {
  let signalStarted!: () => void;
  let releaseResponse!: () => void;
  return {
    started: new Promise<void>((resolve) => { signalStarted = resolve; }),
    response: new Promise<void>((resolve) => { releaseResponse = resolve; }),
    signalStarted: () => signalStarted(),
    releaseResponse: () => releaseResponse(),
  };
}

function createSyntheticAlphaRequestTiming(): AlphaVantageRequestTiming {
  let currentTime = Date.now();
  return {
    now: () => currentTime,
    wait: async (milliseconds) => { currentTime += milliseconds; },
    timeoutSignal: () => new AbortController().signal,
  };
}

function isPriceRequestReservation(value: unknown): value is PriceRequestReservation {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return Number.isSafeInteger(entry.at) && Number.isSafeInteger(entry.count) &&
    (entry.count as number) > 0;
}

function requestBudgetRetryAt(
  reservations: PriceRequestReservation[],
  provider: string,
  now: number,
  requests: number,
): number | null {
  const availableAt = (windowMs: number, limit: number): number | null => {
    const window = reservations.filter((entry) => entry.at > now - windowMs);
    let used = window.reduce((sum, entry) => sum + entry.count, 0);
    if (used + requests <= limit) return null;
    for (const entry of window) {
      used -= entry.count;
      if (used + requests <= limit) return entry.at + windowMs + 1_000;
    }
    return now + windowMs + 1_000;
  };
  const minuteRetry = availableAt(60_000, PRICE_APP_MINUTE_REQUEST_LIMITS[provider] ?? 5);
  const dayRetry = availableAt(24 * 60 * 60_000, PRICE_APP_ROLLING_DAY_REQUEST_LIMITS[provider] ?? 18);
  return minuteRetry !== null || dayRetry !== null ? Math.max(minuteRetry ?? 0, dayRetry ?? 0) : null;
}

function normalizedIssuerName(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

type SupportedChannel = 'push' | 'in_app' | 'email';
type ChannelSelection = SupportedChannel[] | null;

interface ReminderInput {
  ownerId: string;
  itemId: string;
  symbol: string;
  displayName: string;
  versionId: string;
  versionNo: number;
  strategySnapshot: string;
  scheduledAt: number;
  localDateTime: string;
  resolvedLocalDateTime: string;
  timezone: string;
  channels: ChannelSelection;
  requestId: string;
  now: number;
}

interface ReminderRow {
  id: string;
  owner_id: string;
  item_id: string;
  symbol: string;
  display_name: string;
  version_id: string;
  version_no: number;
  strategy_snapshot: string;
  scheduled_at: number;
  local_date_time: string;
  resolved_local_date_time: string;
  timezone: string;
  channels_json: string | null;
  state: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface DueAccountRow {
  item_id: string;
  owner_id: string;
  symbol: string;
  display_name: string;
  deleted_at: number | null;
  email: string;
  email_verified: number | boolean;
  default_review_channels: string | null;
}

interface PriceAccountRow {
  account_status: string;
  item_id: string;
  owner_id: string;
  symbol: string;
  display_name: string;
  deleted_at: number | null;
  email: string;
  email_verified: number | boolean;
  default_price_alert_channels: string | null;
}

interface DeliveryRow {
  id: string;
  owner_id: string;
  item_id: string;
  occurrence_id: string;
  recipient: string | null;
  payload_json: string | null;
  idempotency_key: string;
  state: string;
  attempt_count: number;
  first_attempt_at: number | null;
  next_attempt_at: number | null;
  sending_started_at: number | null;
  recovery_at: number | null;
  accepted_at: number | null;
}

interface PushDeliveryRow {
  id: string;
  event_id: string;
  occurrence_id: string;
  source_type: 'review' | 'price';
  owner_id: string;
  item_id: string;
  title: string;
  body: string;
  deep_link: string;
  idempotency_key: string;
  state: string;
  attempt_count: number;
  first_attempt_at: number | null;
  next_attempt_at: number | null;
  recovery_at: number | null;
  created_at: number;
}

interface PriceRuleRow {
  id: string;
  owner_id: string;
  item_id: string;
  listing_key: string;
  data_provider: string;
  symbol: string;
  display_name: string;
  exchange: string;
  mic: string;
  currency: string;
  security_identity_type: 'ISIN' | 'FIGI' | null;
  security_identity_value: string | null;
  expected_issuer_name: string | null;
  direction: 'upper' | 'lower';
  threshold: string;
  version_id: string;
  version_no: number;
  strategy_snapshot: string;
  channels_json: string | null;
  state: 'active' | 'blocked' | 'disabled' | 'triggered' | 'paused';
  simulation: number;
  revision: number;
  activated_at: number;
  first_session_date: string;
  last_checked_session_date: string | null;
  processed_through_session_date: string | null;
  gap_from: string | null;
  blocked_reason: string | null;
  created_at: number;
  updated_at: number;
}

interface PriceListingWorkRow {
  listing_key: string;
  data_provider: string;
  symbol: string;
  exchange: string;
  mic: string;
  currency: string;
  security_identity_type: 'ISIN' | 'FIGI' | null;
  security_identity_value: string | null;
  expected_issuer_name: string | null;
  provider_identity_value: string | null;
  next_check_at: number | null;
  claim_token: string | null;
  claim_until: number | null;
  status: 'active' | 'blocked';
  error_code: string | null;
  error_summary: string | null;
  retry_count: number;
  updated_at: number;
}

interface PriceGapRow {
  attempt_count: number;
}

interface EmailPayload {
  to: string;
  subject: string;
  text: string;
}

class DispatcherError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(status: number, value: unknown): Response {
  return Response.json(value, { status });
}

function cursorRows<T>(cursor: SqlStorageCursor<Record<string, SqlStorageValue>>): T[] {
  return cursor.toArray() as T[];
}

function safeChannels(value: string | null): SupportedChannel[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((channel): channel is SupportedChannel =>
      channel === 'push' || channel === 'in_app' || channel === 'email',
    );
  } catch {
    return [];
  }
}

async function sha256(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (part) => part.toString(16).padStart(2, '0')).join('');
}

/**
 * One stable, SQLite-backed scheduler for this deployment. D1 remains the
 * source for accounts/items/thesis; this object owns reminder execution,
 * snapshots, events, inbox rows, retries, and tombstones.
 */
export class DispatcherDO implements DurableObject {
  private readonly ready: Promise<void>;
  private readonly clock = new SystemClock();
  private failNextWrite = false;
  private failNextEmailPermanently = 0;
  private dailyProviderOverride: DailyMarketDataProvider | null = null;
  private dailyProviderSelectionOverride: DailyProviderSelection | null = null;
  private testPriceOwnerIdOverride: string | null = null;
  private testAlphaQuotaGate: DeferredAlphaQuotaGate | null = null;
  private testAlphaProviderRequests = 0;
  private testAlphaHttpRequests = 0;
  private testAlpacaProviderRequests = 0;
  private testAlpacaHttpRequests = 0;
  private testAlpacaEvaluations = 0;
  private testTwelveDataProviderRequests = 0;
  private testFinnhubProviderRequests = 0;
  private testProviderCallOrder: string[] = [];
  private testSuppressPriceWorkUntil: number | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {
    this.ready = state.blockConcurrencyWhile(async () => this.initialize());
  }

  private async initialize(): Promise<void> {
    const sql = this.state.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS dispatcher_schema_migrations (' +
        'version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)',
    );
    const versions = cursorRows<{ version: number }>(
      sql.exec('SELECT version FROM dispatcher_schema_migrations'),
    );
    const applied = new Set(versions.map((row) => row.version));

    if (!applied.has(1)) {
      sql.exec(
        'CREATE TABLE IF NOT EXISTS scheduler_items (' +
          'item_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, state TEXT NOT NULL, ' +
          'revision INTEGER NOT NULL DEFAULT 1, deleted_at INTEGER, updated_at INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS review_reminders (' +
          'id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, item_id TEXT NOT NULL, ' +
          'symbol TEXT NOT NULL, display_name TEXT NOT NULL, version_id TEXT NOT NULL, ' +
          'version_no INTEGER NOT NULL, strategy_snapshot TEXT NOT NULL, scheduled_at INTEGER NOT NULL, ' +
          'local_date_time TEXT NOT NULL, resolved_local_date_time TEXT NOT NULL, timezone TEXT NOT NULL, ' +
          'channels_json TEXT, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, ' +
          'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ' +
          'CHECK (channels_json IS NULL OR json_valid(channels_json)), ' +
          "CHECK (state IN ('scheduled','due','reviewed','cancelled')));" +
        'CREATE INDEX IF NOT EXISTS ix_review_reminders_due ON review_reminders(state, scheduled_at);' +
        'CREATE INDEX IF NOT EXISTS ix_review_reminders_item ON review_reminders(owner_id, item_id, created_at);' +
        'CREATE TABLE IF NOT EXISTS review_occurrences (' +
          'id TEXT PRIMARY KEY, reminder_id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, item_id TEXT NOT NULL, ' +
          'symbol TEXT NOT NULL, display_name TEXT NOT NULL, version_id TEXT NOT NULL, version_no INTEGER NOT NULL, ' +
          'strategy_snapshot TEXT NOT NULL, scheduled_at INTEGER NOT NULL, fired_at INTEGER NOT NULL, ' +
          'local_date_time TEXT NOT NULL, resolved_local_date_time TEXT NOT NULL, timezone TEXT NOT NULL, ' +
          'state TEXT NOT NULL, notification_event_id TEXT, note TEXT, reviewed_at INTEGER, ' +
          'follow_up_reminder_id TEXT, created_at INTEGER NOT NULL, ' +
          "CHECK (state IN ('due','reviewed')));" +
        'CREATE INDEX IF NOT EXISTS ix_review_occurrences_item ON review_occurrences(owner_id, item_id, created_at);' +
        'CREATE TABLE IF NOT EXISTS notification_events (' +
          'id TEXT PRIMARY KEY, occurrence_id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, item_id TEXT NOT NULL, ' +
          'channels_json TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS inbox_items (' +
          'id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, occurrence_id TEXT NOT NULL, owner_id TEXT NOT NULL, ' +
          'item_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, deep_link TEXT NOT NULL, ' +
          'read_at INTEGER, created_at INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS email_deliveries (' +
          'id TEXT PRIMARY KEY, event_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, owner_id TEXT NOT NULL, ' +
          'item_id TEXT NOT NULL, recipient TEXT, payload_json TEXT, idempotency_key TEXT NOT NULL UNIQUE, ' +
          'state TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, first_attempt_at INTEGER, ' +
          'last_attempt_at INTEGER, next_attempt_at INTEGER, sending_started_at INTEGER, recovery_at INTEGER, ' +
          'accepted_at INTEGER, provider_message_id TEXT, error_code TEXT, error_summary TEXT, created_at INTEGER NOT NULL);' +
        'CREATE INDEX IF NOT EXISTS ix_email_deliveries_due ON email_deliveries(state, next_attempt_at, recovery_at);' +
        'CREATE TABLE IF NOT EXISTS email_preferences (' +
          'owner_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS idempotency_requests (' +
          'owner_id TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, ' +
          'response_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(owner_id, request_id));' +
        'CREATE TABLE IF NOT EXISTS dispatcher_meta (' +
          'key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
        'INSERT OR IGNORE INTO dispatcher_schema_migrations(version, applied_at) VALUES (1, 0);',
      );
    }

    // One review can have the original delivery and a user-requested manual
    // retry. Keep provider idempotency unique per delivery while allowing
    // several delivery records for one occurrence. Rebuild transactionally
    // so an interruption leaves the prior table intact.
    if (!applied.has(2)) {
      this.state.storage.transactionSync(() => {
        sql.exec(
          'CREATE TABLE email_deliveries_v2 (' +
            'id TEXT PRIMARY KEY, event_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, owner_id TEXT NOT NULL, ' +
            'item_id TEXT NOT NULL, recipient TEXT, payload_json TEXT, idempotency_key TEXT NOT NULL UNIQUE, ' +
            'state TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, first_attempt_at INTEGER, ' +
            'last_attempt_at INTEGER, next_attempt_at INTEGER, sending_started_at INTEGER, recovery_at INTEGER, ' +
            'accepted_at INTEGER, provider_message_id TEXT, error_code TEXT, error_summary TEXT, created_at INTEGER NOT NULL)'
        );
        sql.exec(
          'INSERT INTO email_deliveries_v2 SELECT id, event_id, occurrence_id, owner_id, item_id, recipient, ' +
            'payload_json, idempotency_key, state, attempt_count, first_attempt_at, last_attempt_at, next_attempt_at, ' +
            'sending_started_at, recovery_at, accepted_at, provider_message_id, error_code, error_summary, created_at ' +
            'FROM email_deliveries'
        );
        sql.exec('DROP INDEX IF EXISTS ix_email_deliveries_due');
        sql.exec('DROP TABLE email_deliveries');
        sql.exec('ALTER TABLE email_deliveries_v2 RENAME TO email_deliveries');
        sql.exec('CREATE INDEX ix_email_deliveries_due ON email_deliveries(state, next_attempt_at, recovery_at)');
        sql.exec('INSERT OR IGNORE INTO dispatcher_schema_migrations(version, applied_at) VALUES (2, 0)');
      });
    }

    if (!applied.has(3)) {
      this.state.storage.transactionSync(() => {
        sql.exec(
          'CREATE TABLE price_rules (' +
            'id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, item_id TEXT NOT NULL, listing_key TEXT NOT NULL, ' +
            'data_provider TEXT NOT NULL, symbol TEXT NOT NULL, display_name TEXT NOT NULL, exchange TEXT NOT NULL, ' +
            'mic TEXT NOT NULL, currency TEXT NOT NULL, direction TEXT NOT NULL, threshold TEXT NOT NULL, ' +
            'version_id TEXT NOT NULL, version_no INTEGER NOT NULL, strategy_snapshot TEXT NOT NULL, channels_json TEXT, ' +
            'state TEXT NOT NULL, simulation INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, ' +
            'activated_at INTEGER NOT NULL, first_session_date TEXT NOT NULL, last_checked_session_date TEXT, ' +
            'processed_through_session_date TEXT, gap_from TEXT, blocked_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ' +
            "CHECK (direction IN ('upper','lower')), " +
            "CHECK (state IN ('active','blocked','disabled','triggered','paused')), " +
            'CHECK (channels_json IS NULL OR json_valid(channels_json)))',
        );
        sql.exec('CREATE INDEX ix_price_rules_listing_state ON price_rules(listing_key, state, first_session_date)');
        sql.exec('CREATE INDEX ix_price_rules_owner_item ON price_rules(owner_id, item_id, created_at)');
        sql.exec(
          'CREATE TABLE price_rule_revisions (' +
            'rule_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_id TEXT NOT NULL, item_id TEXT NOT NULL, ' +
            'effective_at INTEGER NOT NULL, first_session_date TEXT NOT NULL, snapshot_json TEXT NOT NULL, ' +
            'created_at INTEGER NOT NULL, PRIMARY KEY(rule_id, revision))',
        );
        sql.exec(
          'CREATE TABLE price_listing_work (' +
            'listing_key TEXT PRIMARY KEY, data_provider TEXT NOT NULL, symbol TEXT NOT NULL, exchange TEXT NOT NULL, ' +
            'mic TEXT NOT NULL, currency TEXT NOT NULL, next_check_at INTEGER, claim_token TEXT, claim_until INTEGER, ' +
            'status TEXT NOT NULL, retry_count INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_summary TEXT, updated_at INTEGER NOT NULL, ' +
            "CHECK (status IN ('active','blocked')))",
        );
        sql.exec('CREATE INDEX ix_price_listing_work_due ON price_listing_work(status, next_check_at)');
        sql.exec(
          'CREATE TABLE price_observations (' +
            'id TEXT PRIMARY KEY, data_provider TEXT NOT NULL, listing_key TEXT NOT NULL, session_date TEXT NOT NULL, ' +
            'symbol TEXT NOT NULL, exchange TEXT NOT NULL, mic TEXT NOT NULL, currency TEXT NOT NULL, time_zone TEXT NOT NULL, ' +
            'session_open_at INTEGER NOT NULL, session_close_at INTEGER NOT NULL, provider_timestamp TEXT NOT NULL, ' +
            'fetched_at INTEGER NOT NULL, adjustment_mode TEXT NOT NULL, open TEXT NOT NULL, high TEXT NOT NULL, ' +
            'low TEXT NOT NULL, close TEXT NOT NULL, split_events_json TEXT NOT NULL, simulation INTEGER NOT NULL, ' +
            'UNIQUE(data_provider, listing_key, session_date))',
        );
        sql.exec('CREATE INDEX ix_price_observations_fetched ON price_observations(fetched_at)');
        sql.exec(
          'CREATE TABLE price_gaps (' +
            'listing_key TEXT NOT NULL, session_date TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, ' +
            'state TEXT NOT NULL, reason TEXT NOT NULL, first_seen_at INTEGER NOT NULL, last_attempt_at INTEGER NOT NULL, ' +
            "PRIMARY KEY(listing_key, session_date), CHECK (state IN ('retrying','unrecoverable','resolved')))",
        );
        sql.exec(
          'CREATE TABLE price_events (' +
            'id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, rule_revision INTEGER NOT NULL, session_date TEXT NOT NULL, ' +
            'owner_id TEXT NOT NULL, item_id TEXT NOT NULL, listing_key TEXT NOT NULL, direction TEXT NOT NULL, threshold TEXT NOT NULL, ' +
            'observed_open TEXT NOT NULL, observed_high TEXT NOT NULL, observed_low TEXT NOT NULL, observed_close TEXT NOT NULL, data_provider TEXT NOT NULL, ' +
            'provider_symbol TEXT NOT NULL, exchange TEXT NOT NULL, mic TEXT NOT NULL, currency TEXT NOT NULL, time_zone TEXT NOT NULL, ' +
            'session_open_at INTEGER NOT NULL, session_close_at INTEGER NOT NULL, provider_timestamp TEXT NOT NULL, fetched_at INTEGER NOT NULL, ' +
            'adjustment_mode TEXT NOT NULL, version_id TEXT NOT NULL, version_no INTEGER NOT NULL, strategy_snapshot TEXT NOT NULL, ' +
            'gap_before INTEGER NOT NULL DEFAULT 0, simulation INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, ' +
            'UNIQUE(rule_id, rule_revision))',
        );
        sql.exec('CREATE INDEX ix_price_events_owner_item ON price_events(owner_id, item_id, created_at)');
        sql.exec('INSERT INTO dispatcher_schema_migrations(version, applied_at) VALUES (3, 0)');
      });
    }

    if (!applied.has(4)) {
      this.state.storage.transactionSync(() => {
        sql.exec('ALTER TABLE price_rules ADD COLUMN security_identity_type TEXT');
        sql.exec('ALTER TABLE price_rules ADD COLUMN security_identity_value TEXT');
        sql.exec('ALTER TABLE price_rules ADD COLUMN expected_issuer_name TEXT');
        sql.exec('ALTER TABLE price_listing_work ADD COLUMN security_identity_type TEXT');
        sql.exec('ALTER TABLE price_listing_work ADD COLUMN security_identity_value TEXT');
        sql.exec('ALTER TABLE price_listing_work ADD COLUMN expected_issuer_name TEXT');
        sql.exec('ALTER TABLE price_listing_work ADD COLUMN provider_identity_value TEXT');
        sql.exec('ALTER TABLE price_events ADD COLUMN security_identity_type TEXT');
        sql.exec('ALTER TABLE price_events ADD COLUMN security_identity_value TEXT');
        sql.exec('ALTER TABLE price_events ADD COLUMN provider_identity_value TEXT');
        sql.exec(
          "UPDATE price_rules SET state = 'blocked', blocked_reason = 'Saved security identity must be revalidated against Alpha Vantage metadata before this rule can resume.' " +
            "WHERE data_provider = 'alpha-vantage' AND state = 'active'",
        );
        sql.exec(
          "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, claim_token = NULL, claim_until = NULL, " +
            "error_code = 'identity_revalidation', error_summary = 'Saved security identity must be revalidated before live work can resume.' " +
            "WHERE data_provider = 'alpha-vantage' AND status = 'active'",
        );
        sql.exec('INSERT INTO dispatcher_schema_migrations(version, applied_at) VALUES (4, 0)');
      });
    }

    if (!applied.has(5)) {
      this.state.storage.transactionSync(() => {
        sql.exec('CREATE TABLE price_provider_identities (' +
          'listing_key TEXT NOT NULL, data_provider TEXT NOT NULL, identity_scheme TEXT NOT NULL, identity_value TEXT NOT NULL, ' +
          'issuer_name TEXT NOT NULL, symbol TEXT NOT NULL, exchange TEXT NOT NULL, mic TEXT NOT NULL, currency TEXT NOT NULL, ' +
          'verified_at INTEGER NOT NULL, PRIMARY KEY(listing_key, data_provider))');
        sql.exec('ALTER TABLE price_observations ADD COLUMN provider_feed TEXT NOT NULL DEFAULT \'unknown\'');
        sql.exec('ALTER TABLE price_observations ADD COLUMN price_basis TEXT NOT NULL DEFAULT \'raw\'');
        sql.exec('ALTER TABLE price_observations ADD COLUMN provider_identity_scheme TEXT');
        sql.exec('ALTER TABLE price_observations ADD COLUMN provider_identity_value TEXT');
        sql.exec('ALTER TABLE price_events ADD COLUMN provider_feed TEXT NOT NULL DEFAULT \'unknown\'');
        sql.exec('ALTER TABLE price_events ADD COLUMN price_basis TEXT NOT NULL DEFAULT \'raw\'');
        sql.exec('ALTER TABLE price_events ADD COLUMN provider_identity_scheme TEXT');
        sql.exec(
          'INSERT OR IGNORE INTO price_provider_identities(listing_key, data_provider, identity_scheme, identity_value, issuer_name, ' +
            'symbol, exchange, mic, currency, verified_at) ' +
            "SELECT listing_key, 'alpha-vantage', 'CIK', provider_identity_value, expected_issuer_name, symbol, exchange, mic, currency, updated_at " +
            'FROM price_listing_work WHERE provider_identity_value IS NOT NULL AND expected_issuer_name IS NOT NULL',
        );
        sql.exec(
          "INSERT OR IGNORE INTO dispatcher_meta(key, value) SELECT 'price_request_reservations_alpha-vantage', value " +
            "FROM dispatcher_meta WHERE key = 'price_request_reservations'",
        );
        // T006 rollback reads the legacy key. Keep the copied value there so a
        // forward deployment followed by rollback retains Alpha's app budget.
        sql.exec('INSERT INTO dispatcher_schema_migrations(version, applied_at) VALUES (5, 0)');
      });
    }

    if (!applied.has(6)) {
      this.state.storage.transactionSync(() => {
        sql.exec(
          'CREATE TABLE push_deliveries (' +
            'id TEXT PRIMARY KEY, event_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, source_type TEXT NOT NULL, ' +
            'owner_id TEXT NOT NULL, item_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, deep_link TEXT NOT NULL, ' +
            'idempotency_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, ' +
            'first_attempt_at INTEGER, last_attempt_at INTEGER, next_attempt_at INTEGER, recovery_at INTEGER, ' +
            'accepted_at INTEGER, provider_message_id TEXT, error_code TEXT, error_summary TEXT, created_at INTEGER NOT NULL, ' +
            "CHECK (source_type IN ('review','price')), " +
            "CHECK (state IN ('pending','sending','accepted','captured_local','skipped','failed','manual_retry_required')))"
        );
        sql.exec('CREATE INDEX ix_push_deliveries_due ON push_deliveries(state, next_attempt_at, recovery_at)');
        sql.exec('INSERT INTO dispatcher_schema_migrations(version, applied_at) VALUES (6, 0)');
      });
    }

    if (!applied.has(7)) {
      await this.state.storage.transaction(async (txn) => {
        sql.exec(`CREATE TABLE price_monitor_incidents (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
          rule_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
          failures INTEGER NOT NULL DEFAULT 1, ready_at INTEGER, handled_at INTEGER, resolved_at INTEGER,
          CHECK (kind IN ('blocked','outage','gap'))
        );
        CREATE UNIQUE INDEX ix_price_monitor_open ON price_monitor_incidents(rule_id, revision) WHERE resolved_at IS NULL;
        CREATE INDEX ix_price_monitor_due ON price_monitor_incidents(ready_at) WHERE handled_at IS NULL;
        CREATE TRIGGER price_monitor_blocked AFTER UPDATE OF state ON price_rules
        WHEN NEW.state = 'blocked' AND (OLD.state != 'blocked' OR OLD.revision != NEW.revision) BEGIN
          -- A delivered delay warning promised retries. A terminal block needs its own warning.
          UPDATE price_monitor_incidents SET resolved_at = NEW.updated_at
          WHERE rule_id = NEW.id AND revision = NEW.revision AND resolved_at IS NULL
            AND kind != 'blocked' AND handled_at IS NOT NULL;
          INSERT INTO price_monitor_incidents(rule_id, revision, kind, ready_at)
          VALUES (NEW.id, NEW.revision, 'blocked', NEW.updated_at)
          ON CONFLICT(rule_id, revision) WHERE resolved_at IS NULL
          DO UPDATE SET kind = 'blocked', ready_at = COALESCE(ready_at, excluded.ready_at);
        END;
        CREATE TRIGGER price_monitor_recovery AFTER UPDATE OF revision, last_checked_session_date ON price_rules
        WHEN NEW.revision != OLD.revision OR NEW.last_checked_session_date IS NOT OLD.last_checked_session_date BEGIN
          UPDATE price_monitor_incidents SET resolved_at = NEW.updated_at
          WHERE rule_id = OLD.id AND revision = OLD.revision AND resolved_at IS NULL;
        END;`);
        const backfill = sql.exec(`INSERT INTO price_monitor_incidents(rule_id, revision, kind, ready_at)
          SELECT id, revision, 'blocked', updated_at FROM price_rules WHERE state = 'blocked'`);
        sql.exec('INSERT INTO dispatcher_schema_migrations(version, applied_at) VALUES (7, 0)');
        if (backfill.rowsWritten) await this.reconcileAlarm(txn, this.clock.now());
      });
    }
  }

  private query<T>(sql: string, ...bindings: unknown[]): T[] {
    return cursorRows<T>(this.state.storage.sql.exec(sql, ...bindings));
  }

  private first<T>(sql: string, ...bindings: unknown[]): T | null {
    return this.query<T>(sql, ...bindings)[0] ?? null;
  }

  private async transaction<T>(
    work: (txn: DurableObjectTransaction) => Promise<T> | T,
    now = this.clock.now(),
  ): Promise<T> {
    return this.state.storage.transaction(async (txn) => {
      const result = await work(txn);
      await this.reconcileAlarm(txn, now);
      if (this.failNextWrite) {
        this.failNextWrite = false;
        throw new Error('Injected scheduler transaction failure');
      }
      return result;
    });
  }

  private async reconcileAlarm(txn: DurableObjectTransaction, now: number): Promise<void> {
    const nextNonPrice = this.first<{ at: number | null }>(
      'SELECT MIN(at) AS at FROM (' +
        "SELECT scheduled_at AS at FROM review_reminders WHERE state = 'scheduled' UNION ALL " +
        "SELECT next_attempt_at AS at FROM email_deliveries WHERE state = 'pending' AND next_attempt_at IS NOT NULL UNION ALL " +
        "SELECT recovery_at AS at FROM email_deliveries WHERE state = 'sending' AND recovery_at IS NOT NULL UNION ALL " +
        "SELECT next_attempt_at AS at FROM push_deliveries WHERE state = 'pending' AND next_attempt_at IS NOT NULL UNION ALL " +
        "SELECT recovery_at AS at FROM push_deliveries WHERE state = 'sending' AND recovery_at IS NOT NULL)",
    )?.at;
    const suppressTestPriceWork = this.env.DISPATCHER_TEST_MODE === 'true' &&
      this.testSuppressPriceWorkUntil !== null && this.testSuppressPriceWorkUntil > now;
    const activePriceWork = this.query<{ listing_key: string; data_provider: string; next_check_at: number }>(
      "SELECT listing_key, data_provider, next_check_at FROM price_listing_work WHERE status = 'active' AND next_check_at IS NOT NULL",
    ).filter((work) => !suppressTestPriceWork || work.next_check_at > now);
    const selection = this.currentDailyProvider();
    const priceDeadlines = activePriceWork.map((work) => {
      const primary = this.first<{ data_provider: string }>(
        "SELECT data_provider FROM price_rules WHERE listing_key = ? AND state = 'active' " +
          'ORDER BY first_session_date, created_at LIMIT 1',
        work.listing_key,
      )?.data_provider ?? work.data_provider;
      const choice = this.dailyProviderChoice(primary, selection, now, work.listing_key);
      return Math.max(work.next_check_at, choice.nextAllowedAt ?? 0);
    });
    const priceDeadline = priceDeadlines.length > 0 ? Math.min(...priceDeadlines) : null;
    const monitorDeadline = this.first<{ at: number | null }>(
      'SELECT MIN(ready_at) AS at FROM price_monitor_incidents WHERE handled_at IS NULL AND ready_at IS NOT NULL',
    )?.at;
    const deadlines = [nextNonPrice, priceDeadline, monitorDeadline].filter((value): value is number =>
      value !== null && value !== undefined,
    );
    const next = deadlines.length > 0 ? Math.min(...deadlines) : null;

    if (next === null || next === undefined) {
      await txn.deleteAlarm();
      return;
    }

    const recovery = this.first<{ value: string }>(
      "SELECT value FROM dispatcher_meta WHERE key = 'recovery_after'",
    );
    let target = Math.max(next, now + (next <= now ? 1000 : 0));
    const retryAfter = recovery?.value ? Number(recovery.value) : 0;
    if (target <= now + 1000 && retryAfter > now) target = retryAfter;
    await txn.setAlarm(target);
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    const action = new URL(request.url).pathname.replace(/^\/+/, '');
    if (action.startsWith('__test/')) return this.testAction(action.slice(7), request);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json(400, { detail: 'A JSON body is required.' });
    }

    try {
      switch (action) {
        case 'create-reminder':
          return json(200, { result: await this.createReminder(body as unknown as ReminderInput) });
        case 'list-item':
          return json(200, { result: this.listItem(String(body.ownerId), String(body.itemId)) });
        case 'get-reminder':
          return json(200, { result: this.getReminder(String(body.ownerId), String(body.reminderId)) });
        case 'update-reminder':
          return json(200, { result: await this.updateReminder(body) });
        case 'cancel-reminder':
          return json(200, { result: await this.cancelReminder(body) });
        case 'get-event':
          return json(200, { result: this.getEvent(String(body.ownerId), String(body.occurrenceId)) });
        case 'list-inbox':
          return json(200, { result: this.listInbox(
            String(body.ownerId),
            Number(body.limit),
            typeof body.beforeCreatedAt === 'number' && Number.isFinite(body.beforeCreatedAt) ? body.beforeCreatedAt : null,
            typeof body.beforeId === 'string' ? body.beforeId : null,
          ) });
        case 'mark-inbox-read':
          return json(200, { result: await this.markInboxRead(body) });
        case 'review-event':
          return json(200, { result: await this.reviewEvent(body) });
        case 'retry-email':
          return json(200, { result: await this.retryEmail(body) });
        case 'get-email-preference':
          return json(200, { result: this.getEmailPreference(String(body.ownerId)) });
        case 'set-email-preference':
          return json(200, { result: await this.setEmailPreference(body) });
        case 'delete-item':
          return json(200, { result: await this.deleteItem(body) });
        case 'create-price-rule':
          return json(200, { result: await this.createPriceRule(body) });
        case 'list-price-rules':
          return json(200, { result: this.listPriceRules(String(body.ownerId), String(body.itemId)) });
        case 'get-price-rule':
          return json(200, { result: this.getPriceRule(String(body.ownerId), String(body.ruleId)) });
        case 'get-daily-provider-status':
          return json(200, { result: this.publicDailyProviderStatus() });
        case 'update-price-rule':
          return json(200, { result: await this.updatePriceRule(body, false) });
        case 'disable-price-rule':
          return json(200, { result: await this.disablePriceRule(body) });
        case 'rearm-price-rule':
          return json(200, { result: await this.updatePriceRule(body, true) });
        case 'recover-blocked-price-rule':
          return json(200, { result: await this.recoverBlockedPriceRule(body) });
        case 'revalidate-daily-provider-denial':
          return json(200, { result: await this.revalidateDailyProviderDenial(body) });
        case 'get-price-event':
          return json(200, { result: this.getPriceEvent(String(body.ownerId), String(body.eventId)) });
        case 'retry-price-email':
          return json(200, { result: await this.retryEmail({ ...body, sourceType: 'price' }) });
        default:
          return json(404, { detail: 'Unknown scheduler operation.' });
      }
    } catch (error) {
      if (error instanceof DispatcherError) return json(error.status, { detail: error.message });
      console.error(JSON.stringify({ event: 'dispatcher_request_error', action }));
      return json(500, { detail: 'The scheduler could not complete this request.' });
    }
  }

  private async createReminder(input: ReminderInput): Promise<Record<string, unknown>> {
    if (!input.ownerId || !input.itemId || !input.requestId || !input.versionId) {
      throw new DispatcherError(400, 'Missing reminder identity.');
    }
    const hash = await sha256({
      itemId: input.itemId,
      versionId: input.versionId,
      scheduledAt: input.scheduledAt,
      localDateTime: input.localDateTime,
      timezone: input.timezone,
      channels: input.channels,
    });
    const id = crypto.randomUUID();

    return this.transaction(async (_txn) => {
      const prior = this.first<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_requests WHERE owner_id = ? AND request_id = ?',
        input.ownerId,
        input.requestId,
      );
      if (prior) {
        if (prior.request_hash !== hash) throw new DispatcherError(409, 'This request ID was used for a different reminder.');
        return JSON.parse(prior.response_json) as Record<string, unknown>;
      }

      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', input.itemId,
      );
      if (item && (item.owner_id !== input.ownerId || item.state === 'deleted')) {
        throw new DispatcherError(404, 'No such active item.');
      }
      if (!item) {
        this.state.storage.sql.exec(
          "INSERT INTO scheduler_items(item_id, owner_id, state, revision, updated_at) VALUES (?, ?, 'active', 1, ?)",
          input.itemId,
          input.ownerId,
          input.now,
        );
      }

      this.state.storage.sql.exec(
        'INSERT INTO review_reminders(id, owner_id, item_id, symbol, display_name, version_id, version_no, ' +
          'strategy_snapshot, scheduled_at, local_date_time, resolved_local_date_time, timezone, channels_json, ' +
          'state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'scheduled\', 1, ?, ?)',
        id,
        input.ownerId,
        input.itemId,
        input.symbol,
        input.displayName,
        input.versionId,
        input.versionNo,
        input.strategySnapshot,
        input.scheduledAt,
        input.localDateTime,
        input.resolvedLocalDateTime,
        input.timezone,
        input.channels === null ? null : JSON.stringify(input.channels),
        input.now,
        input.now,
      );
      const result = { id, revision: 1, scheduledAt: input.scheduledAt };
      this.state.storage.sql.exec(
        'INSERT INTO idempotency_requests(owner_id, request_id, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)',
        input.ownerId,
        input.requestId,
        hash,
        JSON.stringify(result),
        input.now,
      );
      return result;
    }, input.now);
  }

  private listItem(ownerId: string, itemId: string): Record<string, unknown> {
    const item = this.first<{ owner_id: string; state: string }>(
      'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', itemId,
    );
    if (!item) return { reminders: [], events: [] };
    if (item.owner_id !== ownerId || item.state === 'deleted') {
      throw new DispatcherError(404, 'No such active item.');
    }

    const reminders = this.query<Record<string, unknown>>(
      'SELECT id, item_id AS itemId, symbol, display_name AS displayName, version_id AS versionId, ' +
        'version_no AS versionNo, scheduled_at AS scheduledAt, local_date_time AS localDateTime, ' +
        'resolved_local_date_time AS resolvedLocalDateTime, timezone, channels_json AS channels, ' +
          'state, revision, created_at AS createdAt FROM review_reminders WHERE owner_id = ? AND item_id = ? ORDER BY created_at DESC, rowid DESC',
      ownerId,
      itemId,
    ).map((row) => ({ ...row, channels: row.channels === null ? null : JSON.parse(String(row.channels)) }));

    const events = this.query<Record<string, unknown>>(
      'SELECT o.id, o.reminder_id AS reminderId, o.symbol, o.display_name AS displayName, ' +
        'o.version_id AS versionId, o.version_no AS versionNo, o.scheduled_at AS scheduledAt, ' +
        'o.fired_at AS firedAt, o.local_date_time AS localDateTime, o.resolved_local_date_time AS resolvedLocalDateTime, ' +
        'o.timezone, o.strategy_snapshot AS strategySnapshot, o.state, o.note, o.reviewed_at AS reviewedAt, ' +
        'o.notification_event_id AS notificationEventId FROM review_occurrences o ' +
        'WHERE o.owner_id = ? AND o.item_id = ? ORDER BY o.fired_at DESC',
      ownerId,
      itemId,
    ).map((row) => ({ ...row, deliveries: this.listDeliveries(String(row.id), ownerId) }));

    return { reminders, events };
  }

  private getReminder(ownerId: string, reminderId: string): Record<string, unknown> {
    const row = this.first<Record<string, unknown>>(
      'SELECT id, item_id AS itemId, symbol, display_name AS displayName, version_id AS versionId, ' +
        'version_no AS versionNo, scheduled_at AS scheduledAt, local_date_time AS localDateTime, ' +
        'resolved_local_date_time AS resolvedLocalDateTime, timezone, channels_json AS channels, ' +
        'state, revision FROM review_reminders WHERE id = ? AND owner_id = ?',
      reminderId,
      ownerId,
    );
    if (!row) throw new DispatcherError(404, 'No such reminder.');
    return { ...row, channels: row.channels === null ? null : JSON.parse(String(row.channels)) };
  }

  private async updateReminder(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ownerId = String(body.ownerId);
    const reminderId = String(body.reminderId);
    const revision = Number(body.revision);
    const now = Number(body.now);
    const updates: string[] = [];
    const bindings: unknown[] = [];

    for (const [key, column] of [
      ['scheduledAt', 'scheduled_at'],
      ['localDateTime', 'local_date_time'],
      ['resolvedLocalDateTime', 'resolved_local_date_time'],
      ['timezone', 'timezone'],
      ['versionId', 'version_id'],
      ['versionNo', 'version_no'],
      ['strategySnapshot', 'strategy_snapshot'],
      ['symbol', 'symbol'],
      ['displayName', 'display_name'],
    ] as const) {
      if (Object.hasOwn(body, key)) {
        updates.push(`${column} = ?`);
        bindings.push(body[key]);
      }
    }
    if (Object.hasOwn(body, 'channels')) {
      updates.push('channels_json = ?');
      bindings.push(body.channels === null ? null : JSON.stringify(body.channels));
    }
    if (updates.length === 0) throw new DispatcherError(400, 'No reminder changes were provided.');

    return this.transaction(async () => {
      const row = this.first<ReminderRow>(
        'SELECT * FROM review_reminders WHERE id = ? AND owner_id = ?', reminderId, ownerId,
      );
      if (!row) throw new DispatcherError(404, 'No such reminder.');
      if (row.state !== 'scheduled') throw new DispatcherError(409, 'Only a pending reminder can be changed.');
      if (row.revision !== revision) throw new DispatcherError(409, 'The reminder changed. Reload and try again.');
      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', row.item_id,
      );
      if (!item || item.owner_id !== ownerId || item.state !== 'active') throw new DispatcherError(404, 'No such active item.');
      updates.push('revision = revision + 1', 'updated_at = ?');
      bindings.push(now, reminderId, ownerId, revision);
      this.state.storage.sql.exec(
        `UPDATE review_reminders SET ${updates.join(', ')} WHERE id = ? AND owner_id = ? AND revision = ?`,
        ...bindings,
      );
      const updated = this.first<Record<string, unknown>>(
        'SELECT id, scheduled_at AS scheduledAt, revision, resolved_local_date_time AS resolvedLocalDateTime ' +
          'FROM review_reminders WHERE id = ? AND owner_id = ?', reminderId, ownerId,
      );
      return updated ?? {};
    }, now);
  }

  private async cancelReminder(body: Record<string, unknown>): Promise<{ cancelled: boolean }> {
    const ownerId = String(body.ownerId);
    const reminderId = String(body.reminderId);
    const now = Number(body.now);
    return this.transaction(async () => {
      const row = this.first<{ state: string }>(
        'SELECT state FROM review_reminders WHERE id = ? AND owner_id = ?', reminderId, ownerId,
      );
      if (!row) throw new DispatcherError(404, 'No such reminder.');
      if (row.state === 'cancelled') return { cancelled: true };
      if (row.state !== 'scheduled') throw new DispatcherError(409, 'A due reminder is kept as review history.');
      this.state.storage.sql.exec(
        "UPDATE review_reminders SET state = 'cancelled', revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ?",
        now,
        reminderId,
        ownerId,
      );
      return { cancelled: true };
    }, now);
  }

  private getEvent(ownerId: string, occurrenceId: string): Record<string, unknown> {
    const occurrence = this.first<Record<string, unknown>>(
      'SELECT o.id, o.reminder_id AS reminderId, o.item_id AS itemId, o.symbol, o.display_name AS displayName, ' +
        'o.version_id AS versionId, o.version_no AS versionNo, o.strategy_snapshot AS strategySnapshot, ' +
        'o.scheduled_at AS scheduledAt, o.fired_at AS firedAt, o.local_date_time AS localDateTime, ' +
        'o.resolved_local_date_time AS resolvedLocalDateTime, o.timezone, o.state, o.note, ' +
        'o.reviewed_at AS reviewedAt, o.notification_event_id AS notificationEventId, ' +
        'o.follow_up_reminder_id AS followUpReminderId ' +
        'FROM review_occurrences o WHERE o.id = ? AND o.owner_id = ?',
      occurrenceId,
      ownerId,
    );
    if (!occurrence) throw new DispatcherError(404, 'No such review event.');
    return { ...occurrence, deliveries: this.listDeliveries(occurrenceId, ownerId) };
  }

  private listInbox(
    ownerId: string,
    requestedLimit: number,
    beforeCreatedAt: number | null,
    beforeId: string | null,
  ): { items: Record<string, unknown>[]; unreadCount: number; nextCursor: { createdAt: number; id: string } | null } {
    const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(100, Math.floor(requestedLimit))) : 50;
    const rows = this.query<Record<string, unknown> & { id: string; createdAt: number }>(
      'SELECT n.id, n.event_id AS eventId, n.occurrence_id AS occurrenceId, n.item_id AS itemId, ' +
        'n.title, n.body, n.deep_link AS deepLink, n.read_at AS readAt, n.created_at AS createdAt, ' +
        'p.state AS pushState, p.error_code AS pushErrorCode, p.error_summary AS pushErrorSummary ' +
        'FROM inbox_items n LEFT JOIN push_deliveries p ON p.event_id = n.event_id ' +
        'WHERE n.owner_id = ? AND (? IS NULL OR n.created_at < ? OR (n.created_at = ? AND n.id < ?)) ' +
        'ORDER BY n.created_at DESC, n.id DESC LIMIT ?',
      ownerId,
      beforeCreatedAt,
      beforeCreatedAt,
      beforeCreatedAt,
      beforeId,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const unreadCount = this.first<{ count: number }>(
      'SELECT COUNT(*) AS count FROM inbox_items WHERE owner_id = ? AND read_at IS NULL', ownerId,
    )?.count ?? 0;
    return { items, unreadCount, nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null };
  }

  private async markInboxRead(body: Record<string, unknown>): Promise<{ read: boolean }> {
    const ownerId = String(body.ownerId);
    const id = String(body.id);
    const now = Number(body.now);
    return this.transaction(() => {
      const result = this.state.storage.sql.exec(
        'UPDATE inbox_items SET read_at = COALESCE(read_at, ?) WHERE id = ? AND owner_id = ?',
        now,
        id,
        ownerId,
      );
      if (result.rowsWritten === 0 && !this.first<{ id: string }>(
        'SELECT id FROM inbox_items WHERE id = ? AND owner_id = ?', id, ownerId,
      )) throw new DispatcherError(404, 'No such notification.');
      return { read: true };
    }, now);
  }

  private listDeliveries(occurrenceId: string, ownerId: string): Record<string, unknown>[] {
    return this.query<Record<string, unknown>>(
      'SELECT id, state, attempt_count AS attemptCount, next_attempt_at AS nextAttemptAt, ' +
        'accepted_at AS acceptedAt, provider_message_id AS providerMessageId, error_code AS errorCode, ' +
      'error_summary AS errorSummary FROM email_deliveries WHERE occurrence_id = ? AND owner_id = ? ORDER BY created_at DESC, rowid DESC',
      occurrenceId,
      ownerId,
    );
  }

  private async reviewEvent(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ownerId = String(body.ownerId);
    const occurrenceId = String(body.occurrenceId);
    const note = typeof body.note === 'string' ? body.note : null;
    const now = Number(body.now);
    const next = body.nextReminder as (ReminderInput & { requestId: string }) | null | undefined;

    return this.transaction(async () => {
      const occurrence = this.first<Record<string, unknown>>(
        'SELECT * FROM review_occurrences WHERE id = ? AND owner_id = ?', occurrenceId, ownerId,
      );
      if (!occurrence) throw new DispatcherError(404, 'No such review event.');
      if (occurrence.state === 'reviewed') {
        return {
          occurrenceId,
          reviewedAt: occurrence.reviewed_at,
          reminderId: occurrence.follow_up_reminder_id ?? null,
          alreadyReviewed: true,
        };
      }
      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', occurrence.item_id,
      );
      if (!item || item.owner_id !== ownerId || item.state !== 'active') throw new DispatcherError(404, 'No such active item.');

      this.state.storage.sql.exec(
        "UPDATE review_occurrences SET state = 'reviewed', note = ?, reviewed_at = ? WHERE id = ? AND owner_id = ? AND state = 'due'",
        note,
        now,
        occurrenceId,
        ownerId,
      );
      this.state.storage.sql.exec(
        "UPDATE review_reminders SET state = 'reviewed', updated_at = ? WHERE id = ? AND owner_id = ?",
        now,
        occurrence.reminder_id,
        ownerId,
      );

      let reminderId: string | null = null;
      if (next) {
        reminderId = crypto.randomUUID();
        const channelsJson = next.channels === null ? null : JSON.stringify(next.channels);
        this.state.storage.sql.exec(
          'INSERT INTO review_reminders(id, owner_id, item_id, symbol, display_name, version_id, version_no, ' +
            'strategy_snapshot, scheduled_at, local_date_time, resolved_local_date_time, timezone, channels_json, ' +
            'state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'scheduled\', 1, ?, ?)',
          reminderId,
          ownerId,
          occurrence.item_id,
          next.symbol,
          next.displayName,
          next.versionId,
          next.versionNo,
          next.strategySnapshot,
          next.scheduledAt,
          next.localDateTime,
          next.resolvedLocalDateTime,
          next.timezone,
          channelsJson,
          now,
          now,
        );
        this.state.storage.sql.exec(
          'UPDATE review_occurrences SET follow_up_reminder_id = ? WHERE id = ? AND owner_id = ?',
          reminderId,
          occurrenceId,
          ownerId,
        );
      }
      return { occurrenceId, reviewedAt: now, reminderId, alreadyReviewed: false };
    }, now);
  }

  private currentDailyProvider() {
    if (this.dailyProviderSelectionOverride) return this.dailyProviderSelectionOverride;
    return this.dailyProviderOverride
      ? { provider: this.dailyProviderOverride, blockedReason: null, simulationOnly: true }
      : selectDailyMarketDataProvider(this.env);
  }

  private publicDailyProviderStatus(): Record<string, unknown> {
    const selection = this.currentDailyProvider();
    return {
      provider: selection.provider?.name ?? this.env.DAILY_PRICE_DATA_PROVIDER ?? 'disabled',
      fallbackProvider: selection.fallbackProvider?.name ?? null,
      fallbackBlockedReason: selection.fallbackBlockedReason ?? null,
      simulation: selection.simulationOnly,
      blockedReason: selection.blockedReason ?? null,
    };
  }

  private configuredPriceOwnerId(): string | null {
    const value = this.testPriceOwnerIdOverride ?? this.env.PRICE_EVENTS_OWNER_USER_ID;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private isPriceOwnerAllowed(ownerId: string, simulation: boolean): boolean {
    if (simulation && this.env.DISPATCHER_TEST_MODE === 'true' && this.currentDailyProvider().simulationOnly) return true;
    return this.configuredPriceOwnerId() === ownerId;
  }

  private assertPriceOwner(ownerId: string, simulation: boolean): void {
    if (simulation && this.env.DISPATCHER_TEST_MODE === 'true' && this.currentDailyProvider().simulationOnly) return;
    const configuredOwner = this.configuredPriceOwnerId();
    if (!configuredOwner) {
      throw new DispatcherError(422,
        'Configure PRICE_EVENTS_OWNER_USER_ID from the owner’s existing verified account before using daily price features.');
    }
    if (configuredOwner !== ownerId) throw new DispatcherError(404, 'No such price condition or event.');
  }

  private providerCooldownKey(provider: string): string | null {
    if (provider === 'alpha-vantage') return PRICE_PROVIDER_COOLDOWN_KEY;
    if (provider === 'alpaca') return ALPACA_PROVIDER_COOLDOWN_KEY;
    if (provider === 'twelvedata') return TWELVE_DATA_PROVIDER_COOLDOWN_KEY;
    if (provider === 'finnhub') return FINNHUB_PROVIDER_COOLDOWN_KEY;
    return null;
  }

  private dailyProviderCandidates(primaryProvider: string, selection: DailyProviderSelection): DailyMarketDataProvider[] {
    const fallbacks = selection.fallbackProviders ?? (selection.fallbackProvider ? [selection.fallbackProvider] : []);
    const candidates = [
      ...(selection.provider?.name === primaryProvider ? [selection.provider] : []),
      ...(primaryProvider === 'alpha-vantage' ? fallbacks : []),
    ];
    const unique = new Map<string, DailyMarketDataProvider>();
    for (const candidate of candidates) if (!unique.has(candidate.name)) unique.set(candidate.name, candidate);
    return [...unique.values()];
  }

  private providerIsPersistentlyUnavailable(provider: string): boolean {
    return this.first<{ value: string }>(
      'SELECT value FROM dispatcher_meta WHERE key = ?', `${PROVIDER_UNAVAILABLE_PREFIX}${provider}`,
    ) !== null;
  }

  private providerRetryStateKey(provider: string, listingKey: string): string {
    return `${PROVIDER_RETRY_STATE_PREFIX}${provider}:${encodeURIComponent(listingKey)}`;
  }

  private providerRetryState(provider: string, listingKey: string): {
    attempts: number; exhausted: boolean; nextAllowedAt: number | null;
  } {
    const stored = this.first<{ value: string }>(
      'SELECT value FROM dispatcher_meta WHERE key = ?', this.providerRetryStateKey(provider, listingKey),
    )?.value;
    if (!stored) return { attempts: 0, exhausted: false, nextAllowedAt: null };
    try {
      const state = JSON.parse(stored) as {
        version?: unknown; attempts?: unknown; exhausted?: unknown; nextAllowedAt?: unknown;
      };
      if (state.version !== 1 || !Number.isSafeInteger(state.attempts) || Number(state.attempts) < 0 ||
          typeof state.exhausted !== 'boolean' ||
          (state.nextAllowedAt !== undefined && state.nextAllowedAt !== null &&
            (!Number.isSafeInteger(state.nextAllowedAt) || Number(state.nextAllowedAt) < 0))) {
        return { attempts: PRICE_RETRY_DELAYS_MS.length + 1, exhausted: true, nextAllowedAt: null };
      }
      const attempts = Number(state.attempts);
      const exhausted = state.exhausted || attempts >= PRICE_RETRY_DELAYS_MS.length;
      return {
        attempts, exhausted,
        nextAllowedAt: exhausted || state.nextAllowedAt === null || state.nextAllowedAt === undefined
          ? null
          : Number(state.nextAllowedAt),
      };
    } catch {
      // Unknown retry state is fail-closed for this provider/listing. A
      // different verified provider can still be selected normally.
      return { attempts: PRICE_RETRY_DELAYS_MS.length + 1, exhausted: true, nextAllowedAt: null };
    }
  }

  private providerRetryIsExhausted(provider: string, listingKey?: string): boolean {
    return Boolean(listingKey && this.providerRetryState(provider, listingKey).exhausted);
  }

  private async recordProviderRetryFailure(
    provider: string,
    listingKey: string,
    now: number,
    retryAfterMs: number | null,
    globalCooldown: boolean,
  ): Promise<{ attempts: number; exhausted: boolean }> {
    return this.transaction(() => {
      const current = this.providerRetryState(provider, listingKey);
      const attempts = current.attempts + 1;
      const exhausted = current.exhausted || attempts >= PRICE_RETRY_DELAYS_MS.length;
      const retryAfterWait = retryAfterMs !== null && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
        ? Math.max(1_000, retryAfterMs)
        : 0;
      const delay = PRICE_RETRY_DELAYS_MS[Math.min(attempts - 1, PRICE_RETRY_DELAYS_MS.length - 1)]!;
      const nextAllowedAt = !exhausted && !globalCooldown ? now + Math.max(delay, retryAfterWait) : null;
      const key = this.providerRetryStateKey(provider, listingKey);
      this.state.storage.sql.exec(
        'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key, JSON.stringify({ version: 1, attempts, exhausted, nextAllowedAt }),
      );
      return { attempts, exhausted };
    }, now);
  }

  private clearProviderRetryState(listingKey: string, provider?: string): void {
    const providers = provider ? [provider] : DAILY_PROVIDER_NAMES;
    for (const name of providers) {
      this.state.storage.sql.exec(
        'DELETE FROM dispatcher_meta WHERE key = ?', this.providerRetryStateKey(name, listingKey),
      );
    }
  }

  private ruleBlockCauseKey(ruleId: string, revision: number): string {
    return `${RULE_BLOCK_CAUSE_PREFIX}${encodeURIComponent(ruleId)}:${revision}`;
  }

  private dailyProviderReadiness(
    provider: DailyMarketDataProvider,
    now: number,
    listingKey?: string,
  ): { nextAllowedAt: number | null; waitKind: 'provider_cooldown' | 'request_budget' | null } {
    const cooldownUntil = this.priceProviderCooldownUntil(provider.name, now);
    const requests = PRICE_REQUESTS_PER_PROVIDER[provider.name] ?? 3;
    const budgetUntil = this.priceRequestBudgetRetryAt(provider.name, now, requests);
    const retryUntil = listingKey ? this.providerRetryState(provider.name, listingKey).nextAllowedAt : null;
    const nextAllowedAt = Math.max(now, cooldownUntil ?? now, budgetUntil ?? now, retryUntil ?? now);
    if (nextAllowedAt <= now) return { nextAllowedAt: null, waitKind: null };
    return {
      nextAllowedAt,
      waitKind: budgetUntil !== null && budgetUntil >= (cooldownUntil ?? 0) && budgetUntil >= (retryUntil ?? 0)
        ? 'request_budget'
        : 'provider_cooldown',
    };
  }

  private providerFailureIsPersistent(failure: DailyMarketDataUnavailable): boolean {
    return failure.failureCategory === 'provider_credentials_rejected' ||
      failure.failureCategory === 'provider_endpoint_entitlement' ||
      failure.failureCategory === 'provider_access_forbidden';
  }

  private clearTestProviderDenials(): void {
    if (this.env.DISPATCHER_TEST_MODE !== 'true') return;
    for (const provider of ['alpha-vantage', 'alpaca', 'twelvedata', 'finnhub']) {
      this.state.storage.sql.exec(
        'DELETE FROM dispatcher_meta WHERE key = ?', `${PROVIDER_UNAVAILABLE_PREFIX}${provider}`,
      );
    }
  }

  private async persistProviderUnavailable(provider: string, failure: DailyMarketDataUnavailable, now: number): Promise<void> {
    const diagnostic = safeProviderFailureDiagnostic(provider, failure);
    await this.transaction(() => {
      this.state.storage.sql.exec(
        'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        `${PROVIDER_UNAVAILABLE_PREFIX}${provider}`,
        JSON.stringify({ version: 1, category: diagnostic.code, httpStatus: diagnostic.httpStatus, at: now }),
      );
    }, now);
  }

  private priceProviderCooldownUntil(provider: string, now: number): number | null {
    const key = this.providerCooldownKey(provider);
    if (!key) return null;
    const stored = this.first<{ value: string }>(
      'SELECT value FROM dispatcher_meta WHERE key = ?', key,
    )?.value;
    if (!stored) return null;
    const deadline = Number(stored);
    if (!Number.isSafeInteger(deadline) || deadline < 0) {
      const repaired = now + PRICE_QUOTA_DEFAULT_COOLDOWN_MS;
      this.state.storage.sql.exec(
        'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key,
        String(repaired),
      );
      return repaired;
    }
    return deadline > now ? deadline : null;
  }

  private dailyProviderChoice(
    primaryProvider: string,
    selection: DailyProviderSelection,
    now: number,
    listingKey?: string,
  ): {
    provider: DailyMarketDataProvider | null;
    nextAllowedAt: number | null;
    waitKind: 'provider_cooldown' | 'request_budget' | null;
  } {
    const candidates = this.dailyProviderCandidates(primaryProvider, selection)
      .filter((candidate) => !this.providerIsPersistentlyUnavailable(candidate.name))
      .filter((candidate) => !this.providerRetryIsExhausted(candidate.name, listingKey));
    if (candidates.length === 0) return { provider: null, nextAllowedAt: null, waitKind: null };
    const availability = candidates.map((provider) => ({
      provider,
      ...this.dailyProviderReadiness(provider, now, listingKey),
    }));
    const ready = availability.find((entry) => entry.nextAllowedAt === null);
    if (ready) return { provider: ready.provider, nextAllowedAt: null, waitKind: null };
    const waits = availability
      .filter((entry) => entry.nextAllowedAt !== null)
      .sort((left, right) => left.nextAllowedAt! - right.nextAllowedAt!);
    return waits.length > 0
      ? { provider: waits[0]!.provider, nextAllowedAt: waits[0]!.nextAllowedAt, waitKind: waits[0]!.waitKind }
      : { provider: null, nextAllowedAt: null, waitKind: null };
  }

  private earliestProviderWait(
    candidates: DailyMarketDataProvider[],
    attemptedProviders: Set<string>,
    retryableProviders: Set<string>,
    now: number,
    listingKey: string,
  ): { provider: DailyMarketDataProvider; deadline: number; kind: 'provider_cooldown' | 'request_budget' } | null {
    const waits = candidates
      .filter((candidate) => !this.providerIsPersistentlyUnavailable(candidate.name))
      .filter((candidate) => !this.providerRetryIsExhausted(candidate.name, listingKey))
      .filter((candidate) => !attemptedProviders.has(candidate.name) || retryableProviders.has(candidate.name))
      .map((provider) => ({ provider, ...this.dailyProviderReadiness(provider, now, listingKey) }))
      .filter((entry): entry is typeof entry & {
        nextAllowedAt: number; waitKind: 'provider_cooldown' | 'request_budget';
      } => entry.nextAllowedAt !== null && entry.waitKind !== null)
      .sort((left, right) => left.nextAllowedAt - right.nextAllowedAt);
    const earliest = waits[0];
    return earliest
      ? { provider: earliest.provider, deadline: earliest.nextAllowedAt, kind: earliest.waitKind }
      : null;
  }

  private validatePriceRuleInput(body: Record<string, unknown>): void {
    if (!body.ownerId || !body.itemId || !body.symbol || !body.displayName || !body.versionId ||
        !Number.isInteger(body.versionNo) || Number(body.versionNo) < 1) {
      throw new DispatcherError(400, 'Missing saved strategy or listing identity.');
    }
    if (body.direction !== 'upper' && body.direction !== 'lower') {
      throw new DispatcherError(422, 'Choose an upper or lower price condition.');
    }
    try {
      parsePositivePrice(body.threshold);
    } catch (error) {
      throw new DispatcherError(422, error instanceof Error ? error.message : 'Enter a positive price threshold.');
    }
    if (body.currency !== 'USD' || !['XNAS', 'XNYS'].includes(String(body.mic).toUpperCase())) {
      throw new DispatcherError(422, 'Daily price events currently support USD listings on Nasdaq or NYSE only.');
    }
    if (typeof body.channels !== 'undefined' && body.channels !== null &&
        (!Array.isArray(body.channels) || body.channels.some((channel) => channel !== 'push' && channel !== 'in_app' && channel !== 'email'))) {
      throw new DispatcherError(422, 'Choose push, in-app, email, or silent for this price condition.');
    }
  }

  private savedSecurityIdentity(
    body: Record<string, unknown>,
    required: boolean,
  ): { type: 'ISIN' | 'FIGI'; value: string; issuerName: string } | null {
    const value = body.savedSecurityIdentity;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      if (required) throw new DispatcherError(422, 'A saved ISIN or FIGI and catalog issuer name are required for Alpha Vantage monitoring.');
      return null;
    }
    const raw = value as Record<string, unknown>;
    const type = raw.type;
    const identity = typeof raw.value === 'string' ? raw.value.trim() : '';
    const issuerName = typeof raw.issuerName === 'string' ? raw.issuerName.trim() : '';
    if ((type !== 'ISIN' && type !== 'FIGI') || !identity || identity.length > 128 || !issuerName || issuerName.length > 256) {
      throw new DispatcherError(422, 'The saved security identity is incomplete or unsupported for live price monitoring.');
    }
    return { type, value: identity, issuerName };
  }

  private assertListingIdentityCompatible(
    listingKey: string,
    identity: { type: 'ISIN' | 'FIGI'; value: string; issuerName: string } | null,
    excludedRuleId?: string,
  ): void {
    if (!identity) return;
    const peers = this.query<PriceRuleRow>(
      "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' AND id != COALESCE(?, '')",
      listingKey,
      excludedRuleId ?? '',
    );
    if (peers.some((peer) => peer.security_identity_type !== identity.type ||
        peer.security_identity_value !== identity.value || peer.expected_issuer_name !== identity.issuerName)) {
      throw new DispatcherError(422, 'This provider ticker is already attached to a different saved security identity; no price data was requested.');
    }
  }

  private priceListingKey(provider: string, mic: string, currency: string, symbol: string): string {
    return JSON.stringify([provider.toLowerCase(), mic.toUpperCase(), currency.toUpperCase(), symbol.toUpperCase()]);
  }

  private recordPriceRevision(row: PriceRuleRow, effectiveAt: number, firstSessionDate: string): void {
    const snapshot = {
      listingKey: row.listing_key,
      provider: row.data_provider,
      symbol: row.symbol,
      exchange: row.exchange,
      mic: row.mic,
      currency: row.currency,
      savedSecurityIdentity: row.security_identity_type ? {
        type: row.security_identity_type,
        value: row.security_identity_value,
        issuerName: row.expected_issuer_name,
      } : null,
      direction: row.direction,
      threshold: row.threshold,
      versionId: row.version_id,
      versionNo: row.version_no,
      strategySnapshot: row.strategy_snapshot,
      channels: row.channels_json === null ? null : JSON.parse(row.channels_json),
      simulation: Boolean(row.simulation),
    };
    this.state.storage.sql.exec(
      'INSERT INTO price_rule_revisions(rule_id, revision, owner_id, item_id, effective_at, first_session_date, snapshot_json, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      row.id, row.revision, row.owner_id, row.item_id, effectiveAt, firstSessionDate, JSON.stringify(snapshot), row.updated_at,
    );
  }

  private nextPriceWorkAt(listingKey: string): number | null {
    const rules = this.query<PriceRuleRow>(
      "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' ORDER BY first_session_date, created_at",
      listingKey,
    );
    if (rules.length === 0) return null;
    let earliest = Number.POSITIVE_INFINITY;
    for (const rule of rules) {
      try {
        const session = rule.processed_through_session_date
          ? nextTradingSessionAfter(rule.processed_through_session_date)
          : firstEligibleSession(rule.activated_at);
        earliest = Math.min(earliest, priceCheckAt(session.sessionDate));
      } catch {
        this.state.storage.sql.exec(
          "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ? AND revision = ? AND state = 'active'",
          'The configured US trading calendar has no verified coverage for the next session.',
          this.clock.now(),
          rule.id,
          rule.revision,
        );
      }
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  private syncPriceListingWork(listingKey: string, now: number): void {
    const dueAt = this.nextPriceWorkAt(listingKey);
    if (dueAt === null) {
      this.clearProviderRetryState(listingKey);
      this.state.storage.sql.exec('DELETE FROM price_listing_work WHERE listing_key = ?', listingKey);
      return;
    }
    const rule = this.first<PriceRuleRow>(
      "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' ORDER BY first_session_date, created_at LIMIT 1",
      listingKey,
    );
    if (!rule) return;
    const current = this.first<PriceListingWorkRow>(
      'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
    );
    const choice = this.dailyProviderChoice(rule.data_provider, this.currentDailyProvider(), now, listingKey);
    // Keep the work row on the saved primary provider so an older T006
    // rollback continues to recognize this listing.
    const selectedProvider = rule.data_provider;
    const cooldownUntil = choice.nextAllowedAt;
    const keepQuotaState = selectedProvider === current?.data_provider && cooldownUntil !== null &&
      current?.error_code === 'provider_quota';
    const nextCheckAt = Math.max(dueAt, cooldownUntil ?? 0);
    const identityMatches = current?.security_identity_type === rule.security_identity_type &&
      current?.security_identity_value === rule.security_identity_value &&
      current?.expected_issuer_name === rule.expected_issuer_name;
    this.state.storage.sql.exec(
      'INSERT INTO price_listing_work(listing_key, data_provider, symbol, exchange, mic, currency, ' +
        'security_identity_type, security_identity_value, expected_issuer_name, provider_identity_value, next_check_at, ' +
        'status, retry_count, error_code, error_summary, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'active\', ?, ?, ?, ?) ' +
        'ON CONFLICT(listing_key) DO UPDATE SET ' +
        'data_provider = excluded.data_provider, symbol = excluded.symbol, exchange = excluded.exchange, ' +
        'mic = excluded.mic, currency = excluded.currency, security_identity_type = excluded.security_identity_type, ' +
        'security_identity_value = excluded.security_identity_value, expected_issuer_name = excluded.expected_issuer_name, ' +
        'provider_identity_value = CASE WHEN price_listing_work.security_identity_type = excluded.security_identity_type ' +
        'AND price_listing_work.security_identity_value = excluded.security_identity_value ' +
        'AND price_listing_work.expected_issuer_name = excluded.expected_issuer_name THEN price_listing_work.provider_identity_value ELSE NULL END, ' +
        'next_check_at = MAX(excluded.next_check_at, COALESCE((SELECT CAST(value AS INTEGER) FROM dispatcher_meta WHERE key = ?), 0)), ' +
        'status = \'active\', claim_token = NULL, claim_until = NULL, ' +
        'retry_count = CASE WHEN ? = 1 THEN price_listing_work.retry_count ELSE 0 END, ' +
        'error_code = CASE WHEN ? = 1 THEN price_listing_work.error_code ELSE NULL END, ' +
        'error_summary = CASE WHEN ? = 1 THEN price_listing_work.error_summary ELSE NULL END, updated_at = excluded.updated_at',
      listingKey,
      selectedProvider,
      rule.symbol,
      rule.exchange,
      rule.mic,
      rule.currency,
      rule.security_identity_type,
      rule.security_identity_value,
      rule.expected_issuer_name,
      identityMatches ? current?.provider_identity_value ?? null : null,
      nextCheckAt,
      keepQuotaState ? current?.retry_count ?? 0 : 0,
      keepQuotaState ? current?.error_code ?? null : null,
      keepQuotaState ? current?.error_summary ?? null : null,
      now,
      this.providerCooldownKey(selectedProvider),
      Number(keepQuotaState),
      Number(keepQuotaState),
      Number(keepQuotaState),
    );
  }

  private async createPriceRule(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.validatePriceRuleInput(body);
    const ownerId = String(body.ownerId);
    const itemId = String(body.itemId);
    const requestId = String(body.requestId ?? '');
    const now = Number(body.now);
    if (!requestId || requestId.length > 128 || !Number.isFinite(now)) {
      throw new DispatcherError(400, 'A stable request ID and activation time are required.');
    }
    const selection = this.currentDailyProvider();
    const provider = selection.provider?.name ?? (
      this.dailyProviderCandidates('alpha-vantage', selection).length > 0 || this.env.DAILY_PRICE_DATA_PROVIDER === 'alpha-vantage'
        ? 'alpha-vantage' : 'disabled'
    );
    const availableProviders = this.dailyProviderCandidates(provider, selection);
    const providerAvailable = availableProviders.some((candidate) => !this.providerIsPersistentlyUnavailable(candidate.name));
    this.assertPriceOwner(ownerId, selection.simulationOnly);
    const securityIdentity = this.savedSecurityIdentity(body, provider === 'alpha-vantage');
    const mic = String(body.mic).toUpperCase();
    const currency = String(body.currency).toUpperCase();
    const symbol = String(body.symbol).trim();
    const listingKey = this.priceListingKey(provider, mic, currency, symbol);
    let firstSession: USRegularSession;
    try {
      firstSession = firstEligibleSession(now);
    } catch (error) {
      throw new DispatcherError(422, error instanceof Error ? error.message : 'No verified trading calendar coverage.');
    }
    const hash = await sha256({
      type: 'price-rule', itemId, symbol, mic, currency, direction: body.direction,
      threshold: body.threshold, versionId: body.versionId, channels: body.channels ?? null, securityIdentity,
    });
    const id = crypto.randomUUID();

    return this.transaction(() => {
      const prior = this.first<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_requests WHERE owner_id = ? AND request_id = ?',
        ownerId,
        requestId,
      );
      if (prior) {
        if (prior.request_hash !== hash) throw new DispatcherError(409, 'This request ID was used for a different price rule.');
        return JSON.parse(prior.response_json) as Record<string, unknown>;
      }
      this.assertListingIdentityCompatible(listingKey, securityIdentity);
      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', itemId,
      );
      if (item && (item.owner_id !== ownerId || item.state === 'deleted')) throw new DispatcherError(404, 'No such active item.');
      if (!item) {
        this.state.storage.sql.exec(
          "INSERT INTO scheduler_items(item_id, owner_id, state, revision, updated_at) VALUES (?, ?, 'active', 1, ?)",
          itemId,
          ownerId,
          now,
        );
      }
      const state = providerAvailable ? 'active' : 'blocked';
      const row: PriceRuleRow = {
        id,
        owner_id: ownerId,
        item_id: itemId,
        listing_key: listingKey,
        data_provider: provider,
        symbol,
        display_name: String(body.displayName),
        exchange: String(body.exchange),
        mic,
        currency,
        security_identity_type: securityIdentity?.type ?? null,
        security_identity_value: securityIdentity?.value ?? null,
        expected_issuer_name: securityIdentity?.issuerName ?? null,
        direction: body.direction as 'upper' | 'lower',
        threshold: String(body.threshold),
        version_id: String(body.versionId),
        version_no: Number(body.versionNo),
        strategy_snapshot: String(body.strategySnapshot),
        channels_json: body.channels === null || typeof body.channels === 'undefined' ? null : JSON.stringify(body.channels),
        state,
        simulation: Number(selection.simulationOnly),
        revision: 1,
        activated_at: now,
        first_session_date: firstSession.sessionDate,
        last_checked_session_date: null,
        processed_through_session_date: null,
        gap_from: null,
        blocked_reason: providerAvailable ? null : selection.blockedReason,
        created_at: now,
        updated_at: now,
      };
      this.state.storage.sql.exec(
        'INSERT INTO price_rules(id, owner_id, item_id, listing_key, data_provider, symbol, display_name, exchange, mic, currency, ' +
          'security_identity_type, security_identity_value, expected_issuer_name, direction, threshold, version_id, version_no, strategy_snapshot, channels_json, state, simulation, revision, activated_at, ' +
          'first_session_date, last_checked_session_date, processed_through_session_date, gap_from, blocked_reason, created_at, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        row.id, row.owner_id, row.item_id, row.listing_key, row.data_provider, row.symbol, row.display_name, row.exchange, row.mic,
        row.currency, row.security_identity_type, row.security_identity_value, row.expected_issuer_name, row.direction,
        row.threshold, row.version_id, row.version_no, row.strategy_snapshot, row.channels_json,
        row.state, row.simulation, row.revision, row.activated_at, row.first_session_date, row.last_checked_session_date, row.processed_through_session_date,
        row.gap_from, row.blocked_reason, row.created_at, row.updated_at,
      );
      this.recordPriceRevision(row, now, firstSession.sessionDate);
      if (state === 'blocked') {
        this.state.storage.sql.exec(
          "INSERT INTO price_monitor_incidents(rule_id, revision, kind, ready_at) VALUES (?, ?, 'blocked', ?)",
          row.id, row.revision, now,
        );
      }
      if (state === 'active') this.syncPriceListingWork(listingKey, now);
      const result = this.publicPriceRule(row);
      this.state.storage.sql.exec(
        'INSERT INTO idempotency_requests(owner_id, request_id, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)',
        ownerId, requestId, hash, JSON.stringify(result), now,
      );
      return result;
    }, now);
  }

  private publicPriceRule(row: PriceRuleRow): Record<string, unknown> {
    const work = this.first<Pick<PriceListingWorkRow,
      'data_provider' | 'next_check_at' | 'status' | 'error_code' | 'error_summary'>>(
      'SELECT data_provider, next_check_at, status, error_code, error_summary FROM price_listing_work WHERE listing_key = ?',
      row.listing_key,
    );
    return {
      id: row.id,
      itemId: row.item_id,
      symbol: row.symbol,
      displayName: row.display_name,
      exchange: row.exchange,
      mic: row.mic,
      currency: row.currency,
      direction: row.direction,
      threshold: row.threshold,
      versionId: row.version_id,
      versionNo: row.version_no,
      channels: row.channels_json === null ? null : JSON.parse(row.channels_json),
      state: row.state,
      simulation: Boolean(row.simulation),
      revision: row.revision,
      activatedAt: row.activated_at,
      firstSessionDate: row.first_session_date,
      lastCheckedSessionDate: row.last_checked_session_date,
      processedThroughSessionDate: row.processed_through_session_date,
      gapFrom: row.gap_from,
      blockedReason: row.blocked_reason,
      provider: row.data_provider,
      activeProvider: work?.data_provider ?? null,
      providerWorkStatus: work?.status ?? null,
      providerNextCheckAt: work?.next_check_at ?? null,
      providerErrorCode: work?.error_code ?? null,
      providerErrorSummary: work?.error_summary ?? null,
    };
  }

  private listPriceRules(ownerId: string, itemId: string): Record<string, unknown> {
    this.assertPriceOwner(ownerId, this.currentDailyProvider().simulationOnly);
    const item = this.first<{ owner_id: string; state: string }>(
      'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', itemId,
    );
    if (item && (item.owner_id !== ownerId || item.state === 'deleted')) throw new DispatcherError(404, 'No such active item.');
    const rules = this.query<PriceRuleRow>(
      'SELECT * FROM price_rules WHERE owner_id = ? AND item_id = ? ORDER BY created_at DESC, rowid DESC',
      ownerId,
      itemId,
    ).map((row) => this.publicPriceRule(row));
    const events = this.query<Record<string, unknown>>(
      'SELECT id, rule_id AS ruleId, rule_revision AS ruleRevision, session_date AS sessionDate, direction, threshold, ' +
        'observed_open AS observedOpen, observed_high AS observedHigh, observed_low AS observedLow, observed_close AS observedClose, currency, time_zone AS timeZone, ' +
        'session_open_at AS sessionOpenAt, session_close_at AS sessionCloseAt, data_provider AS provider, provider_symbol AS providerSymbol, ' +
        'provider_feed AS providerFeed, price_basis AS priceBasis, provider_identity_scheme AS providerIdentityScheme, ' +
        'provider_identity_value AS providerIdentityValue, ' +
        'mic, exchange, provider_timestamp AS providerTimestamp, fetched_at AS fetchedAt, adjustment_mode AS adjustmentMode, ' +
        'version_id AS versionId, version_no AS versionNo, strategy_snapshot AS strategySnapshot, gap_before AS gapBefore, ' +
        'simulation, created_at AS createdAt FROM price_events WHERE owner_id = ? AND item_id = ? ORDER BY session_date DESC, created_at DESC',
      ownerId,
      itemId,
    ).map((event) => ({ ...event, gapBefore: Boolean(event.gapBefore), simulation: Boolean(event.simulation), deliveries: this.listDeliveries(String(event.id), ownerId) }));
    const gaps = this.query<Record<string, unknown>>(
      'SELECT DISTINCT g.session_date AS sessionDate, g.attempt_count AS attemptCount, g.state, g.reason, g.last_attempt_at AS lastAttemptAt ' +
        'FROM price_gaps g JOIN price_rules r ON r.listing_key = g.listing_key ' +
        'WHERE r.owner_id = ? AND r.item_id = ? ORDER BY g.session_date DESC LIMIT 90',
      ownerId,
      itemId,
    );
    return { rules, events, gaps };
  }

  private getPriceRule(ownerId: string, ruleId: string): Record<string, unknown> {
    const row = this.first<PriceRuleRow>('SELECT * FROM price_rules WHERE id = ? AND owner_id = ?', ruleId, ownerId);
    if (!row) throw new DispatcherError(404, 'No such price rule.');
    this.assertPriceOwner(ownerId, Boolean(row.simulation));
    return this.publicPriceRule(row);
  }

  private getPriceEvent(ownerId: string, eventId: string): Record<string, unknown> {
    const event = this.first<Record<string, unknown>>(
      'SELECT id, rule_id AS ruleId, rule_revision AS ruleRevision, session_date AS sessionDate, owner_id AS ownerId, ' +
        'item_id AS itemId, direction, threshold, observed_open AS observedOpen, observed_high AS observedHigh, observed_low AS observedLow, ' +
        'observed_close AS observedClose, data_provider AS provider, provider_symbol AS providerSymbol, exchange, mic, currency, ' +
        'time_zone AS timeZone, session_open_at AS sessionOpenAt, session_close_at AS sessionCloseAt, ' +
      'provider_timestamp AS providerTimestamp, fetched_at AS fetchedAt, adjustment_mode AS adjustmentMode, ' +
      'provider_feed AS providerFeed, price_basis AS priceBasis, provider_identity_scheme AS providerIdentityScheme, ' +
      'provider_identity_value AS providerIdentityValue, ' +
        'security_identity_type AS securityIdentityType, security_identity_value AS securityIdentityValue, ' +
        'provider_identity_value AS providerIdentityValue, version_id AS versionId, ' +
        'version_no AS versionNo, strategy_snapshot AS strategySnapshot, gap_before AS gapBefore, simulation, created_at AS createdAt ' +
        'FROM price_events WHERE id = ? AND owner_id = ?',
      eventId,
      ownerId,
    );
    if (!event) throw new DispatcherError(404, 'No such price event.');
    this.assertPriceOwner(ownerId, Boolean(event.simulation));
    return { ...event, gapBefore: Boolean(event.gapBefore), simulation: Boolean(event.simulation), deliveries: this.listDeliveries(eventId, ownerId) };
  }

  private async updatePriceRule(body: Record<string, unknown>, rearm: boolean): Promise<Record<string, unknown>> {
    this.validatePriceRuleInput(body);
    const ownerId = String(body.ownerId);
    const ruleId = String(body.ruleId);
    const expectedRevision = Number(body.revision);
    const now = Number(body.now);
    if (!Number.isInteger(expectedRevision) || !Number.isFinite(now)) throw new DispatcherError(422, 'A current rule revision is required.');
    const selection = this.currentDailyProvider();
    const provider = selection.provider?.name ?? (
      this.dailyProviderCandidates('alpha-vantage', selection).length > 0 || this.env.DAILY_PRICE_DATA_PROVIDER === 'alpha-vantage'
        ? 'alpha-vantage' : 'disabled'
    );
    const availableProviders = this.dailyProviderCandidates(provider, selection);
    const providerAvailable = availableProviders.some((candidate) => !this.providerIsPersistentlyUnavailable(candidate.name));
    this.assertPriceOwner(ownerId, selection.simulationOnly);
    const securityIdentity = this.savedSecurityIdentity(body, provider === 'alpha-vantage');
    const mic = String(body.mic).toUpperCase();
    const currency = String(body.currency).toUpperCase();
    const symbol = String(body.symbol).trim();
    const listingKey = this.priceListingKey(provider, mic, currency, symbol);
    let firstSession: USRegularSession;
    try {
      firstSession = firstEligibleSession(now);
    } catch (error) {
      throw new DispatcherError(422, error instanceof Error ? error.message : 'No verified trading calendar coverage.');
    }

    return this.transaction(() => {
      const row = this.first<PriceRuleRow>('SELECT * FROM price_rules WHERE id = ? AND owner_id = ?', ruleId, ownerId);
      if (!row) throw new DispatcherError(404, 'No such price rule.');
      if (row.revision !== expectedRevision) throw new DispatcherError(409, 'The price rule changed. Reload and try again.');
      this.assertPriceOwner(ownerId, selection.simulationOnly || Boolean(row.simulation));
      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', row.item_id,
      );
      if (!item || item.owner_id !== ownerId || item.state !== 'active') throw new DispatcherError(404, 'No such active item.');
      if (rearm && row.state === 'active') throw new DispatcherError(409, 'Disable the active rule before explicitly rearming it.');
      if (!rearm && ['triggered', 'paused'].includes(row.state)) throw new DispatcherError(409, 'Use explicit rearm to create a new rule revision.');
      this.assertListingIdentityCompatible(listingKey, securityIdentity, ruleId);
      const updated: PriceRuleRow = {
        ...row,
        listing_key: listingKey,
        data_provider: provider,
        symbol,
        display_name: String(body.displayName),
        exchange: String(body.exchange),
        mic,
        currency,
        security_identity_type: securityIdentity?.type ?? null,
        security_identity_value: securityIdentity?.value ?? null,
        expected_issuer_name: securityIdentity?.issuerName ?? null,
        direction: body.direction as 'upper' | 'lower',
        threshold: String(body.threshold),
        version_id: String(body.versionId),
        version_no: Number(body.versionNo),
        strategy_snapshot: String(body.strategySnapshot),
        channels_json: body.channels === null || typeof body.channels === 'undefined' ? null : JSON.stringify(body.channels),
        state: providerAvailable ? 'active' : 'blocked',
        simulation: Number(selection.simulationOnly),
        revision: row.revision + 1,
        activated_at: now,
        first_session_date: firstSession.sessionDate,
        last_checked_session_date: null,
        processed_through_session_date: null,
        gap_from: null,
        blocked_reason: providerAvailable ? null : selection.blockedReason,
        updated_at: now,
      };
      this.state.storage.sql.exec(
        'UPDATE price_rules SET listing_key = ?, data_provider = ?, symbol = ?, display_name = ?, exchange = ?, mic = ?, currency = ?, ' +
          'security_identity_type = ?, security_identity_value = ?, expected_issuer_name = ?, ' +
          'direction = ?, threshold = ?, version_id = ?, version_no = ?, strategy_snapshot = ?, channels_json = ?, state = ?, ' +
          'simulation = ?, revision = ?, activated_at = ?, first_session_date = ?, last_checked_session_date = NULL, processed_through_session_date = NULL, gap_from = NULL, ' +
          'blocked_reason = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?',
        updated.listing_key, updated.data_provider, updated.symbol, updated.display_name, updated.exchange, updated.mic, updated.currency,
        updated.security_identity_type, updated.security_identity_value, updated.expected_issuer_name,
        updated.direction, updated.threshold, updated.version_id, updated.version_no, updated.strategy_snapshot, updated.channels_json,
        updated.state, updated.simulation, updated.revision, updated.activated_at, updated.first_session_date, updated.blocked_reason,
        updated.updated_at, ruleId, ownerId, expectedRevision,
      );
      this.recordPriceRevision(updated, now, firstSession.sessionDate);
      if (row.listing_key !== listingKey) this.syncPriceListingWork(row.listing_key, now);
      if (updated.state === 'active') this.syncPriceListingWork(listingKey, now);
      else this.syncPriceListingWork(listingKey, now);
      return this.publicPriceRule(updated);
    }, now);
  }

  private async disablePriceRule(body: Record<string, unknown>): Promise<{ disabled: boolean; revision: number }> {
    const ownerId = String(body.ownerId);
    const ruleId = String(body.ruleId);
    const expectedRevision = Number(body.revision);
    const now = Number(body.now);
    return this.transaction(() => {
      const row = this.first<PriceRuleRow>('SELECT * FROM price_rules WHERE id = ? AND owner_id = ?', ruleId, ownerId);
      if (!row) throw new DispatcherError(404, 'No such price rule.');
      this.assertPriceOwner(ownerId, Boolean(row.simulation));
      if (row.revision !== expectedRevision) throw new DispatcherError(409, 'The price rule changed. Reload and try again.');
      if (row.state === 'disabled') return { disabled: true, revision: row.revision };
      if (row.state === 'triggered') throw new DispatcherError(409, 'This one-shot rule already fired; rearm it to create a new revision.');
      const revision = row.revision + 1;
      this.state.storage.sql.exec(
        "UPDATE price_rules SET state = 'disabled', revision = ?, activated_at = ?, blocked_reason = NULL, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?",
        revision, now, now, ruleId, ownerId, expectedRevision,
      );
      const disabled = { ...row, state: 'disabled' as const, revision, activated_at: now, updated_at: now };
      this.recordPriceRevision(disabled, now, row.first_session_date);
      this.syncPriceListingWork(row.listing_key, now);
      return { disabled: true, revision };
    }, now);
  }

  private async recoverBlockedPriceRule(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ownerId = String(body.ownerId ?? '');
    const ruleId = String(body.ruleId ?? '');
    const requestId = String(body.requestId ?? '');
    const expectedRevision = Number(body.revision);
    const now = Number(body.now);
    if (!ownerId || !ruleId || !requestId || requestId.length > 128 ||
        !Number.isInteger(expectedRevision) || expectedRevision < 1 || !Number.isSafeInteger(now)) {
      throw new DispatcherError(400, 'An owner, rule revision, stable request ID, and recovery time are required.');
    }
    if (body.acknowledgeUnknownReadiness !== true) {
      throw new DispatcherError(422, 'Explicitly acknowledge one retry while provider readiness is unknown.');
    }

    const hash = await sha256({
      type: 'recover-blocked-price-rule', ruleId, revision: expectedRevision, acknowledgeUnknownReadiness: true,
    });
    return this.transaction(() => {
      const prior = this.first<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_requests WHERE owner_id = ? AND request_id = ?',
        ownerId,
        requestId,
      );
      if (prior) {
        if (prior.request_hash !== hash) throw new DispatcherError(409, 'This request ID was used for a different recovery.');
        return JSON.parse(prior.response_json) as Record<string, unknown>;
      }

      const row = this.first<PriceRuleRow>(
        'SELECT * FROM price_rules WHERE id = ? AND owner_id = ?', ruleId, ownerId,
      );
      if (!row) throw new DispatcherError(404, 'No such price condition.');
      const selection = this.currentDailyProvider();
      this.assertPriceOwner(ownerId, Boolean(row.simulation));
      if (row.revision !== expectedRevision) throw new DispatcherError(409, 'The price condition changed. Reload before recovering it.');
      if (row.state !== 'blocked') {
        throw new DispatcherError(409, 'Only a blocked Alpha Vantage provider failure can be recovered this way.');
      }

      const work = this.first<PriceListingWorkRow>(
        'SELECT * FROM price_listing_work WHERE listing_key = ?', row.listing_key,
      );
      const legacyBlockedReason = row.blocked_reason === ALPHA_KEY_OR_ENTITLEMENT_FAILURE;
      const exactSplitsResponseRejection = isRecoverableAlphaSplitsResponseRejection({
        provider: work?.data_provider,
        blockedReason: row.blocked_reason,
        errorCode: work?.error_code,
        errorSummary: work?.error_summary,
      });
      if (!legacyBlockedReason && !exactSplitsResponseRejection) {
        throw new DispatcherError(409, 'Only a verified Alpha Vantage access failure or the saved SPLITS response rejection can be recovered this way.');
      }
      const choice = this.dailyProviderChoice('alpha-vantage', selection, now, row.listing_key);
      if (!choice.provider || selection.simulationOnly || row.simulation) {
        throw new DispatcherError(409, 'No eligible live daily provider is selected for this price condition.');
      }
      const legacyFailure = work?.error_code === 'provider_blocked' &&
        work.error_summary === ALPHA_KEY_OR_ENTITLEMENT_FAILURE;
      const structuredFailure = Boolean(work?.error_code && RECOVERABLE_ALPHA_FAILURES.has(
        work.error_code as DailyMarketDataFailureCategory,
      ));
      if (!work || work.status !== 'blocked' || work.data_provider !== 'alpha-vantage' ||
          !(legacyFailure || (legacyBlockedReason && structuredFailure) || exactSplitsResponseRejection)) {
        throw new DispatcherError(409, 'The saved provider failure is not eligible for technical recovery.');
      }

      const affected = this.query<PriceRuleRow>(
        "SELECT * FROM price_rules WHERE listing_key = ? AND owner_id = ? AND state = 'blocked' AND blocked_reason = ?",
        row.listing_key,
        ownerId,
        row.blocked_reason,
      );
      if (!affected.some((candidate) => candidate.id === row.id)) {
        throw new DispatcherError(409, 'The blocked condition is no longer eligible for recovery.');
      }
      for (const candidate of affected) {
        const item = this.first<{ owner_id: string; state: string }>(
          'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', candidate.item_id,
        );
        if (!this.isPriceOwnerAllowed(candidate.owner_id, Boolean(candidate.simulation)) ||
            candidate.data_provider !== 'alpha-vantage' || candidate.simulation !== row.simulation ||
            candidate.security_identity_type !== work.security_identity_type ||
            candidate.security_identity_value !== work.security_identity_value ||
            candidate.expected_issuer_name !== work.expected_issuer_name ||
            !item || item.owner_id !== ownerId || item.state !== 'active') {
          throw new DispatcherError(409, 'A blocked condition sharing this listing needs review before recovery.');
        }
      }

      for (const candidate of affected) {
        this.state.storage.sql.exec(
          "UPDATE price_rules SET state = 'active', blocked_reason = NULL, updated_at = ? " +
            'WHERE id = ? AND owner_id = ? AND revision = ? AND state = \'blocked\' AND blocked_reason = ?',
          now, candidate.id, ownerId, candidate.revision, row.blocked_reason,
        );
      }

      const dueAt = this.nextPriceWorkAt(row.listing_key);
      if (dueAt === null) throw new DispatcherError(409, 'The original eligible session cannot be resolved safely.');
      const nextCheckAt = Math.max(now, dueAt, choice.nextAllowedAt ?? 0);
      this.state.storage.sql.exec(
        "UPDATE price_listing_work SET status = 'active', next_check_at = ?, claim_token = NULL, claim_until = NULL, updated_at = ? " +
          "WHERE listing_key = ? AND status = 'blocked' AND error_code = ?",
        nextCheckAt, now, row.listing_key, work.error_code,
      );

      const result = {
        recovered: true,
        ruleId: row.id,
        revision: row.revision,
        affectedRuleCount: affected.length,
        nextCheckAt,
      };
      this.state.storage.sql.exec(
        'INSERT INTO idempotency_requests(owner_id, request_id, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)',
        ownerId, requestId, hash, JSON.stringify(result), now,
      );
      return result;
    }, now);
  }

  private async revalidateDailyProviderDenial(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const provider = typeof body.provider === 'string' ? body.provider : '';
    const now = Number(body.now);
    if (!['alpha-vantage', 'alpaca', 'twelvedata', 'finnhub'].includes(provider) || !Number.isSafeInteger(now)) {
      throw new DispatcherError(400, 'A supported provider and revalidation time are required.');
    }
    if (body.confirmCorrectedConfiguration !== true) {
      throw new DispatcherError(422, 'Confirm that the provider configuration was corrected before clearing its denial.');
    }

    const denialKey = `${PROVIDER_UNAVAILABLE_PREFIX}${provider}`;
    const stored = this.first<{ value: string }>('SELECT value FROM dispatcher_meta WHERE key = ?', denialKey);
    if (!stored) return {
      cleared: false, provider, requeuedListingCount: 0, requeuedRuleCount: 0, skippedBlockedRuleCount: 0,
    };

    const persistentCategories = new Set([
      'provider_credentials_rejected', 'provider_endpoint_entitlement', 'provider_access_forbidden',
    ]);
    let category: string;
    try {
      const denial = JSON.parse(stored.value) as { category?: unknown };
      category = typeof denial.category === 'string' ? denial.category : '';
    } catch {
      throw new DispatcherError(409, 'The saved provider denial is malformed and needs operator review.');
    }
    if (!persistentCategories.has(category)) {
      throw new DispatcherError(409, 'Only a saved credential or entitlement denial can be cleared this way.');
    }

    const selection = this.currentDailyProvider();
    const configuredOwner = this.configuredPriceOwnerId();
    const candidates = this.dailyProviderCandidates('alpha-vantage', selection);
    if (!configuredOwner || selection.simulationOnly ||
        !candidates.some((candidate) => candidate.name === provider)) {
      throw new DispatcherError(409, 'The live owner and corrected provider gates must be enabled before revalidation.');
    }

    return this.transaction(() => {
      const current = this.first<{ value: string }>('SELECT value FROM dispatcher_meta WHERE key = ?', denialKey);
      if (!current) return {
        cleared: false, provider, requeuedListingCount: 0, requeuedRuleCount: 0, skippedBlockedRuleCount: 0,
      };
      if (current.value !== stored.value) {
        throw new DispatcherError(409, 'The provider denial changed during revalidation. Review the latest failure first.');
      }
      this.state.storage.sql.exec('DELETE FROM dispatcher_meta WHERE key = ?', denialKey);

      let requeuedListingCount = 0;
      let requeuedRuleCount = 0;
      let skippedBlockedRuleCount = 0;
      const diagnosticPrefix = `Daily price source failure: provider=${provider}; category=${category};`;
      const blockedWorks = this.query<PriceListingWorkRow>(
        "SELECT * FROM price_listing_work WHERE status = 'blocked' AND error_code = ?",
        category,
      );
      for (const work of blockedWorks) {
        if (work.data_provider !== 'alpha-vantage' || !work.error_summary?.startsWith(diagnosticPrefix)) continue;
        const blockedRules = this.query<PriceRuleRow>(
          "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'blocked' ORDER BY first_session_date, created_at",
          work.listing_key,
        );
        const rules: PriceRuleRow[] = [];
        for (const rule of blockedRules) {
          const cause = this.first<{ value: string }>(
            'SELECT value FROM dispatcher_meta WHERE key = ?', this.ruleBlockCauseKey(rule.id, rule.revision),
          )?.value;
          let matchingCause = false;
          if (cause) {
            try {
              const parsed = JSON.parse(cause) as {
                version?: unknown; provider?: unknown; category?: unknown;
                diagnosticSummary?: unknown; revision?: unknown;
              };
              matchingCause = parsed.version === 1 && parsed.provider === provider &&
                parsed.category === category && parsed.diagnosticSummary === work.error_summary &&
                parsed.revision === rule.revision;
            } catch {
              matchingCause = false;
            }
          }
          if (!matchingCause) {
            skippedBlockedRuleCount += 1;
            continue;
          }
          if (rule.owner_id !== configuredOwner || rule.simulation || rule.data_provider !== 'alpha-vantage' ||
              !this.isPriceOwnerAllowed(rule.owner_id, Boolean(rule.simulation)) ||
              !rule.security_identity_type || !rule.security_identity_value || !rule.expected_issuer_name ||
              rule.security_identity_type !== work.security_identity_type ||
              rule.security_identity_value !== work.security_identity_value ||
              rule.expected_issuer_name !== work.expected_issuer_name) {
            skippedBlockedRuleCount += 1;
            continue;
          }
          const item = this.first<{ owner_id: string; state: string }>(
            'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', rule.item_id,
          );
          if (!item || item.owner_id !== configuredOwner || item.state !== 'active') {
            skippedBlockedRuleCount += 1;
            continue;
          }
          rules.push(rule);
        }
        if (rules.length === 0) continue;

        let dueAt = Number.POSITIVE_INFINITY;
        let calendarSafe = true;
        for (const rule of rules) {
          try {
            const session = rule.processed_through_session_date
              ? nextTradingSessionAfter(rule.processed_through_session_date)
              : firstEligibleSession(rule.activated_at);
            dueAt = Math.min(dueAt, priceCheckAt(session.sessionDate));
          } catch {
            calendarSafe = false;
            break;
          }
        }
        if (!calendarSafe || !Number.isFinite(dueAt)) {
          skippedBlockedRuleCount += rules.length;
          continue;
        }
        this.clearProviderRetryState(work.listing_key, provider);
        const choice = this.dailyProviderChoice('alpha-vantage', selection, now, work.listing_key);
        if (!choice.provider) {
          skippedBlockedRuleCount += rules.length;
          continue;
        }

        const nextCheckAt = Math.max(now + 1_000, dueAt, choice.nextAllowedAt ?? now);
        const summary = `The ${provider} access denial was cleared after explicit configuration revalidation; the normal provider chain will resume at its next eligible deadline.`;
        let requeuedForWork = 0;
        for (const rule of rules) {
          const updated = this.state.storage.sql.exec(
            "UPDATE price_rules SET state = 'active', blocked_reason = ?, updated_at = ? " +
              "WHERE id = ? AND revision = ? AND state = 'blocked'",
            summary, now, rule.id, rule.revision,
          );
          if (updated.rowsWritten > 0) {
            this.state.storage.sql.exec(
              'DELETE FROM dispatcher_meta WHERE key = ?', this.ruleBlockCauseKey(rule.id, rule.revision),
            );
            requeuedForWork += 1;
          } else {
            skippedBlockedRuleCount += 1;
          }
        }
        if (requeuedForWork === 0) continue;
        const activatedWork = this.state.storage.sql.exec(
          "UPDATE price_listing_work SET status = 'active', next_check_at = ?, claim_token = NULL, claim_until = NULL, " +
            "error_code = 'provider_revalidated', error_summary = ?, updated_at = ? " +
            "WHERE listing_key = ? AND status = 'blocked' AND error_code = ?",
          nextCheckAt, summary, now, work.listing_key, category,
        );
        if (activatedWork.rowsWritten > 0) {
          requeuedListingCount += 1;
          requeuedRuleCount += requeuedForWork;
        }
      }
      return {
        cleared: true, provider, category, requeuedListingCount, requeuedRuleCount, skippedBlockedRuleCount,
      };
    }, now);
  }

  private getEmailPreference(ownerId: string): { enabled: boolean } {
    const row = this.first<{ enabled: number }>(
      'SELECT enabled FROM email_preferences WHERE owner_id = ?', ownerId,
    );
    return { enabled: row ? row.enabled === 1 : true };
  }

  private async setEmailPreference(body: Record<string, unknown>): Promise<{ enabled: boolean; inFlight: number }> {
    const ownerId = String(body.ownerId);
    const enabled = body.enabled === true;
    const now = Number(body.now);
    return this.transaction(async () => {
      const inFlight = this.first<{ count: number }>(
        "SELECT COUNT(*) AS count FROM email_deliveries WHERE owner_id = ? AND state = 'sending'",
        ownerId,
      )?.count ?? 0;
      this.state.storage.sql.exec(
        'INSERT INTO email_preferences(owner_id, enabled, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(owner_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at',
        ownerId,
        enabled ? 1 : 0,
        now,
      );
      if (!enabled) {
        this.state.storage.sql.exec(
          "UPDATE email_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'email_disabled', error_summary = 'Email reminders are disabled.' " +
            "WHERE owner_id = ? AND state = 'pending'",
          ownerId,
        );
      }
      return { enabled, inFlight: enabled ? 0 : inFlight };
    }, now);
  }

  private async deleteItem(body: Record<string, unknown>): Promise<{ deleted: boolean; inFlight: number }> {
    const ownerId = String(body.ownerId);
    const itemId = String(body.itemId);
    const now = Number(body.now);
    return this.transaction(async () => {
      const row = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', itemId,
      );
      if (row && row.owner_id !== ownerId) throw new DispatcherError(404, 'No such active item.');
      if (row?.state === 'deleted') return { deleted: true, inFlight: this.inFlightCount(itemId) };
      this.state.storage.sql.exec(
        'INSERT INTO scheduler_items(item_id, owner_id, state, revision, deleted_at, updated_at) VALUES (?, ?, \'deleted\', 1, ?, ?) ' +
          "ON CONFLICT(item_id) DO UPDATE SET state = 'deleted', revision = scheduler_items.revision + 1, deleted_at = excluded.deleted_at, updated_at = excluded.updated_at",
        itemId,
        ownerId,
        now,
        now,
      );
      this.state.storage.sql.exec(
        "UPDATE review_reminders SET state = 'cancelled', revision = revision + 1, updated_at = ? " +
          "WHERE owner_id = ? AND item_id = ? AND state = 'scheduled'",
        now,
        ownerId,
        itemId,
      );
      this.state.storage.sql.exec(
        "UPDATE email_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
          "error_code = 'item_deleted', error_summary = 'The item was deleted before the send began.' " +
          "WHERE owner_id = ? AND item_id = ? AND state = 'pending'",
        ownerId,
        itemId,
      );
      const priceListings = this.query<{ listing_key: string }>(
        'SELECT DISTINCT listing_key FROM price_rules WHERE owner_id = ? AND item_id = ? AND state IN (\'active\',\'blocked\')',
        ownerId,
        itemId,
      );
      this.state.storage.sql.exec(
        "UPDATE price_rules SET state = 'disabled', revision = revision + 1, blocked_reason = 'The saved item was deleted.', updated_at = ? " +
          "WHERE owner_id = ? AND item_id = ? AND state IN ('active','blocked')",
        now,
        ownerId,
        itemId,
      );
      for (const listing of priceListings) this.syncPriceListingWork(listing.listing_key, now);
      return { deleted: true, inFlight: this.inFlightCount(itemId) };
    }, now);
  }

  private inFlightCount(itemId: string): number {
    return this.first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM email_deliveries WHERE item_id = ? AND state = 'sending'", itemId,
    )?.count ?? 0;
  }

  async alarm(): Promise<void> {
    await this.ready;
    const now = this.clock.now();
    // The alarm currently executing no longer provides a future wakeup.
    // Persist recovery before the first D1/provider await, so even an abrupt
    // termination (which cannot reach catch) leaves unfinished work armed.
    // Failure to persist this alarm must escape to the platform's retries.
    await this.scheduleRecovery(now);
    try {
      await this.materializeDue(now);
      await this.materializePriceMonitorAlerts(now);
      const due = this.query<{ id: string }>(
        "SELECT id FROM email_deliveries WHERE (state = 'pending' AND next_attempt_at <= ?) OR " +
          "(state = 'sending' AND recovery_at <= ?) ORDER BY COALESCE(next_attempt_at, recovery_at) LIMIT ?",
        now,
        now,
        BATCH_LIMIT,
      );
      for (const row of due) await this.processEmail(row.id, this.clock.now());
      const pushDue = this.query<{ id: string }>(
        "SELECT id FROM push_deliveries WHERE (state = 'pending' AND next_attempt_at <= ?) OR " +
          "(state = 'sending' AND recovery_at <= ?) ORDER BY COALESCE(next_attempt_at, recovery_at) LIMIT ?",
        now,
        now,
        BATCH_LIMIT,
      );
      for (const row of pushDue) await this.processPush(row.id, this.clock.now());
      await this.processDuePriceWork(this.clock.now());
      await this.transaction(() => {
        this.state.storage.sql.exec("DELETE FROM dispatcher_meta WHERE key = 'recovery_after'");
        this.state.storage.sql.exec("DELETE FROM dispatcher_meta WHERE key = 'recovery_attempt'");
      }, this.clock.now());
    } catch {
      // Keep the recovery deadline armed above. The next invocation advances
      // its persisted backoff; a successful pass clears it and reconciles the
      // exact next business deadline, or removes the alarm when work is done.
      console.error(JSON.stringify({ event: 'dispatcher_alarm_failure' }));
    }
  }

  private async processDuePriceWork(now: number): Promise<void> {
    if (this.env.DISPATCHER_TEST_MODE === 'true' &&
        this.testSuppressPriceWorkUntil !== null && this.testSuppressPriceWorkUntil > now) return;
    const due = this.query<PriceListingWorkRow>(
      "SELECT * FROM price_listing_work WHERE status = 'active' AND next_check_at <= ? " +
        'AND (claim_until IS NULL OR claim_until <= ?) ORDER BY next_check_at LIMIT ?',
      now,
      now,
      PRICE_WORK_LIMIT,
    );
    for (const work of due) await this.processPriceListing(work.listing_key, now);
  }

  private async reservePriceRequests(provider: string, now: number, requests: number): Promise<number | null> {
    const rollingDayWindowMs = 24 * 60 * 60_000;
    let retryAt: number | null = null;
    await this.transaction(() => {
      const reservationKey = PROVIDER_REQUEST_RESERVATION_KEYS[provider] ?? `price_request_reservations_${provider}`;
      const storedValues = [
        this.first<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', reservationKey,
        )?.value,
        ...(provider === 'alpha-vantage'
          ? [this.first<{ value: string }>(
              'SELECT value FROM dispatcher_meta WHERE key = ?', 'price_request_reservations',
            )?.value]
          : []),
      ].filter((value): value is string => Boolean(value));
      const uniqueReservations = new Map<string, PriceRequestReservation>();
      for (const stored of storedValues) {
        try {
          const parsed: unknown = JSON.parse(stored);
          if (!Array.isArray(parsed) || parsed.some((entry: unknown) => !isPriceRequestReservation(entry))) {
            throw new TypeError('Invalid saved provider request reservations.');
          }
          for (const entry of parsed as PriceRequestReservation[]) {
            uniqueReservations.set(String(entry.at) + ':' + String(entry.count), entry);
          }
        } catch {
          retryAt = now + rollingDayWindowMs;
          return;
        }
      }

      const retained = [...uniqueReservations.values()]
        .filter((entry) => entry.at > now || entry.at > now - rollingDayWindowMs)
        .sort((left, right) => left.at - right.at);
      const retry = requestBudgetRetryAt(retained, provider, now, requests);
      if (retry !== null) {
        retryAt = retry;
        return;
      }
      retained.push({ at: now, count: requests });
      const serialized = JSON.stringify(retained);
      const keys = provider === 'alpaca'
        ? [reservationKey]
        : [reservationKey, 'price_request_reservations'];
      for (const key of keys) {
        this.state.storage.sql.exec(
          'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ' +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, serialized,
        );
      }
    }, now);
    return retryAt;
  }

  private priceRequestBudgetRetryAt(provider: string, now: number, requests: number): number | null {
    const rollingDayWindowMs = 24 * 60 * 60_000;
    const reservationKey = PROVIDER_REQUEST_RESERVATION_KEYS[provider] ?? `price_request_reservations_${provider}`;
    const storedValues = [
      this.first<{ value: string }>('SELECT value FROM dispatcher_meta WHERE key = ?', reservationKey)?.value,
      ...(provider === 'alpha-vantage'
        ? [this.first<{ value: string }>('SELECT value FROM dispatcher_meta WHERE key = ?', 'price_request_reservations')?.value]
        : []),
    ].filter((value): value is string => Boolean(value));
    const uniqueReservations = new Map<string, PriceRequestReservation>();
    for (const stored of storedValues) {
      try {
        const parsed: unknown = JSON.parse(stored);
        if (!Array.isArray(parsed) || parsed.some((entry: unknown) => !isPriceRequestReservation(entry))) {
          return now + rollingDayWindowMs;
        }
        for (const entry of parsed as PriceRequestReservation[]) {
          uniqueReservations.set(String(entry.at) + ':' + String(entry.count), entry);
        }
      } catch {
        return now + rollingDayWindowMs;
      }
    }
    const retained = [...uniqueReservations.values()]
      .filter((entry) => entry.at > now || entry.at > now - rollingDayWindowMs)
      .sort((left, right) => left.at - right.at);
    return requestBudgetRetryAt(retained, provider, now, requests);
  }

  private async deferClaimedPriceListing(
    listingKey: string,
    claimToken: string,
    primaryProvider: string,
    nextCheckAt: number,
    code: string,
    summary: string,
    now: number,
    workError?: { code: string; summary: string },
    failedThroughSession?: string,
  ): Promise<void> {
    await this.transaction(() => {
      const changed = this.state.storage.sql.exec(
        "UPDATE price_listing_work SET data_provider = ?, next_check_at = ?, claim_token = NULL, claim_until = NULL, " +
          'error_code = ?, error_summary = ?, updated_at = ? ' +
          "WHERE listing_key = ? AND status = 'active' AND claim_token = ?",
        primaryProvider, Math.max(now + 1_000, nextCheckAt), workError?.code ?? code,
        workError?.summary ?? summary, now, listingKey, claimToken,
      );
      if (changed.rowsWritten > 0) {
        if (failedThroughSession) this.recordPriceOutage(listingKey, failedThroughSession, now);
        this.state.storage.sql.exec(
          "UPDATE price_rules SET blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = 'active'",
          summary, now, listingKey,
        );
      }
    }, now);
  }

  private async loadPriceAccounts(rules: { item_id: string }[]): Promise<Map<string, PriceAccountRow>> {
    const itemIds = [...new Set(rules.map((rule) => rule.item_id))];
    if (itemIds.length === 0) return new Map();
    const placeholders = itemIds.map(() => '?').join(', ');
    const response = await this.env.DB.prepare(
      'SELECT i.id AS item_id, i.user_id AS owner_id, i.symbol, i.display_name, i.deleted_at, ' +
        'u.email, u.email_verified, u.status AS account_status, s.default_price_alert_channels FROM investment_items i ' +
        'JOIN users u ON u.id = i.user_id LEFT JOIN user_settings s ON s.user_id = u.id ' +
        'WHERE i.id IN (' + placeholders + ')',
    ).bind(...itemIds).all<PriceAccountRow>();
    return new Map(response.results.map((row) => [row.item_id, row]));
  }

  private async markClaimedPriceFallback(
    listingKey: string,
    claimToken: string,
    summary: string,
    now: number,
  ): Promise<boolean> {
    return this.transaction(() => {
      const changed = this.state.storage.sql.exec(
        'UPDATE price_listing_work SET error_code = \'provider_fallback\', error_summary = ?, updated_at = ? ' +
          'WHERE listing_key = ? AND status = \'active\' AND claim_token = ?',
        summary, now, listingKey, claimToken,
      );
      if (changed.rowsWritten > 0) {
        this.state.storage.sql.exec(
          'UPDATE price_rules SET blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = \'active\'',
          summary, now, listingKey,
        );
      }
      return changed.rowsWritten > 0;
    }, now);
  }

  private async recordProviderCooldownForFallback(
    provider: string,
    listingKey: string,
    claimToken: string,
    now: number,
    retryAfterMs: number | null,
    providerQuota: boolean,
    retryDelayMs: number | null,
    diagnostic: { code: DailyMarketDataFailureCategory; summary: string },
  ): Promise<void> {
    const retryNow = Math.max(now, this.clock.now());
    const retryAfterWait = retryAfterMs !== null && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
      ? Math.max(1_000, retryAfterMs)
      : null;
    const waitMs = providerQuota
      ? retryAfterWait ?? PRICE_QUOTA_DEFAULT_COOLDOWN_MS
      : Math.max(retryDelayMs ?? PRICE_RETRY_DELAYS_MS[0]!, retryAfterWait ?? 0);
    const requestedUntil = retryNow + waitMs;
    const providerKey = this.providerCooldownKey(provider);
    if (!providerKey) return;
    const priorUntil = this.priceProviderCooldownUntil(provider, retryNow) ?? 0;
    const cooldownUntil = Number.isSafeInteger(requestedUntil)
      ? Math.max(priorUntil, requestedUntil)
      : Math.max(priorUntil, retryNow + (providerQuota ? PRICE_QUOTA_DEFAULT_COOLDOWN_MS : PRICE_RETRY_DELAYS_MS[0]!));
    await this.transaction(() => {
      this.state.storage.sql.exec(
        'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        providerKey, String(cooldownUntil),
      );
      const summary = `${provider} is cooling down; the full verified provider chain will resume at its next eligible deadline.`;
      const claimedWorkUpdate = this.state.storage.sql.exec(
        'UPDATE price_listing_work SET error_code = \'provider_fallback\', error_summary = ?, ' +
          'next_check_at = ?, updated_at = ? WHERE listing_key = ? AND claim_token = ?',
        summary, retryNow + PRICE_FETCH_LEASE_MS, retryNow, listingKey, claimToken,
      );
      this.state.storage.sql.exec(
        'UPDATE price_rules SET blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = \'active\'',
        summary, retryNow, listingKey,
      );
      const otherListings = this.query<{ listing_key: string }>(
        "SELECT DISTINCT listing_key FROM price_listing_work WHERE status = 'active' AND listing_key != ? AND claim_token IS NULL",
        listingKey,
      );
      const selection = this.currentDailyProvider();
      const deferredCode = providerQuota && provider === 'alpha-vantage'
        ? 'provider_quota'
        : diagnostic.code;
      for (const row of otherListings) {
        this.syncPriceListingWork(row.listing_key, retryNow);
        const current = this.first<PriceListingWorkRow>(
          'SELECT * FROM price_listing_work WHERE listing_key = ?', row.listing_key,
        );
        if (!current || current.status !== 'active' || current.claim_token !== null) continue;
        const choice = this.dailyProviderChoice(current.data_provider, selection, retryNow, row.listing_key);
        if (choice.provider?.name !== provider || choice.nextAllowedAt === null) continue;
        this.state.storage.sql.exec(
          "UPDATE price_listing_work SET next_check_at = MAX(COALESCE(next_check_at, 0), ?), error_code = ?, " +
            'error_summary = ?, updated_at = ? WHERE listing_key = ? AND status = \'active\' AND claim_token IS NULL',
          choice.nextAllowedAt, deferredCode, diagnostic.summary, retryNow, row.listing_key,
        );
      }
      if (claimedWorkUpdate.rowsWritten === 0) {
        const current = this.first<PriceListingWorkRow>(
          'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
        );
        if (current?.status === 'active' && current.claim_token === null && current.data_provider === provider) {
          const choice = this.dailyProviderChoice(current.data_provider, selection, retryNow, listingKey);
          if (choice.provider?.name === provider && choice.nextAllowedAt !== null) {
            this.state.storage.sql.exec(
              "UPDATE price_listing_work SET next_check_at = MAX(COALESCE(next_check_at, 0), ?), error_code = ?, " +
                'error_summary = ?, updated_at = ? WHERE listing_key = ? AND status = \'active\' AND claim_token IS NULL',
              choice.nextAllowedAt, deferredCode, diagnostic.summary, retryNow, listingKey,
            );
          }
        }
      }
    }, retryNow);
  }

  private async fetchValidatedProviderData(
    provider: DailyMarketDataProvider,
    identity: Omit<DailyBarRequest, 'sessions'>,
    sessions: USRegularSession[],
    work: PriceListingWorkRow,
  ): Promise<{ splits: DailyCorporateAction[]; history: DailyPriceHistory }> {
    const request: DailyBarRequest = { ...identity, sessions };
    const splits = await provider.getSplitEvents(request);
    this.validateSplitEvents(splits);
    const history = await provider.getDailyBars(request);
    this.validatePriceHistory(history, work, sessions, provider.name);
    return { splits, history };
  }

  private async bindAndApplyPriceHistory(
    listingKey: string,
    claimToken: string,
    history: DailyPriceHistory,
    splits: DailyCorporateAction[],
    sessions: USRegularSession[],
    rules: PriceRuleRow[],
    accounts: Map<string, PriceAccountRow>,
    simulation: boolean,
    now: number,
  ): Promise<void> {
    if (history.securityIdentity && ['alpha-vantage', 'alpaca', 'twelvedata'].includes(history.provider)) {
      const mapped = await this.bindProviderIdentity(
        listingKey, claimToken, history.provider, history.securityIdentity.scheme,
        history.securityIdentity.value, history.securityIdentity.issuerName, now,
      );
      if (!mapped) {
        await this.blockPriceListing(listingKey,
          'The saved security’s identity changed for this provider; price evaluation is blocked for review.', now,
          undefined, claimToken);
        return;
      }
    }
    await this.applyPriceHistory(listingKey, claimToken, history, splits, sessions, rules, accounts, simulation, now);
  }

  private async processPriceListing(listingKey: string, now: number): Promise<void> {
    const selection = this.currentDailyProvider();
    const work = this.first<PriceListingWorkRow>(
      'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
    );
    let rules = this.query<PriceRuleRow>(
      "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' ORDER BY first_session_date, created_at",
      listingKey,
    );
    if (!work || work.status !== 'active') return;
    if (rules.length === 0) {
      await this.transaction(() => this.syncPriceListingWork(listingKey, now), now);
      return;
    }
    const primaryProvider = rules[0]!.data_provider;
    if (selection.provider && selection.provider.name !== primaryProvider) {
      await this.blockPriceListing(listingKey, selection.blockedReason ??
        'The active price rule no longer matches the configured primary daily data provider.', now);
      return;
    }
    const unauthorized = rules.filter((rule) => !this.isPriceOwnerAllowed(rule.owner_id, Boolean(rule.simulation)));
    if (unauthorized.length > 0) {
      await this.transaction(() => {
        for (const rule of unauthorized) {
          this.state.storage.sql.exec(
            "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ? AND revision = ? AND state = 'active'",
            'This live price rule is not owned by the configured account and cannot use provider data.',
            now, rule.id, rule.revision,
          );
        }
        this.syncPriceListingWork(listingKey, now);
      }, now);
      rules = this.query<PriceRuleRow>(
        "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' ORDER BY first_session_date, created_at",
        listingKey,
      );
    }
    if (rules.length === 0) return;
    if (rules.some((rule) => !rule.security_identity_type || !rule.security_identity_value ||
        !rule.expected_issuer_name || rule.security_identity_type !== work.security_identity_type ||
        rule.security_identity_value !== work.security_identity_value ||
        rule.expected_issuer_name !== work.expected_issuer_name)) {
      await this.blockPriceListing(listingKey,
        'Saved security identity is missing or ambiguous; no provider data was requested.', now);
      return;
    }

    const choice = this.dailyProviderChoice(primaryProvider, selection, now, listingKey);
    if (!choice.provider) {
      await this.blockPriceListing(listingKey,
        selection.fallbackBlockedReason ?? selection.blockedReason ?? 'No verified daily market-data provider is available.', now);
      return;
    }
    if (choice.nextAllowedAt !== null && choice.nextAllowedAt > now) {
      const fallbackWait = choice.waitKind === 'request_budget'
        ? `${choice.provider.name} is waiting for request capacity; the scheduler will retry at the next provider deadline.`
        : choice.provider.name !== primaryProvider
          ? `${choice.provider.name} is cooling down; the scheduler will retry at the next provider deadline.`
          : selection.fallbackBlockedReason ?? 'The daily market-data provider is cooling down; the scheduler will retry automatically.';
      await this.transaction(() => {
        this.state.storage.sql.exec(
          'UPDATE price_listing_work SET data_provider = ?, next_check_at = ?, claim_token = NULL, claim_until = NULL, ' +
            'error_code = ?, error_summary = ?, updated_at = ? WHERE listing_key = ? AND status = \'active\'',
          primaryProvider, choice.nextAllowedAt, choice.waitKind ?? 'provider_cooldown', fallbackWait, now, listingKey,
        );
        this.state.storage.sql.exec(
          'UPDATE price_rules SET blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = \'active\'',
          fallbackWait, now, listingKey,
        );
      }, now);
      return;
    }

    const claimToken = crypto.randomUUID();
    const claimed = await this.transaction(() => {
      const current = this.first<PriceListingWorkRow>(
        'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
      );
      if (!current || current.status !== 'active' || (current.claim_until !== null && current.claim_until > now)) return false;
      const active = this.first<{ count: number }>(
        "SELECT COUNT(*) AS count FROM price_rules WHERE listing_key = ? AND state = 'active'", listingKey,
      )?.count ?? 0;
      if (active === 0) {
        this.clearProviderRetryState(listingKey);
        this.state.storage.sql.exec('DELETE FROM price_listing_work WHERE listing_key = ?', listingKey);
        return false;
      }
      this.state.storage.sql.exec(
        'UPDATE price_listing_work SET data_provider = ?, next_check_at = ?, claim_token = ?, claim_until = ?, updated_at = ? WHERE listing_key = ?',
        primaryProvider, now + PRICE_FETCH_LEASE_MS, claimToken, now + PRICE_FETCH_LEASE_MS, now, listingKey,
      );
      return true;
    }, now);
    if (!claimed) return;
    const claimedWork = { ...work, data_provider: primaryProvider, claim_token: claimToken };

    rules = this.query<PriceRuleRow>(
      "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' ORDER BY first_session_date, created_at",
      listingKey,
    );
    let latest: USRegularSession | null;
    try {
      latest = latestPublishedSession(now);
    } catch (error) {
      await this.blockPriceListing(listingKey, error instanceof Error ? error.message : 'The calendar range is unsupported.', now);
      return;
    }
    if (!latest || rules.length === 0) {
      await this.transaction(() => this.syncPriceListingWork(listingKey, now), now);
      return;
    }

    let firstNeeded: USRegularSession | null = null;
    for (const rule of rules) {
      try {
        const next = rule.processed_through_session_date
          ? nextTradingSessionAfter(rule.processed_through_session_date)
          : firstEligibleSession(rule.activated_at);
        if (next.sessionDate <= latest.sessionDate && (!firstNeeded || next.sessionDate < firstNeeded.sessionDate)) firstNeeded = next;
      } catch (error) {
        await this.blockPriceListing(listingKey, error instanceof Error ? error.message : 'The calendar range is unsupported.', now);
        return;
      }
    }
    if (!firstNeeded) {
      await this.transaction(() => this.syncPriceListingWork(listingKey, now), now);
      return;
    }
    let expectedSessions: USRegularSession[];
    try {
      expectedSessions = sessionsFrom(firstNeeded.sessionDate, latest.sessionDate, PRICE_WINDOW_LIMIT);
    } catch (error) {
      await this.blockPriceListing(listingKey, error instanceof Error ? error.message : 'The calendar window is unsupported.', now);
      return;
    }
    if (expectedSessions.length === 0) {
      await this.transaction(() => this.syncPriceListingWork(listingKey, now), now);
      return;
    }

    let accounts: Map<string, PriceAccountRow>;
    try {
      accounts = await this.loadPriceAccounts(rules);
    } catch {
      await this.retryPriceListing(listingKey, claimToken, 'account_lookup_failed',
        'Could not verify the owner and email state for this price event.', now);
      return;
    }

    let selectedProvider = choice.provider;
    const providerCandidates = this.dailyProviderCandidates(primaryProvider, selection);
    const waitCandidates: Array<{ deadline: number; kind: 'provider_cooldown' | 'request_budget' }> = [];
    let providerReserved = false;
    for (const candidate of [selectedProvider, ...providerCandidates.filter((item) => item.name !== selectedProvider.name)]) {
      if (this.providerIsPersistentlyUnavailable(candidate.name) ||
          this.providerRetryIsExhausted(candidate.name, listingKey)) continue;
      const readiness = this.dailyProviderReadiness(candidate, now, listingKey);
      if (readiness.nextAllowedAt !== null) {
        waitCandidates.push({ deadline: readiness.nextAllowedAt, kind: readiness.waitKind ?? 'provider_cooldown' });
        continue;
      }
      const candidateBudget = PRICE_REQUESTS_PER_PROVIDER[candidate.name] ?? (candidate.name === 'fake' ? 3 : 7);
      const reservedUntil = await this.reservePriceRequests(candidate.name, now, candidateBudget);
      if (reservedUntil === null) {
        selectedProvider = candidate;
        providerReserved = true;
        break;
      }
      waitCandidates.push({ deadline: reservedUntil, kind: 'request_budget' });
    }
    if (!providerReserved) {
      const wait = waitCandidates.sort((left, right) => left.deadline - right.deadline)[0];
      if (!wait) {
        await this.blockPriceListing(listingKey, 'No provider request budget is available.', now, undefined, claimToken);
        return;
      }
      const summary = wait.kind === 'request_budget'
        ? 'The application request budget is full; eligible provider work will resume when capacity opens.'
        : 'Eligible provider work will resume when the next provider cooldown ends.';
      await this.deferClaimedPriceListing(
        listingKey, claimToken, primaryProvider, wait.deadline, wait.kind, summary, now,
      );
      return;
    }
    const identity: Omit<DailyBarRequest, 'sessions'> = {
      symbol: claimedWork.symbol,
      exchange: claimedWork.exchange,
      mic: claimedWork.mic,
      currency: claimedWork.currency,
      corporateActionAsOfDate: Temporal.Instant.fromEpochMilliseconds(now)
        .toZonedDateTimeISO(US_EQUITY_TIME_ZONE).toPlainDate().toString(),
      savedSecurityIdentity: claimedWork.security_identity_type && claimedWork.security_identity_value && claimedWork.expected_issuer_name
        ? { type: claimedWork.security_identity_type, value: claimedWork.security_identity_value, issuerName: claimedWork.expected_issuer_name }
        : null,
    };

    const attemptedProviders = new Set<string>();
    const retryableProviders = new Set<string>();
    while (true) {
      try {
        attemptedProviders.add(selectedProvider.name);
        if (selectedProvider.name === 'alpaca' && this.env.DISPATCHER_TEST_MODE === 'true') {
          this.testAlpacaEvaluations += 1;
        }
        const fetched = await this.fetchValidatedProviderData(selectedProvider, identity, expectedSessions, claimedWork);
        await this.bindAndApplyPriceHistory(listingKey, claimToken, fetched.history, fetched.splits,
          expectedSessions, rules, accounts, selection.simulationOnly, now);
        this.clearProviderRetryState(listingKey);
        return;
      } catch (error) {
        const providerFailure = error instanceof DailyMarketDataUnavailable
          ? error
          : new DailyMarketDataUnavailable('The daily price response could not be validated.', false);
        const diagnostic = safeProviderFailureDiagnostic(selectedProvider.name, providerFailure);
        if (this.env.DISPATCHER_TEST_MODE !== 'true') {
          console.warn(JSON.stringify({
            event: 'daily_price_provider_failure', provider: selectedProvider.name, category: diagnostic.code,
            function: diagnostic.providerFunction, httpStatus: diagnostic.httpStatus,
            retryable: providerFailure.retryable, providerQuota: providerFailure.providerQuota,
          }));
        }

        const selectedIndex = providerCandidates.findIndex((candidate) => candidate.name === selectedProvider.name);
        const nextCandidates = selectedIndex < 0 ? [] : providerCandidates.slice(selectedIndex + 1);
        const providerFailureCanFallback = PROVIDER_FALLBACK_FAILURES.has(providerFailure.failureCategory) ||
          (providerFailure.failureCategory === 'provider_unavailable' &&
            (providerFailure.retryable || providerFailure.providerQuota));
        const mayFallback = providerFailureCanFallback && nextCandidates.length > 0;
        let retryState: { attempts: number; exhausted: boolean } | null = null;
        const globalCooldown = providerFailure.providerQuota ||
          diagnostic.code === 'provider_daily_quota' || diagnostic.code === 'provider_burst_limit' ||
          diagnostic.code === 'provider_transient';
        if (providerFailure.retryable || providerFailure.providerQuota) {
          retryState = await this.recordProviderRetryFailure(
            selectedProvider.name, listingKey, now, providerFailure.retryAfterMs, globalCooldown,
          );
        }
        const providerCanRetry = Boolean(retryState && !retryState.exhausted);
        if (providerCanRetry) retryableProviders.add(selectedProvider.name);
        if (globalCooldown) {
          const retryDelay = retryState
            ? PRICE_RETRY_DELAYS_MS[Math.min(retryState.attempts - 1, PRICE_RETRY_DELAYS_MS.length - 1)]!
            : null;
          await this.recordProviderCooldownForFallback(
            selectedProvider.name, listingKey, claimToken, now,
            providerFailure.retryAfterMs, providerFailure.providerQuota, retryDelay, diagnostic,
          );
        }
        if (this.providerFailureIsPersistent(providerFailure)) {
          await this.persistProviderUnavailable(selectedProvider.name, providerFailure, now);
        }
        if (mayFallback) {
          const sourceLabel = selectedProvider.name === 'alpaca' ? 'Alpaca SIP' : selectedProvider.name;
          const changed = await this.markClaimedPriceFallback(
            listingKey, claimToken,
            `${sourceLabel} did not provide usable market data; trying the next verified daily source.`, now,
          );
          if (!changed) return;

          const waits: Array<{ deadline: number; kind: 'provider_cooldown' | 'request_budget' }> = [];
          let alternative: DailyMarketDataProvider | null = null;
          for (const candidate of nextCandidates) {
            if (this.providerIsPersistentlyUnavailable(candidate.name) ||
                this.providerRetryIsExhausted(candidate.name, listingKey)) continue;
            const readiness = this.dailyProviderReadiness(candidate, now, listingKey);
            if (readiness.nextAllowedAt !== null) {
              waits.push({ deadline: readiness.nextAllowedAt, kind: readiness.waitKind ?? 'provider_cooldown' });
              continue;
            }
            const candidateBudget = PRICE_REQUESTS_PER_PROVIDER[candidate.name] ?? 7;
            const reserved = await this.reservePriceRequests(candidate.name, now, candidateBudget);
            if (reserved !== null) {
              waits.push({ deadline: reserved, kind: 'request_budget' });
              continue;
            }
            alternative = candidate;
            break;
          }
          if (alternative) {
            selectedProvider = alternative;
            continue;
          }
          const wait = this.earliestProviderWait(providerCandidates, attemptedProviders, retryableProviders, now, listingKey) ??
            waits.filter((entry) => Number.isFinite(entry.deadline) && entry.deadline > now)
              .sort((left, right) => left.deadline - right.deadline)
              .map((entry) => ({ provider: selectedProvider, deadline: entry.deadline, kind: entry.kind }))[0] ?? null;
          if (wait) {
            await this.deferClaimedPriceListing(
              listingKey, claimToken, primaryProvider, wait.deadline, wait.kind,
              wait!.kind === 'request_budget'
                ? `${wait.provider.name} is waiting for request capacity; the full provider chain will resume at its next eligible deadline.`
                : `${wait.provider.name} is cooling down; the full provider chain will resume at its next eligible deadline.`, now,
              undefined, expectedSessions.at(-1)?.sessionDate,
            );
            return;
          }
          await this.blockPriceListing(listingKey, providerFailure.message, now, diagnostic, claimToken);
          return;
        }

        const wholeChainMayRecover = this.providerFailureIsPersistent(providerFailure) || providerFailureCanFallback;
        if (wholeChainMayRecover || providerCanRetry) {
          const waitCandidates = wholeChainMayRecover ? providerCandidates : [selectedProvider];
          const wait = this.earliestProviderWait(
            waitCandidates, attemptedProviders, retryableProviders, now, listingKey,
          );
          if (wait) {
            const recoverySummary = providerFailure.providerQuota && selectedProvider.name === 'alpha-vantage'
              ? 'Daily price checks are paused until the provider cooldown expires.'
              : `${wait.provider.name} is the next eligible provider; the provider chain will resume at its next safe cooldown or request-budget deadline.`;
            await this.deferClaimedPriceListing(
              listingKey, claimToken, primaryProvider, wait.deadline, wait.kind, recoverySummary, now,
              wait.kind === 'provider_cooldown'
                ? {
                  code: providerFailure.providerQuota && selectedProvider.name === 'alpha-vantage'
                    ? 'provider_quota'
                    : diagnostic.code,
                  summary: diagnostic.summary,
                }
                : undefined,
              expectedSessions.at(-1)?.sessionDate,
            );
            return;
          }
        }

        await this.blockPriceListing(listingKey, providerFailure.message, now, diagnostic, claimToken);
        return;
      }
    }
  }

  private async bindProviderIdentity(
    listingKey: string,
    claimToken: string,
    provider: string,
    scheme: string,
    providerIdentity: string,
    issuerName: string,
    now: number,
  ): Promise<boolean> {
    return this.transaction(() => {
      const work = this.first<PriceListingWorkRow>(
        'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
      );
      if (!work || work.claim_token !== claimToken || !work.security_identity_type ||
          !work.security_identity_value || !work.expected_issuer_name) return false;
      if (provider === 'alpha-vantage' && (scheme !== 'CIK' ||
          (work.provider_identity_value && work.provider_identity_value !== providerIdentity))) return false;
      if (provider === 'alpaca' && scheme !== 'ALPACA_ASSET_ID') return false;
      if (provider === 'twelvedata' && (scheme !== 'TWELVE_DATA_LISTING' ||
          !providerIdentity.toLowerCase().startsWith(`${work.symbol.toUpperCase()}|${work.mic.toUpperCase()}|`.toLowerCase()) ||
          normalizedIssuerName(issuerName) !== normalizedIssuerName(work.expected_issuer_name))) return false;
      const existing = this.first<{
        identity_scheme: string; identity_value: string; issuer_name: string;
        symbol: string; exchange: string; mic: string; currency: string;
      }>(
        'SELECT identity_scheme, identity_value, issuer_name, symbol, exchange, mic, currency ' +
          'FROM price_provider_identities WHERE listing_key = ? AND data_provider = ?', listingKey, provider,
      );
      if (existing && (existing.identity_scheme !== scheme || existing.identity_value !== providerIdentity ||
          normalizedIssuerName(existing.issuer_name) !== normalizedIssuerName(issuerName) ||
          existing.symbol.toUpperCase() !== work.symbol.toUpperCase() ||
          existing.exchange.toUpperCase() !== work.exchange.toUpperCase() ||
          existing.mic.toUpperCase() !== work.mic.toUpperCase() ||
          existing.currency.toUpperCase() !== work.currency.toUpperCase())) return false;
      this.state.storage.sql.exec(
        'INSERT OR IGNORE INTO price_provider_identities(listing_key, data_provider, identity_scheme, identity_value, issuer_name, ' +
          'symbol, exchange, mic, currency, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        listingKey, provider, scheme, providerIdentity, issuerName, work.symbol, work.exchange, work.mic, work.currency, now,
      );
      if (provider === 'alpha-vantage') {
        this.state.storage.sql.exec(
          'UPDATE price_listing_work SET provider_identity_value = COALESCE(provider_identity_value, ?), updated_at = ? ' +
            'WHERE listing_key = ? AND claim_token = ?',
          providerIdentity, now, listingKey, claimToken,
        );
      }
      return true;
    }, now);
  }

  private validateSplitEvents(events: DailyCorporateAction[]): void {
    if (!Array.isArray(events)) {
      throw new DailyMarketDataUnavailable('The provider omitted split-action coverage.', false, null, false, 'provider_data_invalid', 'SPLITS');
    }
    for (const action of events) {
      try {
        Temporal.PlainDate.from(action.effectiveDate, { overflow: 'reject' });
        parsePositivePrice(action.ratio);
      } catch {
        throw new DailyMarketDataUnavailable('The split-action feed contained an invalid event.', false, null, false, 'provider_data_invalid', 'SPLITS');
      }
    }
  }

  private validatePriceHistory(
    history: DailyPriceHistory,
    work: PriceListingWorkRow,
    sessions: USRegularSession[],
    provider: string,
  ): void {
    if (history.provider !== provider || history.symbol.toUpperCase() !== work.symbol.toUpperCase() ||
        history.exchange.toUpperCase() !== work.exchange.toUpperCase() || history.mic.toUpperCase() !== work.mic.toUpperCase() ||
        history.currency.toUpperCase() !== work.currency.toUpperCase() || history.timeZone !== US_EQUITY_TIME_ZONE ||
        history.priceBasis !== 'raw' || !history.feed || history.adjustmentMode !== 'none' || !Array.isArray(history.bars)) {
      throw new DailyMarketDataUnavailable('The daily bar metadata did not match the saved listing or raw-price basis.', false, null, false, 'provider_data_invalid', 'TIME_SERIES_DAILY');
    }
    const identity = history.securityIdentity;
    if (provider === 'alpha-vantage') {
      if (!work.security_identity_type || !work.security_identity_value || !work.expected_issuer_name ||
          !identity || identity.scheme !== 'CIK' || !/^\d{10}$/.test(identity.value) ||
          normalizedIssuerName(identity.issuerName) !== normalizedIssuerName(work.expected_issuer_name) ||
          history.feed !== 'TIME_SERIES_DAILY') {
        throw new DailyMarketDataUnavailable('Alpha Vantage issuer metadata did not provide an unambiguous mapping for the saved security.', false, null, false, 'provider_data_invalid', 'OVERVIEW');
      }
      if (work.provider_identity_value && work.provider_identity_value !== identity.value) {
        throw new DailyMarketDataUnavailable('Alpha Vantage CIK changed for this saved listing; price monitoring is blocked.', false, null, false, 'provider_data_invalid', 'OVERVIEW');
      }
    } else if (provider === 'alpaca') {
      const existing = this.first<{ identity_value: string }>(
        'SELECT identity_value FROM price_provider_identities WHERE listing_key = ? AND data_provider = ?',
        work.listing_key, 'alpaca',
      );
      if (!work.security_identity_type || !work.security_identity_value || !work.expected_issuer_name ||
          !identity || identity.scheme !== 'ALPACA_ASSET_ID' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity.value) ||
          !alpacaIssuerMatchesSavedListing(identity.issuerName, work.expected_issuer_name) ||
          history.feed !== 'sip' || (existing && existing.identity_value !== identity.value.toLowerCase())) {
        throw new DailyMarketDataUnavailable('Alpaca asset identity did not provide an unchanged match for the saved listing and issuer.', false, null, false, 'provider_data_invalid', 'assets');
      }
    } else if (provider === 'twelvedata') {
      const expectedPrefix = `${work.symbol.toUpperCase()}|${work.mic.toUpperCase()}|`.toLowerCase();
      const existing = this.first<{ identity_value: string }>(
        'SELECT identity_value FROM price_provider_identities WHERE listing_key = ? AND data_provider = ?',
        work.listing_key, 'twelvedata',
      );
      if (!identity || identity.scheme !== 'TWELVE_DATA_LISTING' ||
          !identity.value.toLowerCase().startsWith(expectedPrefix) ||
          !work.expected_issuer_name ||
          normalizedIssuerName(identity.issuerName) !== normalizedIssuerName(work.expected_issuer_name) ||
          history.feed !== 'time_series' || (existing && existing.identity_value !== identity.value)) {
        throw new DailyMarketDataUnavailable('Twelve Data listing identity did not provide an unchanged match for the saved issuer and venue.', false, null, false, 'provider_data_invalid', 'time_series');
      }
    } else if (identity && provider !== 'fake') {
      throw new DailyMarketDataUnavailable('The selected provider returned an unsupported security identity.', false, null, false, 'provider_data_invalid', 'IDENTITY');
    }
    const expected = new Set(sessions.map((session) => session.sessionDate));
    const observed = new Set<string>();
    for (const bar of history.bars) {
      let timestampDate: string | null;
      try {
        timestampDate = provider === 'alpaca'
          ? Temporal.Instant.from(bar.providerTimestamp).toZonedDateTimeISO(US_EQUITY_TIME_ZONE).toPlainDate().toString()
          : bar.providerTimestamp.startsWith(bar.sessionDate) ? bar.sessionDate : null;
      } catch {
        timestampDate = null;
      }
      if (!expected.has(bar.sessionDate) || observed.has(bar.sessionDate) || timestampDate !== bar.sessionDate) {
        throw new DailyMarketDataUnavailable('The provider returned a stale, duplicate, or unexpected session date.', false, null, false, 'provider_data_invalid', 'TIME_SERIES_DAILY');
      }
      try {
        parsePositivePrice(bar.open);
        parsePositivePrice(bar.high);
        parsePositivePrice(bar.low);
        parsePositivePrice(bar.close);
      } catch {
        throw new DailyMarketDataUnavailable('The provider returned a malformed OHLC value.', false, null, false, 'provider_data_invalid', 'TIME_SERIES_DAILY');
      }
      if (comparePriceDecimals(bar.high, bar.low) < 0 || comparePriceDecimals(bar.open, bar.high) > 0 ||
          comparePriceDecimals(bar.open, bar.low) < 0 || comparePriceDecimals(bar.close, bar.high) > 0 ||
          comparePriceDecimals(bar.close, bar.low) < 0) {
        throw new DailyMarketDataUnavailable('The provider returned inconsistent OHLC values.', false, null, false, 'provider_data_invalid', 'TIME_SERIES_DAILY');
      }
      observed.add(bar.sessionDate);
    }
  }

  private async applyPriceHistory(
    listingKey: string,
    claimToken: string,
    history: DailyPriceHistory,
    splits: DailyCorporateAction[],
    sessions: USRegularSession[],
    _fetchedRules: PriceRuleRow[],
    accounts: Map<string, PriceAccountRow>,
    simulation: boolean,
    now: number,
  ): Promise<void> {
    const barsByDate = new Map(history.bars.map((bar) => [bar.sessionDate, bar]));
    let waitingForGap = false;
    for (const session of sessions) {
      const bar = barsByDate.get(session.sessionDate);
      if (!bar) {
        let retryAt: number | null = null;
        await this.transaction(() => {
          const work = this.first<PriceListingWorkRow>(
            'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
          );
          if (!work || work.claim_token !== claimToken) return;
          const eligible = this.query<PriceRuleRow>(
            "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' AND first_session_date <= ? " +
              'AND (processed_through_session_date IS NULL OR processed_through_session_date < ?) ',
            listingKey, session.sessionDate, session.sessionDate,
          );
          if (eligible.length === 0) return;
          const previous = this.first<PriceGapRow>(
            'SELECT attempt_count FROM price_gaps WHERE listing_key = ? AND session_date = ?',
            listingKey, session.sessionDate,
          );
          const attempt = (previous?.attempt_count ?? 0) + 1;
          const unrecoverable = attempt > PRICE_RETRY_DELAYS_MS.length;
          const reason = 'The provider did not return the completed daily bar for this eligible session.';
          this.state.storage.sql.exec(
            'INSERT INTO price_gaps(listing_key, session_date, attempt_count, state, reason, first_seen_at, last_attempt_at) ' +
              "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(listing_key, session_date) DO UPDATE SET " +
              'attempt_count = excluded.attempt_count, state = excluded.state, reason = excluded.reason, last_attempt_at = excluded.last_attempt_at',
            listingKey, session.sessionDate, attempt, unrecoverable ? 'unrecoverable' : 'retrying', reason,
            previous ? now : now, now,
          );
          if (unrecoverable) {
            for (const rule of eligible) {
              // Promote an unsent delay in place. Keep already issued warnings immutable.
              this.state.storage.sql.exec(`UPDATE price_monitor_incidents SET resolved_at = ?
                WHERE rule_id = ? AND revision = ? AND resolved_at IS NULL
                  AND kind = 'outage' AND handled_at IS NOT NULL`, now, rule.id, rule.revision);
              this.state.storage.sql.exec(`INSERT INTO price_monitor_incidents(rule_id, revision, kind, ready_at)
                VALUES (?, ?, 'gap', ?) ON CONFLICT(rule_id, revision) WHERE resolved_at IS NULL
                DO UPDATE SET kind = 'gap', ready_at = COALESCE(ready_at, excluded.ready_at)`,
              rule.id, rule.revision, now);
            }
            this.state.storage.sql.exec(
              'UPDATE price_rules SET processed_through_session_date = ?, gap_from = COALESCE(gap_from, ?), ' +
                'blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = \'active\' AND first_session_date <= ? ' +
                'AND (processed_through_session_date IS NULL OR processed_through_session_date < ?)',
              session.sessionDate, session.sessionDate, reason, now, listingKey, session.sessionDate, session.sessionDate,
            );
          } else {
            const delay = PRICE_RETRY_DELAYS_MS[attempt - 1] ?? PRICE_RETRY_DELAYS_MS[PRICE_RETRY_DELAYS_MS.length - 1]!;
            retryAt = now + delay;
            this.state.storage.sql.exec(
              'UPDATE price_rules SET blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = \'active\' AND first_session_date <= ? ',
              reason, now, listingKey, session.sessionDate,
            );
            this.state.storage.sql.exec(
              'UPDATE price_listing_work SET next_check_at = ?, claim_token = NULL, claim_until = NULL, retry_count = ?, ' +
                'error_code = \'coverage_gap\', error_summary = ?, updated_at = ? WHERE listing_key = ? AND claim_token = ?',
              retryAt, attempt, reason, now, listingKey, claimToken,
            );
          }
        }, now);
        if (retryAt !== null) {
          waitingForGap = true;
          break;
        }
        continue;
      }

      await this.transaction(() => {
        const work = this.first<PriceListingWorkRow>(
          'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
        );
        if (!work || work.claim_token !== claimToken) return;
        const rules = this.query<PriceRuleRow>(
          "SELECT * FROM price_rules WHERE listing_key = ? AND state = 'active' AND first_session_date <= ? " +
            'AND (processed_through_session_date IS NULL OR processed_through_session_date < ?) ORDER BY created_at, id',
          listingKey, session.sessionDate, session.sessionDate,
        );
        if (rules.length === 0) return;
        if (['alpha-vantage', 'alpaca', 'twelvedata'].includes(history.provider)) {
          const identity = history.securityIdentity;
          const persisted = this.first<{ identity_scheme: string; identity_value: string }>(
            'SELECT identity_scheme, identity_value FROM price_provider_identities WHERE listing_key = ? AND data_provider = ?',
            listingKey, history.provider,
          );
          if (!identity || !persisted || persisted.identity_scheme !== identity.scheme ||
              persisted.identity_value !== identity.value.toLowerCase() ||
              (history.provider === 'alpha-vantage' && work.provider_identity_value !== identity.value)) {
            this.state.storage.sql.exec(
              "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = 'active'",
              'The provider identity has not been persisted; no event can be created.', now, listingKey,
            );
            return;
          }
        }
        this.state.storage.sql.exec(
          'INSERT OR IGNORE INTO price_observations(id, data_provider, listing_key, session_date, symbol, exchange, mic, currency, ' +
            'time_zone, session_open_at, session_close_at, provider_timestamp, fetched_at, adjustment_mode, open, high, low, close, ' +
            'split_events_json, simulation, provider_feed, price_basis, provider_identity_scheme, provider_identity_value) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'none\', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          crypto.randomUUID(), history.provider, listingKey, bar.sessionDate, work.symbol, work.exchange, work.mic, work.currency,
          US_EQUITY_TIME_ZONE, session.openAt, session.closeAt, bar.providerTimestamp, now,
          bar.open, bar.high, bar.low, bar.close, JSON.stringify(splits), Number(simulation), history.feed,
          history.priceBasis, history.securityIdentity?.scheme ?? null, history.securityIdentity?.value ?? null,
        );

        const gap = this.first<{ state: string }>(
          'SELECT state FROM price_gaps WHERE listing_key = ? AND session_date = ?', listingKey, session.sessionDate,
        );
        if (gap && gap.state === 'retrying') {
          this.state.storage.sql.exec(
            "UPDATE price_gaps SET state = 'resolved', reason = 'The completed daily bar was recovered.', last_attempt_at = ? " +
              'WHERE listing_key = ? AND session_date = ?', now, listingKey, session.sessionDate,
          );
        }

        for (const rule of rules) {
          if (!this.isPriceOwnerAllowed(rule.owner_id, Boolean(rule.simulation))) {
            this.state.storage.sql.exec(
              "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ? AND revision = ? AND state = 'active'",
              'This live price rule is not owned by the configured account and cannot use provider data.', now, rule.id, rule.revision,
            );
            continue;
          }
          if (['alpha-vantage', 'alpaca', 'twelvedata'].includes(history.provider) &&
              (rule.security_identity_type !== work.security_identity_type ||
               rule.security_identity_value !== work.security_identity_value ||
               rule.expected_issuer_name !== work.expected_issuer_name)) {
            this.state.storage.sql.exec(
              "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ? AND revision = ? AND state = 'active'",
              'The saved security identity differs from the verified provider mapping; this rule is blocked.', now, rule.id, rule.revision,
            );
            continue;
          }
          const account = accounts.get(rule.item_id);
          const item = this.first<{ owner_id: string; state: string }>(
            'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', rule.item_id,
          );
          if (!account || account.owner_id !== rule.owner_id || account.deleted_at !== null ||
              !item || item.owner_id !== rule.owner_id || item.state !== 'active') {
            this.state.storage.sql.exec(
              "UPDATE price_rules SET state = 'disabled', revision = revision + 1, blocked_reason = 'The owner or item is no longer active.', updated_at = ? " +
                'WHERE id = ? AND revision = ? AND state = \'active\'', now, rule.id, rule.revision,
            );
            continue;
          }

          const split = splits.find((action) => action.effectiveDate >= rule.first_session_date && action.effectiveDate <= session.sessionDate);
          if (split) {
            this.state.storage.sql.exec(
              "UPDATE price_rules SET state = 'paused', revision = revision + 1, blocked_reason = ?, updated_at = ? " +
                'WHERE id = ? AND revision = ? AND state = \'active\'',
              'A split effective ' + split.effectiveDate + ' changed the raw-price basis. Review and explicitly rearm this rule.',
              now, rule.id, rule.revision,
            );
            continue;
          }

          const matches = dailyConditionMatches(rule.direction, rule.threshold, bar.high, bar.low);
          if (matches) {
            const eventId = crypto.randomUUID();
            const gapBefore = this.first<{ count: number }>(
              "SELECT COUNT(*) AS count FROM price_gaps WHERE listing_key = ? AND state = 'unrecoverable' AND session_date >= ? AND session_date < ?",
              listingKey, rule.first_session_date, session.sessionDate,
            )?.count ?? 0;
            this.state.storage.sql.exec(
              'INSERT OR IGNORE INTO price_events(id, rule_id, rule_revision, session_date, owner_id, item_id, listing_key, direction, threshold, ' +
                'observed_open, observed_high, observed_low, observed_close, data_provider, provider_symbol, exchange, mic, currency, time_zone, ' +
                'session_open_at, session_close_at, provider_timestamp, fetched_at, adjustment_mode, security_identity_type, security_identity_value, ' +
                'provider_identity_value, provider_identity_scheme, provider_feed, price_basis, ' +
                'version_id, version_no, strategy_snapshot, gap_before, simulation, created_at) ' +
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'none\', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              eventId, rule.id, rule.revision, session.sessionDate, rule.owner_id, rule.item_id, listingKey, rule.direction,
              rule.threshold, bar.open, bar.high, bar.low, bar.close, history.provider, work.symbol, work.exchange, work.mic, work.currency,
              US_EQUITY_TIME_ZONE, session.openAt, session.closeAt, bar.providerTimestamp, now,
              rule.security_identity_type, rule.security_identity_value, history.securityIdentity?.value ?? null,
              history.securityIdentity?.scheme ?? null, history.feed, history.priceBasis,
              rule.version_id, rule.version_no, rule.strategy_snapshot, Number(gapBefore > 0), Number(simulation), now,
            );
            const inserted = this.first<{ id: string }>(
              'SELECT id FROM price_events WHERE rule_id = ? AND rule_revision = ?', rule.id, rule.revision,
            );
            this.state.storage.sql.exec(
              "UPDATE price_rules SET state = 'triggered', last_checked_session_date = ?, processed_through_session_date = ?, " +
                'blocked_reason = NULL, updated_at = ? WHERE id = ? AND revision = ? AND state = \'active\'',
              session.sessionDate, session.sessionDate, now, rule.id, rule.revision,
            );
            if (inserted?.id === eventId) this.createPriceNotifications(rule, account, eventId, bar, session, Boolean(gapBefore), now);
          } else {
            this.state.storage.sql.exec(
              'UPDATE price_rules SET last_checked_session_date = ?, processed_through_session_date = ?, blocked_reason = NULL, updated_at = ? ' +
                'WHERE id = ? AND revision = ? AND state = \'active\'',
              session.sessionDate, session.sessionDate, now, rule.id, rule.revision,
            );
          }
        }
      }, now);
    }

    if (!waitingForGap) {
      await this.transaction(() => this.syncPriceListingWork(listingKey, now), now);
    }
  }

  // A round counts only after a provider actually failed and no candidate
  // returned usable data. Waiting for local request capacity is not a failure.
  private recordPriceOutage(listingKey: string, failedThroughSession: string, now: number): void {
    this.state.storage.sql.exec(`INSERT INTO price_monitor_incidents(rule_id, revision, kind)
      SELECT id, revision, 'outage' FROM price_rules WHERE listing_key = ? AND state = 'active'
      AND first_session_date <= ? AND (processed_through_session_date IS NULL OR processed_through_session_date < ?)
      ON CONFLICT(rule_id, revision) WHERE resolved_at IS NULL
      DO UPDATE SET failures = failures + 1, ready_at = COALESCE(ready_at, ?)`, listingKey, failedThroughSession, failedThroughSession, now);
  }

  private async materializePriceMonitorAlerts(now: number): Promise<void> {
    type Incident = {
      id: string; rule_id: string; revision: number; item_id: string; kind: 'blocked' | 'outage' | 'gap';
    };
    const pending = this.query<Incident>(`SELECT m.id, m.rule_id, m.revision, m.kind, r.item_id
      FROM price_monitor_incidents m JOIN price_rules r ON r.id = m.rule_id
      WHERE m.handled_at IS NULL AND m.ready_at <= ? ORDER BY m.ready_at, m.id LIMIT ?`, now, BATCH_LIMIT);
    if (!pending.length) return;
    const accounts = await this.loadPriceAccounts(pending);
    await this.transaction(() => {
      for (const incident of pending) {
        const claimed = this.first<{ resolved_at: number | null }>(
          'UPDATE price_monitor_incidents SET handled_at = ? WHERE id = ? AND kind = ? AND handled_at IS NULL RETURNING resolved_at',
          now, incident.id, incident.kind,
        );
        if (!claimed) continue;
        const rule = this.first<PriceRuleRow>(`SELECT r.* FROM price_rules r JOIN scheduler_items i
          ON i.item_id = r.item_id AND i.owner_id = r.owner_id AND i.state = 'active'
          WHERE r.id = ? AND r.revision = ? AND r.state != 'disabled'`, incident.rule_id, incident.revision);
        const account = accounts.get(incident.item_id);
        if (!rule || !account || account.account_status !== 'active' || account.deleted_at !== null ||
            account.owner_id !== rule.owner_id || !this.isPriceOwnerAllowed(rule.owner_id, Boolean(rule.simulation))) continue;
        // A completed evaluation supersedes a queued outage; a lost session
        // remains worth reporting even if a later day's bar has since arrived.
        if (incident.kind !== 'gap' && claimed.resolved_at !== null) continue;
        if (incident.kind === 'blocked' && rule.state !== 'blocked') {
          // Recovery was requested before we could notify. A new failure
          // must still be reportable if that attempt cannot restore checks.
          this.state.storage.sql.exec('UPDATE price_monitor_incidents SET resolved_at = ? WHERE id = ?', now, incident.id);
          continue;
        }
        const title = {
          blocked: 'Price monitoring is blocked',
          outage: 'Price checks are delayed',
          gap: 'Price monitoring missed a session',
        }[incident.kind];
        const body = {
          blocked: 'A saved price condition can no longer be checked. Open the item to review its status.',
          outage: 'Repeated attempts to obtain daily market data failed. StockAlarm will retry automatically.',
          gap: 'Daily market data was unavailable after retries. StockAlarm could not check the condition for a completed session.',
        }[incident.kind];
        const deepLink = '/items/' + encodeURIComponent(rule.item_id);
        this.enqueuePriceNotification(rule, account, incident.id, title, body, deepLink, (eventUrl, preferencesUrl) => ({
          to: account.email, subject: title, text: [body, eventUrl, 'Manage reminder email: ' + preferencesUrl].join('\n\n'),
        }), now);
      }
    }, now);
  }

  private createPriceNotifications(
    rule: PriceRuleRow,
    account: PriceAccountRow,
    eventId: string,
    bar: DailyPriceBar,
    session: USRegularSession,
    gapBefore: boolean,
    now: number,
  ): void {
    const deepLink = '/price-events/' + encodeURIComponent(eventId);
    const title = rule.symbol + ' daily price condition observed';
    const body = (rule.direction === 'upper' ? 'High ' : 'Low ') +
      (rule.direction === 'upper' ? bar.high : bar.low) + ' ' + rule.currency +
      (rule.direction === 'upper' ? ' met at or above ' : ' met at or below ') + rule.threshold + ' ' + rule.currency +
      ' during the ' + session.sessionDate + ' regular session.' + (gapBefore ? ' Earlier coverage has a recorded gap.' : '');
    this.enqueuePriceNotification(rule, account, eventId, title, body, deepLink, (eventUrl, preferencesUrl) => ({
      to: account.email,
      subject: rule.symbol + ': daily price condition observed',
      text: [
        'A daily price condition was observed for ' + rule.symbol + '.',
        'Session: ' + session.sessionDate + ' (regular US trading session).',
        (rule.direction === 'upper' ? 'High: ' + bar.high : 'Low: ' + bar.low) + ' ' + rule.currency +
          '; threshold: ' + rule.threshold + ' ' + rule.currency + '.',
        gapBefore ? 'Earlier coverage includes a recorded gap.' : '',
        'Strategy version: V' + rule.version_no + '.',
        'Original strategy:', rule.strategy_snapshot, '',
        'Open the original strategy and event evidence: ' + eventUrl,
        'Manage reminder email: ' + preferencesUrl,
      ].filter(Boolean).join('\n'),
    }), now);
  }

  private enqueuePriceNotification(
    rule: PriceRuleRow, account: PriceAccountRow, eventId: string,
    title: string, body: string, deepLink: string,
    email: (eventUrl: string, preferencesUrl: string) => EmailPayload, now: number,
  ): void {
    const channels = rule.channels_json === null
      ? this.parseDefaultChannels(account.default_price_alert_channels)
      : safeChannels(rule.channels_json);
    if (channels.length === 0) return;
    const notificationId = crypto.randomUUID();
    const inserted = this.state.storage.sql.exec(
      'INSERT OR IGNORE INTO notification_events(id, occurrence_id, owner_id, item_id, channels_json, state, created_at) ' +
        "VALUES (?, ?, ?, ?, ?, 'created', ?)",
      notificationId, eventId, rule.owner_id, rule.item_id, JSON.stringify(channels), now,
    );
    if (!inserted.rowsWritten) return;
    if (channels.includes('in_app')) {
      this.state.storage.sql.exec(
        'INSERT OR IGNORE INTO inbox_items(id, event_id, occurrence_id, owner_id, item_id, title, body, deep_link, created_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        crypto.randomUUID(), notificationId, eventId, rule.owner_id, rule.item_id,
        title,
        body,
        deepLink, now,
      );
    }
    if (channels.includes('push')) {
      this.enqueuePush(notificationId, eventId, 'price', rule.owner_id, rule.item_id, title, body, deepLink, now);
    }
    if (!channels.includes('email')) return;
    const eligible = Boolean(account.email_verified) && this.getEmailPreference(rule.owner_id).enabled;
    let payload: EmailPayload | null = null;
    if (eligible) {
      const base = new URL(this.env.APP_BASE_URL);
      const eventUrl = new URL(deepLink, base).toString();
      const preferencesUrl = new URL('/settings/email', base).toString();
      payload = email(eventUrl, preferencesUrl);
    }
    this.state.storage.sql.exec(
      'INSERT OR IGNORE INTO email_deliveries(id, event_id, occurrence_id, owner_id, item_id, recipient, payload_json, ' +
        'idempotency_key, state, attempt_count, next_attempt_at, error_code, error_summary, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
      crypto.randomUUID(), notificationId, eventId, rule.owner_id, rule.item_id, payload?.to ?? null,
      payload ? JSON.stringify(payload) : null, 'price-' + eventId, eligible ? 'pending' : 'skipped', eligible ? now : null,
      eligible ? null : !account.email_verified ? 'email_unverified' : 'email_disabled',
      eligible ? null : !account.email_verified ? 'The account email was not verified when the condition was observed.' : 'Email reminders are disabled.',
      now,
    );
  }

  private enqueuePush(
    eventId: string,
    occurrenceId: string,
    sourceType: 'review' | 'price',
    ownerId: string,
    itemId: string,
    title: string,
    body: string,
    deepLink: string,
    now: number,
  ): void {
    this.state.storage.sql.exec(
      'INSERT OR IGNORE INTO push_deliveries(id, event_id, occurrence_id, source_type, owner_id, item_id, title, body, ' +
        'deep_link, idempotency_key, state, attempt_count, next_attempt_at, created_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)",
      crypto.randomUUID(),
      eventId,
      occurrenceId,
      sourceType,
      ownerId,
      itemId,
      title,
      body,
      deepLink,
      crypto.randomUUID(),
      now,
      now,
    );
  }

  private async retryPriceListing(
    listingKey: string,
    claimToken: string,
    code: string,
    summary: string,
    now: number,
  ): Promise<void> {
    await this.transaction(() => {
      const work = this.first<PriceListingWorkRow>(
        'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
      );
      if (!work || work.claim_token !== claimToken) return;
      const retryCount = work.retry_count + 1;
      if (retryCount > PRICE_RETRY_DELAYS_MS.length) {
        this.state.storage.sql.exec(
          "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = 'active'",
          'Daily market data could not be recovered after bounded retries: ' + summary,
          now,
          listingKey,
        );
        this.state.storage.sql.exec(
          "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, claim_token = NULL, claim_until = NULL, " +
            'retry_count = ?, error_code = ?, error_summary = ?, updated_at = ? WHERE listing_key = ?',
          retryCount, code, summary, now, listingKey,
        );
        return;
      }
      const delay = PRICE_RETRY_DELAYS_MS[retryCount - 1] ?? PRICE_RETRY_DELAYS_MS[PRICE_RETRY_DELAYS_MS.length - 1]!;
      this.state.storage.sql.exec(
        'UPDATE price_listing_work SET next_check_at = ?, claim_token = NULL, claim_until = NULL, retry_count = ?, ' +
          'error_code = ?, error_summary = ?, updated_at = ? WHERE listing_key = ?',
        now + delay, retryCount, code, summary, now, listingKey,
      );
      this.state.storage.sql.exec(
        'UPDATE price_rules SET blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = \'active\'',
        summary,
        now,
        listingKey,
      );
    }, now);
  }

  private async blockPriceListing(
    listingKey: string,
    reason: string,
    now: number,
    diagnostic?: { provider?: string; code: DailyMarketDataFailureCategory; summary: string },
    expectedClaimToken?: string,
  ): Promise<void> {
    await this.transaction(() => {
      if (expectedClaimToken) {
        const work = this.first<PriceListingWorkRow>(
          'SELECT * FROM price_listing_work WHERE listing_key = ?', listingKey,
        );
        if (!work || work.claim_token !== expectedClaimToken) return;
      }
      const activeRules = this.query<{ id: string; revision: number }>(
        "SELECT id, revision FROM price_rules WHERE listing_key = ? AND state = 'active'",
        listingKey,
      );
      for (const rule of activeRules) {
        const key = this.ruleBlockCauseKey(rule.id, rule.revision);
        this.state.storage.sql.exec('DELETE FROM dispatcher_meta WHERE key = ?', key);
        if (diagnostic?.provider) {
          this.state.storage.sql.exec(
            'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ' +
              'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            key,
            JSON.stringify({
              version: 1,
              provider: diagnostic.provider,
              category: diagnostic.code,
              diagnosticSummary: diagnostic.summary,
              revision: rule.revision,
            }),
          );
        }
      }
      this.state.storage.sql.exec(
        "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE listing_key = ? AND state = 'active'",
        reason,
        now,
        listingKey,
      );
      const workSql = expectedClaimToken
        ? "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, claim_token = NULL, claim_until = NULL, " +
          'error_code = ?, error_summary = ?, updated_at = ? WHERE listing_key = ? AND claim_token = ?'
        : "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, claim_token = NULL, claim_until = NULL, " +
          'error_code = ?, error_summary = ?, updated_at = ? WHERE listing_key = ?';
      const workValues: (string | number)[] = [
        diagnostic?.code ?? 'provider_blocked', diagnostic?.summary ?? reason, now, listingKey,
      ];
      if (expectedClaimToken) workValues.push(expectedClaimToken);
      this.state.storage.sql.exec(
        workSql,
        ...workValues,
      );
    }, now);
  }

  private async materializeDue(now: number): Promise<void> {
    const due = this.query<ReminderRow>(
      "SELECT * FROM review_reminders WHERE state = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT ?",
      now,
      BATCH_LIMIT,
    );
    if (due.length === 0) return;

    const ids = [...new Set(due.map((row) => row.item_id))];
    const placeholders = ids.map(() => '?').join(', ');
    const accounts = await this.env.DB.prepare(
      'SELECT i.id AS item_id, i.user_id AS owner_id, i.symbol, i.display_name, i.deleted_at, ' +
        'u.email, u.email_verified, s.default_review_channels ' +
        'FROM investment_items i JOIN users u ON u.id = i.user_id ' +
        'LEFT JOIN user_settings s ON s.user_id = u.id WHERE i.id IN (' + placeholders + ')',
    ).bind(...ids).all<DueAccountRow>();
    const accountByItem = new Map(accounts.results.map((row) => [row.item_id, row]));

    await this.transaction(() => {
      for (const snapshot of due) {
        const row = this.first<ReminderRow>(
          'SELECT * FROM review_reminders WHERE id = ? AND owner_id = ?', snapshot.id, snapshot.owner_id,
        );
        if (!row || row.state !== 'scheduled' || row.revision !== snapshot.revision || row.scheduled_at > now) continue;
        const item = this.first<{ owner_id: string; state: string }>(
          'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', row.item_id,
        );
        const account = accountByItem.get(row.item_id);
        if (!item || item.owner_id !== row.owner_id || item.state !== 'active' || !account ||
            account.owner_id !== row.owner_id || account.deleted_at !== null) {
          this.state.storage.sql.exec(
            "UPDATE review_reminders SET state = 'cancelled', revision = revision + 1, updated_at = ? WHERE id = ?",
            now,
            row.id,
          );
          continue;
        }

        const occurrenceId = crypto.randomUUID();
        this.state.storage.sql.exec(
          'INSERT OR IGNORE INTO review_occurrences(id, reminder_id, owner_id, item_id, symbol, display_name, ' +
            'version_id, version_no, strategy_snapshot, scheduled_at, fired_at, local_date_time, ' +
            'resolved_local_date_time, timezone, state, created_at) ' +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'due', ?)",
          occurrenceId,
          row.id,
          row.owner_id,
          row.item_id,
          row.symbol,
          row.display_name,
          row.version_id,
          row.version_no,
          row.strategy_snapshot,
          row.scheduled_at,
          now,
          row.local_date_time,
          row.resolved_local_date_time,
          row.timezone,
          now,
        );
        const occurrence = this.first<{ id: string; notification_event_id: string | null }>(
          'SELECT id, notification_event_id FROM review_occurrences WHERE reminder_id = ?', row.id,
        );
        this.state.storage.sql.exec(
          "UPDATE review_reminders SET state = 'due', updated_at = ? WHERE id = ? AND state = 'scheduled'",
          now,
          row.id,
        );
        if (!occurrence || occurrence.notification_event_id) continue;

        const channels = row.channels_json === null
          ? this.parseDefaultChannels(account.default_review_channels)
          : safeChannels(row.channels_json);
        if (channels.length === 0) continue;

        const eventId = crypto.randomUUID();
        this.state.storage.sql.exec(
          'INSERT OR IGNORE INTO notification_events(id, occurrence_id, owner_id, item_id, channels_json, state, created_at) ' +
            "VALUES (?, ?, ?, ?, ?, 'created', ?)",
          eventId,
          occurrence.id,
          row.owner_id,
          row.item_id,
          JSON.stringify(channels),
          now,
        );
        this.state.storage.sql.exec(
          'UPDATE review_occurrences SET notification_event_id = ? WHERE id = ? AND notification_event_id IS NULL',
          eventId,
          occurrence.id,
        );

        const deepLink = '/reviews/' + encodeURIComponent(occurrence.id);
        const title = row.symbol + ' strategy review is due';
        const body = 'Your planned review is ready. Open the original strategy snapshot.';
        if (channels.includes('in_app')) {
          this.state.storage.sql.exec(
            'INSERT OR IGNORE INTO inbox_items(id, event_id, occurrence_id, owner_id, item_id, title, body, deep_link, created_at) ' +
              'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            crypto.randomUUID(),
            eventId,
            occurrence.id,
            row.owner_id,
            row.item_id,
            title,
            body,
            deepLink,
            now,
          );
        }

        if (channels.includes('push')) {
          this.enqueuePush(eventId, occurrence.id, 'review', row.owner_id, row.item_id, title, body, deepLink, now);
        }

        if (channels.includes('email')) {
          const preference = this.getEmailPreference(row.owner_id).enabled;
          const verified = Boolean(account.email_verified);
          const eligible = preference && verified;
          let payload: EmailPayload | null = null;
          if (eligible) {
            const base = new URL(this.env.APP_BASE_URL);
            const eventUrl = new URL(deepLink, base).toString();
            const preferencesUrl = new URL('/settings/email', base).toString();
            const dueTime = row.resolved_local_date_time + ' ' + row.timezone;
            payload = {
              to: account.email,
              subject: row.symbol + ': your strategy review is due',
              text: [
                'You scheduled a review for ' + row.symbol + '.',
                'Planned time: ' + dueTime + '.',
                '',
                'Open the original strategy: ' + eventUrl,
                'Manage reminder email: ' + preferencesUrl,
              ].join('\n'),
            };
          }
          const state = eligible ? 'pending' : 'skipped';
          const errorCode = !verified ? 'email_unverified' : !preference ? 'email_disabled' : null;
          const errorSummary = errorCode === 'email_unverified'
            ? 'The account email was not verified when the reminder became due.'
            : errorCode === 'email_disabled' ? 'Email reminders are disabled.' : null;
          this.state.storage.sql.exec(
            'INSERT OR IGNORE INTO email_deliveries(id, event_id, occurrence_id, owner_id, item_id, recipient, payload_json, ' +
              'idempotency_key, state, attempt_count, next_attempt_at, error_code, error_summary, created_at) ' +
              'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
            crypto.randomUUID(),
            eventId,
            occurrence.id,
            row.owner_id,
            row.item_id,
            payload?.to ?? null,
            payload ? JSON.stringify(payload) : null,
            'review-' + occurrence.id,
            state,
            eligible ? now : null,
            errorCode,
            errorSummary,
            now,
          );
        }
      }
    }, now);
  }

  private parseDefaultChannels(value: string | null): SupportedChannel[] {
    if (!value) return ['in_app'];
    try {
      const parsed = JSON.parse(value) as unknown;
      if (!Array.isArray(parsed)) return ['in_app'];
      return parsed.filter((channel): channel is SupportedChannel =>
        channel === 'push' || channel === 'in_app' || channel === 'email',
      );
    } catch {
      return ['in_app'];
    }
  }

  private priceDeliveryAllowed(delivery: { occurrence_id: string; owner_id: string; item_id: string }): boolean {
    const event = this.first<{ simulation: number }>(
      `SELECT simulation FROM price_events WHERE id = ? AND owner_id = ? AND item_id = ?
       UNION ALL SELECT r.simulation FROM price_monitor_incidents m JOIN price_rules r ON r.id = m.rule_id
       WHERE m.id = ? AND r.owner_id = ? AND r.item_id = ?`,
      delivery.occurrence_id, delivery.owner_id, delivery.item_id,
      delivery.occurrence_id, delivery.owner_id, delivery.item_id,
    );
    return Boolean(event && this.isPriceOwnerAllowed(delivery.owner_id, Boolean(event.simulation)));
  }

  private async processEmail(id: string, now: number): Promise<void> {
    const delivery = this.first<DeliveryRow>('SELECT * FROM email_deliveries WHERE id = ?', id);
    if (!delivery || !delivery.recipient || !delivery.payload_json) return;

    if (delivery.idempotency_key.startsWith('price-')) {
      if (!this.priceDeliveryAllowed(delivery)) {
        await this.transaction(() => {
          this.state.storage.sql.exec(
            "UPDATE email_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
              "error_code = 'price_owner_restricted', error_summary = 'Live price email is restricted to the configured owner account.' " +
              "WHERE id = ? AND state IN ('pending','sending')",
            id,
          );
        }, now);
        return;
      }
    }

    const account = await this.env.DB.prepare(
      'SELECT u.email, u.email_verified, i.deleted_at FROM users u ' +
        'JOIN investment_items i ON i.user_id = u.id WHERE u.id = ? AND i.id = ?',
    ).bind(delivery.owner_id, delivery.item_id).first<{
      email: string;
      email_verified: number | boolean;
      deleted_at: number | null;
    }>();
    const preference = this.getEmailPreference(delivery.owner_id).enabled;
    if (!account || account.deleted_at !== null || !account.email_verified ||
        account.email !== delivery.recipient || !preference) {
      await this.transaction(() => {
        this.state.storage.sql.exec(
          "UPDATE email_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = ?, error_summary = ? WHERE id = ? AND owner_id = ? AND state IN ('pending','sending')",
          !account || account.deleted_at !== null ? 'item_unavailable' :
            !account.email_verified || account.email !== delivery.recipient ? 'email_unverified' : 'email_disabled',
          !account || account.deleted_at !== null ? 'The account or item is no longer active.' :
            !account.email_verified || account.email !== delivery.recipient ? 'The verified account email changed before sending.' :
              'Email reminders are disabled.',
          id,
          delivery.owner_id,
        );
      }, now);
      return;
    }

    let attempt = 0;
    const claimed = await this.transaction(() => {
      const current = this.first<DeliveryRow>('SELECT * FROM email_deliveries WHERE id = ?', id);
      if (!current || current.owner_id !== delivery.owner_id || current.item_id !== delivery.item_id) return false;
      const due = (current.state === 'pending' && (current.next_attempt_at ?? Infinity) <= now) ||
        (current.state === 'sending' && (current.recovery_at ?? Infinity) <= now);
      if (!due) return false;

      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', current.item_id,
      );
      if (!item || item.owner_id !== current.owner_id || item.state !== 'active') {
        this.state.storage.sql.exec(
          "UPDATE email_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, error_code = 'item_deleted' " +
            'WHERE id = ?', id,
        );
        return false;
      }

      const firstAttempt = current.first_attempt_at ?? now;
      if (now - firstAttempt >= IDEMPOTENCY_WINDOW_MS) {
        this.state.storage.sql.exec(
          "UPDATE email_deliveries SET state = 'manual_retry_required', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'idempotency_window_elapsed', error_summary = 'Automatic retry stopped after the provider idempotency window.' WHERE id = ?",
          id,
        );
        return false;
      }
      attempt = current.attempt_count + 1;
      this.state.storage.sql.exec(
        "UPDATE email_deliveries SET state = 'sending', attempt_count = ?, first_attempt_at = COALESCE(first_attempt_at, ?), " +
          'last_attempt_at = ?, next_attempt_at = NULL, sending_started_at = ?, recovery_at = ? WHERE id = ?',
        attempt,
        now,
        now,
        now,
        now + SENDING_LEASE_MS,
        id,
      );
      return true;
    }, now);
    if (!claimed) return;

    // The persistent sending claim is the cancellation boundary. The next
    // operation starts the provider call without another awaited check.
    const payload = JSON.parse(delivery.payload_json) as EmailPayload;
    const key = delivery.idempotency_key;
    try {
      if (this.env.DISPATCHER_TEST_MODE === 'true' && this.failNextEmailPermanently > 0) {
        this.failNextEmailPermanently -= 1;
        throw new MailerError('fake_permanent_failure', false, false);
      }
      const result = await createMailer(this.env).send(payload, { idempotencyKey: key, attempt });
      await this.transaction(() => {
        this.state.storage.sql.exec(
          "UPDATE email_deliveries SET state = ?, accepted_at = ?, provider_message_id = ?, " +
            'next_attempt_at = NULL, recovery_at = NULL, error_code = NULL, error_summary = NULL WHERE id = ? AND state = \'sending\'',
          result.provider === 'console' ? 'captured_local' : 'accepted',
          now,
          result.providerMessageId,
          id,
        );
      }, now);
    } catch (error) {
      const failure = error instanceof MailerError
        ? error
        : new MailerError('network_error', true, true);
      await this.recordEmailFailure(delivery, failure, attempt, now);
    }
  }

  private async recordEmailFailure(
    delivery: DeliveryRow,
    failure: MailerError,
    attempt: number,
    now: number,
  ): Promise<void> {
    await this.transaction(() => {
      const firstAttempt = delivery.first_attempt_at ?? now;
      const elapsed = now - firstAttempt;
      const retryDelay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? 6 * 60 * 60_000;
      const retryAt = now + retryDelay;
      const retryable = failure.retryable && attempt < RETRY_DELAYS_MS.length + 1;
      const withinProviderWindow = retryAt - firstAttempt < IDEMPOTENCY_WINDOW_MS;
      const state = retryable && elapsed < IDEMPOTENCY_WINDOW_MS && withinProviderWindow
        ? 'pending'
        : elapsed >= IDEMPOTENCY_WINDOW_MS || (failure.uncertain && !withinProviderWindow)
          ? 'manual_retry_required'
          : 'failed';
      const nextAttempt = state === 'pending' ? retryAt : null;
      this.state.storage.sql.exec(
        'UPDATE email_deliveries SET state = ?, next_attempt_at = ?, recovery_at = NULL, ' +
          'error_code = ?, error_summary = ? WHERE id = ? AND state = \'sending\'',
        state,
        nextAttempt,
        failure.code,
        failure.code === 'network_error'
          ? 'The provider response was not received; automatic retry uses the same idempotency key.'
          : 'The provider did not accept this attempt.',
        delivery.id,
      );
    }, now);
  }

  private async processPush(id: string, now: number): Promise<void> {
    const delivery = this.first<PushDeliveryRow>('SELECT * FROM push_deliveries WHERE id = ?', id);
    if (!delivery) return;
    if ((!this.env.ONESIGNAL_APP_ID || !this.env.ONESIGNAL_REST_API_KEY) && this.env.DISPATCHER_TEST_MODE !== 'true') {
      await this.transaction(() => {
        this.state.storage.sql.exec(
          "UPDATE push_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'push_provider_unconfigured', error_summary = 'Push is not configured for this deployment.' " +
            "WHERE id = ? AND state IN ('pending','sending')",
          id,
        );
      }, now);
      return;
    }

    if (delivery.source_type === 'price') {
      if (!this.priceDeliveryAllowed(delivery)) {
        await this.transaction(() => {
          this.state.storage.sql.exec(
            "UPDATE push_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
              "error_code = 'price_owner_restricted', error_summary = 'Live price push is restricted to the configured owner account.' " +
              "WHERE id = ? AND state IN ('pending','sending')",
            id,
          );
        }, now);
        return;
      }
    }

    const targets = await this.env.DB.prepare(
      'SELECT DISTINCT b.provider_subscription_id AS subscriptionId FROM push_device_bindings b ' +
        'JOIN sessions s ON s.id = b.session_id AND s.user_id = b.user_id AND s.expires_at > ? ' +
        'JOIN users u ON u.id = b.user_id JOIN investment_items i ON i.user_id = u.id ' +
        'WHERE b.user_id = ? AND i.id = ? AND i.deleted_at IS NULL AND u.status = ? AND b.provider = ? ' +
        'AND b.permission_state = ? AND b.is_active = 1 ORDER BY b.last_seen_at DESC LIMIT 20000',
    ).bind(now, delivery.owner_id, delivery.item_id, 'active', 'onesignal', 'granted').all<{ subscriptionId: string }>();
    const subscriptionIds = targets.results.map((row) => row.subscriptionId);
    if (subscriptionIds.length === 0) {
      await this.transaction(() => {
        this.state.storage.sql.exec(
          "UPDATE push_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'no_push_subscription', error_summary = 'No active installation is registered for this account.' " +
            "WHERE id = ? AND state IN ('pending','sending')",
          id,
        );
      }, now);
      return;
    }

    let attempt = 0;
    const claimed = await this.transaction(() => {
      const current = this.first<PushDeliveryRow>('SELECT * FROM push_deliveries WHERE id = ?', id);
      if (!current) return false;
      const due = (current.state === 'pending' && (current.next_attempt_at ?? Infinity) <= now) ||
        (current.state === 'sending' && (current.recovery_at ?? Infinity) <= now);
      if (!due) return false;
      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', current.item_id,
      );
      if (!item || item.owner_id !== current.owner_id || item.state !== 'active') {
        this.state.storage.sql.exec(
          "UPDATE push_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'item_deleted', error_summary = 'The item was deleted before push began.' WHERE id = ?",
          id,
        );
        return false;
      }
      const firstAttempt = current.first_attempt_at ?? now;
      if (now - firstAttempt >= 30 * 24 * 60 * 60_000) {
        this.state.storage.sql.exec(
          "UPDATE push_deliveries SET state = 'manual_retry_required', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'idempotency_window_elapsed', error_summary = 'Automatic retry stopped after OneSignal’s 30-day idempotency window.' WHERE id = ?",
          id,
        );
        return false;
      }
      attempt = current.attempt_count + 1;
      this.state.storage.sql.exec(
        "UPDATE push_deliveries SET state = 'sending', attempt_count = ?, first_attempt_at = COALESCE(first_attempt_at, ?), " +
          'last_attempt_at = ?, next_attempt_at = NULL, recovery_at = ? WHERE id = ?',
        attempt,
        now,
        now,
        now + SENDING_LEASE_MS,
        id,
      );
      return true;
    }, now);
    if (!claimed) return;

    let result: Awaited<ReturnType<typeof sendOneSignalPush>>;
    if (this.env.DISPATCHER_TEST_MODE === 'true') {
      // Synthetic local acceptance only; test mode never calls OneSignal.
      result = { kind: 'accepted' as const, providerMessageId: 'synthetic-' + delivery.id };
    } else {
      const base = new URL(this.env.APP_BASE_URL);
      result = await sendOneSignalPush(this.env, {
        appId: this.env.ONESIGNAL_APP_ID!,
        subscriptionIds,
        idempotencyKey: delivery.idempotency_key,
        title: delivery.title,
        body: delivery.body,
        url: new URL(delivery.deep_link, base).toString(),
        iconUrl: new URL('/icons/icon-192.png', base).toString(),
      });
    }

    if (result.kind === 'accepted') {
      await this.transaction(() => {
        this.state.storage.sql.exec(
          'UPDATE push_deliveries SET state = ?, accepted_at = ?, provider_message_id = ?, ' +
            'next_attempt_at = NULL, recovery_at = NULL, error_code = NULL, error_summary = NULL WHERE id = ? AND state = \'sending\'',
          this.env.DISPATCHER_TEST_MODE === 'true' ? 'captured_local' : 'accepted',
          this.clock.now(),
          result.providerMessageId,
          id,
        );
      }, this.clock.now());
      return;
    }

    if (result.kind === 'no_subscriptions') {
      await this.transaction(() => {
        this.state.storage.sql.exec(
          "UPDATE push_deliveries SET state = 'skipped', next_attempt_at = NULL, recovery_at = NULL, " +
            "error_code = 'no_push_subscription', error_summary = 'OneSignal reported no subscribed targets for this installation.' " +
            "WHERE id = ? AND state = 'sending'",
          id,
        );
      }, this.clock.now());
      return;
    }

    await this.transaction(() => {
      const firstAttempt = delivery.first_attempt_at ?? now;
      const elapsed = now - firstAttempt;
      const delays = RETRY_DELAYS_MS;
      const delay = result.retryAfterMs ?? delays[Math.min(attempt - 1, delays.length - 1)] ?? 6 * 60 * 60_000;
      const retryAt = now + Math.max(1_000, delay);
      const withinProviderWindow = retryAt - firstAttempt < 30 * 24 * 60 * 60_000;
      const retryable = result.retryable && attempt < delays.length + 1 && elapsed < 30 * 24 * 60 * 60_000 && withinProviderWindow;
      const uncertainWithoutAutomaticRetry = result.uncertain && !retryable;
      const state = retryable ? 'pending' : uncertainWithoutAutomaticRetry ? 'manual_retry_required' : 'failed';
      this.state.storage.sql.exec(
        'UPDATE push_deliveries SET state = ?, next_attempt_at = ?, recovery_at = NULL, error_code = ?, error_summary = ? ' +
          "WHERE id = ? AND state = 'sending'",
        state,
        retryable ? retryAt : null,
        result.code,
        retryable
          ? 'OneSignal did not accept this attempt. The same idempotency key will be reused after bounded backoff.'
          : uncertainWithoutAutomaticRetry
            ? 'The provider outcome is uncertain; automatic retry stopped at the retry limit or idempotency window.'
            : 'OneSignal did not accept this push request.',
        id,
      );
    }, this.clock.now());
  }

  private async retryEmail(body: Record<string, unknown>): Promise<{ deliveryId: string }> {
    const ownerId = String(body.ownerId);
    const sourceType = body.sourceType === 'price' ? 'price' : 'review';
    const occurrenceId = String(sourceType === 'price' ? body.eventId : body.occurrenceId);
    const now = Number(body.now);
    const id = crypto.randomUUID();
    return this.transaction(() => {
      const row = this.first<DeliveryRow>(
        'SELECT * FROM email_deliveries WHERE occurrence_id = ? AND owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        occurrenceId,
        ownerId,
      );
      if (!row) throw new DispatcherError(404, 'No email delivery exists for this event.');
      const origin = sourceType === 'price'
        ? this.first<{ item_id: string; simulation?: number }>(
          'SELECT item_id, simulation FROM price_events WHERE id = ? AND owner_id = ?', occurrenceId, ownerId,
        )
        : this.first<{ item_id: string; simulation?: number }>(
          'SELECT item_id FROM review_occurrences WHERE id = ? AND owner_id = ?', occurrenceId, ownerId,
        );
      if (!origin) throw new DispatcherError(404, sourceType === 'price' ? 'No such price event.' : 'No such review event.');
      if (sourceType === 'price') this.assertPriceOwner(ownerId, Boolean(origin.simulation));
      if (!['failed', 'manual_retry_required'].includes(row.state)) {
        throw new DispatcherError(409, 'This delivery is not awaiting a manual retry.');
      }
      const item = this.first<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?', origin.item_id,
      );
      if (!item || item.owner_id !== ownerId || item.state !== 'active') throw new DispatcherError(404, 'No such active item.');
      if (!row.recipient || !row.payload_json) throw new DispatcherError(409, 'The original email was not eligible to send.');
      this.state.storage.sql.exec(
        'INSERT INTO email_deliveries(id, event_id, occurrence_id, owner_id, item_id, recipient, payload_json, ' +
          'idempotency_key, state, attempt_count, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'pending\', 0, ?, ?)',
        id,
        this.first<{ event_id: string }>('SELECT event_id FROM email_deliveries WHERE id = ?', row.id)?.event_id,
        occurrenceId,
        ownerId,
        origin.item_id,
        row.recipient,
        row.payload_json,
        sourceType + '-' + occurrenceId + '-manual-' + id,
        now,
        now,
      );
      return { deliveryId: id };
    }, now);
  }

  private async scheduleRecovery(now: number): Promise<void> {
    const attempt = (this.first<{ value: string }>(
      "SELECT value FROM dispatcher_meta WHERE key = 'recovery_attempt'",
    )?.value ? Number(this.first<{ value: string }>(
      "SELECT value FROM dispatcher_meta WHERE key = 'recovery_attempt'",
    )?.value) : 0) + 1;
    const delay = RECOVERY_DELAYS_MS[Math.min(attempt - 1, RECOVERY_DELAYS_MS.length - 1)] ?? 6 * 60 * 60_000;
    await this.state.storage.transaction(async (txn) => {
      this.state.storage.sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('recovery_attempt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(attempt),
      );
      this.state.storage.sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('recovery_after', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(now + delay),
      );
      await this.reconcileAlarm(txn, now);
    });
  }

  private async testAction(action: string, request: Request): Promise<Response> {
    if (this.env.DISPATCHER_TEST_MODE !== 'true') return json(404, { detail: 'Not found.' });
    if (action === 'fail-next-write') {
      this.failNextWrite = true;
      return json(200, { ok: true });
    }
    if (action === 'fail-next-email-permanently') {
      this.failNextEmailPermanently += 1;
      return json(200, { ok: true });
    }
    if (action === 'reset') {
      this.testAlphaQuotaGate?.releaseResponse();
      this.testAlphaQuotaGate = null;
      this.testAlphaProviderRequests = 0;
      this.testAlphaHttpRequests = 0;
      this.testAlpacaProviderRequests = 0;
      this.testAlpacaHttpRequests = 0;
      this.testAlpacaEvaluations = 0;
      this.testTwelveDataProviderRequests = 0;
      this.testFinnhubProviderRequests = 0;
      this.testProviderCallOrder = [];
      await this.state.storage.transaction(async (txn) => {
        this.state.storage.sql.exec(
          'DELETE FROM inbox_items; DELETE FROM push_deliveries; DELETE FROM email_deliveries; DELETE FROM notification_events; ' +
            'DELETE FROM review_occurrences; DELETE FROM review_reminders; DELETE FROM idempotency_requests; ' +
            'DELETE FROM price_monitor_incidents; DELETE FROM price_events; DELETE FROM price_observations; DELETE FROM price_gaps; ' +
            'DELETE FROM price_rule_revisions; DELETE FROM price_rules; DELETE FROM price_listing_work; ' +
            'DELETE FROM email_preferences; DELETE FROM scheduler_items; DELETE FROM dispatcher_meta',
        );
        await txn.deleteAlarm();
      });
      this.dailyProviderOverride = null;
      this.dailyProviderSelectionOverride = null;
      this.testPriceOwnerIdOverride = null;
      return json(200, { ok: true });
    }
    if (action === 'run-alarm') {
      await this.alarm();
      return json(200, { ok: true });
    }
    if (action === 'seed-legacy-alpha-response-rejection') {
      const body = await request.json().catch(() => null) as { ownerId?: unknown; ruleId?: unknown } | null;
      if (!body || typeof body.ownerId !== 'string' || !body.ownerId.trim() ||
          typeof body.ruleId !== 'string' || !body.ruleId.trim()) {
        return json(400, { detail: 'An isolated test owner and existing price rule are required.' });
      }
      const ownerId = body.ownerId.trim();
      const ruleId = body.ruleId.trim();
      const activatedAt = Date.parse('2026-10-01T13:00:00.000Z');
      const legacyDiagnostic = 'Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=200.';
      const listingKey = await this.transaction(() => {
        const row = this.first<PriceRuleRow>(
          'SELECT * FROM price_rules WHERE id = ? AND owner_id = ?', ruleId, ownerId,
        );
        if (!row || row.state !== 'active' || !row.simulation) return null;
        const oldListingKey = row.listing_key;
        const nextListingKey = this.priceListingKey('alpha-vantage', row.mic, row.currency, row.symbol);
        if (oldListingKey === nextListingKey || this.first(
          'SELECT listing_key FROM price_listing_work WHERE listing_key = ?', nextListingKey,
        )) return null;
        const work = this.first<PriceListingWorkRow>(
          'SELECT * FROM price_listing_work WHERE listing_key = ?', oldListingKey,
        );
        const revision = this.first<{ snapshot_json: string }>(
          'SELECT snapshot_json FROM price_rule_revisions WHERE rule_id = ? AND revision = ?', row.id, row.revision,
        );
        if (!work || !revision) return null;
        const snapshot = JSON.parse(revision.snapshot_json) as Record<string, unknown>;
        snapshot.listingKey = nextListingKey;
        snapshot.provider = 'alpha-vantage';
        snapshot.simulation = false;
        this.state.storage.sql.exec(
          "UPDATE price_rules SET listing_key = ?, data_provider = 'alpha-vantage', simulation = 0, state = 'blocked', " +
            "activated_at = ?, first_session_date = '2026-10-01', blocked_reason = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
          nextListingKey, activatedAt, ALPHA_RESPONSE_REJECTED_BLOCK_REASON, this.clock.now(), row.id, ownerId,
        );
        this.state.storage.sql.exec(
          'UPDATE price_rule_revisions SET effective_at = ?, first_session_date = \'2026-10-01\', snapshot_json = ? ' +
            'WHERE rule_id = ? AND revision = ?',
          activatedAt, JSON.stringify(snapshot), row.id, row.revision,
        );
        this.state.storage.sql.exec(
          "UPDATE price_listing_work SET listing_key = ?, data_provider = 'alpha-vantage', next_check_at = NULL, " +
            "claim_token = NULL, claim_until = NULL, status = 'blocked', retry_count = 0, " +
            "error_code = 'provider_response_rejected', error_summary = ?, updated_at = ? WHERE listing_key = ?",
          nextListingKey, legacyDiagnostic, this.clock.now(), oldListingKey,
        );
        return nextListingKey;
      }, this.clock.now());
      if (!listingKey) return json(409, { detail: 'The isolated test rule could not be prepared for legacy recovery.' });
      return json(200, { ok: true, listingKey, activatedAt, firstSessionDate: '2026-10-01' });
    }
    if (action === 'run-price-work') {
      const body = await request.json().catch(() => null) as { listingKey?: unknown; now?: unknown } | null;
      if (typeof body?.listingKey !== 'string' || typeof body.now !== 'number' || !Number.isFinite(body.now)) {
        return json(400, { detail: 'A listing key and finite test instant are required.' });
      }
      if (this.env.DISPATCHER_TEST_MODE === 'true') {
        this.testSuppressPriceWorkUntil = Math.max(this.clock.now(), body.now) + 24 * 60 * 60_000;
      }
      await this.processPriceListing(body.listingKey, body.now);
      return json(200, { ok: true });
    }
    if (action === 'wait-alpha-quota-request') {
      if (!this.testAlphaQuotaGate) return json(409, { detail: 'No deferred Alpha quota fixture is configured.' });
      await this.testAlphaQuotaGate.started;
      return json(200, { started: true });
    }
    if (action === 'release-alpha-quota') {
      if (!this.testAlphaQuotaGate) return json(409, { detail: 'No deferred Alpha quota fixture is configured.' });
      this.testAlphaQuotaGate.releaseResponse();
      return json(200, { released: true });
    }
    if (action === 'configure-price-provider') {
      const body = await request.json().catch(() => null) as {
        barValues?: { open?: string; high?: string; low?: string; close?: string };
        missingDates?: string[];
        barSessionDateOverrides?: Record<string, string>;
        splitEvents?: DailyCorporateAction[];
        metadataOverride?: Record<string, string>;
        barDelayMs?: number;
        barFailure?: string;
        splitFailure?: string;
        quotaRetryAfterMs?: number;
      } | null;
      if (!body || !this.env.DISPATCHER_TEST_MODE) return json(400, { detail: 'The isolated fake-provider configuration is missing.' });
      const provider = new FakeDailyMarketDataProvider();
      if (body.barValues) {
        provider.barValues = {
          open: body.barValues.open ?? '100',
          high: body.barValues.high ?? '102',
          low: body.barValues.low ?? '98',
          close: body.barValues.close ?? '100',
        };
      }
      provider.missingDates = new Set(Array.isArray(body.missingDates) ? body.missingDates : []);
      if (body.barSessionDateOverrides) provider.barSessionDateOverrides = body.barSessionDateOverrides;
      provider.splitEvents = Array.isArray(body.splitEvents) ? body.splitEvents : [];
      if (body.metadataOverride) provider.metadataOverride = body.metadataOverride;
      provider.barDelayMs = Number.isFinite(body.barDelayMs) ? Math.max(0, Math.min(body.barDelayMs!, 5000)) : 0;
      if (body.barFailure) provider.barFailure = body.barFailure === 'quota'
        ? new DailyMarketDataUnavailable('Synthetic provider quota response.', true, body.quotaRetryAfterMs ?? null, true)
        : new DailyMarketDataUnavailable(body.barFailure, false);
      if (body.splitFailure) provider.splitFailure = body.splitFailure === 'quota'
        ? new DailyMarketDataUnavailable('Synthetic provider quota response.', true, body.quotaRetryAfterMs ?? null, true)
        : new DailyMarketDataUnavailable(body.splitFailure, false);
      this.dailyProviderOverride = provider;
      this.dailyProviderSelectionOverride = null;
      this.testPriceOwnerIdOverride = null;
      this.testAlphaQuotaGate = null;
      this.testAlphaProviderRequests = 0;
      this.testAlphaHttpRequests = 0;
      this.testAlpacaProviderRequests = 0;
      this.testAlpacaHttpRequests = 0;
      this.testAlpacaEvaluations = 0;
      this.testTwelveDataProviderRequests = 0;
      this.testFinnhubProviderRequests = 0;
      this.testProviderCallOrder = [];
      return json(200, { ok: true });
    }
    if (action === 'configure-alpha-vantage') {
      const body = await request.json().catch(() => null) as { ownerId?: unknown; fixture?: unknown; fixtureId?: unknown } | null;
      const fixtures = ['hit', 'nonhit', 'quota', 'entitlement', 'deferred-quota', 'issuer-mismatch', 'cik-drift', 'empty-bars'];
      if (!body || typeof body.ownerId !== 'string' || !body.ownerId.trim() ||
          (typeof body.fixture !== 'undefined' && (typeof body.fixture !== 'string' || !fixtures.includes(body.fixture))) ||
          (typeof body.fixtureId !== 'undefined' && (typeof body.fixtureId !== 'string' || !/^[a-f0-9-]{1,64}$/i.test(body.fixtureId)))) {
        return json(400, { detail: 'An isolated test owner ID is required.' });
      }
      this.clearTestProviderDenials();
      const fixture = typeof body.fixture === 'string' ? body.fixture : 'hit';
      const fixtureId = typeof body.fixtureId === 'string' ? body.fixtureId : crypto.randomUUID();
      const testEnv = {
        ...this.env,
        DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
        ALPHA_VANTAGE_API_KEY: `synthetic-alpha-${fixture}-${fixtureId}`,
        PRICE_EVENTS_LIVE_ENABLED: 'true',
        PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
        PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
        PRICE_EVENTS_ALPACA_FALLBACK_ENABLED: 'false',
        PRICE_EVENTS_OWNER_USER_ID: body.ownerId.trim(),
        DISPATCHER_TEST_MODE: 'true',
      } as Env;
      const selection = selectDailyMarketDataProvider(testEnv, createSyntheticAlphaRequestTiming());
      if (!selection.provider || selection.provider.name !== 'alpha-vantage' || selection.simulationOnly) {
        return json(422, { detail: selection.blockedReason ?? 'The isolated Alpha Vantage selection gate did not pass.' });
      }
      this.testAlphaQuotaGate = null;
      this.testAlphaProviderRequests = 0;
      this.testAlphaHttpRequests = 0;
      this.testAlpacaProviderRequests = 0;
      this.testAlpacaHttpRequests = 0;
      this.testAlpacaEvaluations = 0;
      this.testTwelveDataProviderRequests = 0;
      this.testFinnhubProviderRequests = 0;
      this.testProviderCallOrder = [];
      this.dailyProviderOverride = null;
      if (fixture === 'deferred-quota') {
        const gate = createDeferredAlphaQuotaGate();
        this.testAlphaQuotaGate = gate;
        const provider: DailyMarketDataProvider = {
          name: selection.provider.name,
          getSplitEvents: async () => {
            this.testAlphaProviderRequests += 1;
            gate.signalStarted();
            await gate.response;
            throw new DailyMarketDataUnavailable(
              'Synthetic Alpha Vantage request quota reached.', true, 2 * 60 * 60_000, true,
            );
          },
          getDailyBars: async () => {
            throw new Error('The deferred quota fixture must stop before daily-bar retrieval.');
          },
        };
        this.dailyProviderSelectionOverride = { ...selection, provider };
      } else {
        const provider: DailyMarketDataProvider = {
          name: selection.provider.name,
          getSplitEvents: async (request) => {
            this.testAlphaProviderRequests += 1;
            return selection.provider!.getSplitEvents(request);
          },
          getDailyBars: async (request) => {
            this.testAlphaProviderRequests += 1;
            return selection.provider!.getDailyBars(request);
          },
        };
        this.dailyProviderSelectionOverride = { ...selection, provider };
      }
      this.testPriceOwnerIdOverride = body.ownerId.trim();
      return json(200, { ok: true });
    }
    if (action === 'configure-alpha-alpaca-fallback') {
      const body = await request.json().catch(() => null) as {
        ownerId?: unknown; alphaFixture?: unknown; alpacaFixture?: unknown; fixtureId?: unknown;
        chainFixture?: unknown; alpacaReplayFixture?: unknown;
      } | null;
      const alphaFixtures = [
        'hit', 'nonhit', 'quota', 'entitlement', 'response-rejected', 'transient', 'issuer-mismatch', 'cik-drift',
        'transient-long', 'empty-bars', 'no-primary-key',
      ];
      const alpacaFixtures = [
        'hit', 'quota', 'transport', 'unreadable-json', 'invalid-feed', 'adjusted-bars', 'wrong-session',
        'wrong-issuer', 'malformed-splits', 'missing-bar', 'duplicate-session', 'delayed-hit',
        'production-http', 'captured-public', 'entitlement', 'credential-denied', 'credential-denied-once',
        'response-rejected',
      ];
      const chainFixtures = ['third-success', 'fourth-success', 'third-capacity'];
      if (!body || typeof body.ownerId !== 'string' || !body.ownerId.trim() ||
          typeof body.alphaFixture !== 'string' || !alphaFixtures.includes(body.alphaFixture) ||
          typeof body.alpacaFixture !== 'string' || !alpacaFixtures.includes(body.alpacaFixture) ||
          (typeof body.chainFixture !== 'undefined' && (typeof body.chainFixture !== 'string' || !chainFixtures.includes(body.chainFixture))) ||
          (typeof body.fixtureId !== 'undefined' && (typeof body.fixtureId !== 'string' || !/^[a-f0-9-]{1,64}$/i.test(body.fixtureId)))) {
        return json(400, { detail: 'Synthetic Alpha and Alpaca fixture names plus an isolated test owner are required.' });
      }
      const replayFixture = body.alpacaReplayFixture as CapturedAlpacaReplayFixture | undefined;
      if (body.alpacaFixture === 'captured-public' && (!replayFixture ||
          replayFixture.accounting?.rawResponseBodiesRetained !== false ||
          replayFixture.accounting?.credentialsRetained !== false ||
          replayFixture.accounting?.authHeadersRetained !== false ||
          replayFixture.accounting?.opaqueTokensRetained !== false ||
          replayFixture.bars?.paginationComplete !== true || replayFixture.corporateActions?.paginationComplete !== true ||
          !Array.isArray(replayFixture.bars?.pages) || !Array.isArray(replayFixture.corporateActions?.pages))) {
        return json(400, { detail: 'A sanitized, pagination-complete Alpaca replay fixture is required.' });
      }
      this.clearTestProviderDenials();
      const fixtureId = typeof body.fixtureId === 'string' ? body.fixtureId : crypto.randomUUID();
      const testEnv = {
        ...this.env,
        DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
        ALPHA_VANTAGE_API_KEY: body.alphaFixture === 'no-primary-key'
          ? undefined
          : `synthetic-alpha-${body.alphaFixture}-${fixtureId}`,
        PRICE_EVENTS_LIVE_ENABLED: 'true',
        PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: body.alphaFixture === 'no-primary-key' ? 'false' : 'true',
        PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: body.alphaFixture === 'no-primary-key' ? 'false' : 'true',
        PRICE_EVENTS_OWNER_USER_ID: body.ownerId.trim(),
        PRICE_EVENTS_ALPACA_FALLBACK_ENABLED: 'true',
        ALPACA_API_KEY_ID: 'synthetic-alpaca-key-id',
        ALPACA_API_SECRET_KEY: 'synthetic-alpaca-secret',
        ALPACA_TRADING_ENV: 'paper',
        PRICE_EVENTS_ALPACA_SPLIT_COVERAGE_VERIFIED: 'true',
        PRICE_EVENTS_ALPACA_DISPLAY_RIGHTS_VERIFIED: 'true',
        DISPATCHER_TEST_MODE: 'true',
      } as Env;
      const selection = selectDailyMarketDataProvider(testEnv, createSyntheticAlphaRequestTiming());
      if ((selection.provider && selection.provider.name !== 'alpha-vantage') ||
          (!selection.provider && (body.alphaFixture !== 'no-primary-key' || selection.fallbackProvider?.name !== 'alpaca')) ||
          selection.simulationOnly || selection.fallbackProvider?.name !== 'alpaca') {
        return json(422, { detail: selection.blockedReason ?? selection.fallbackBlockedReason ?? 'Synthetic provider selections did not pass their isolated gates.' });
      }
      const syntheticAlphaFetch: typeof fetch = async (input) => {
        this.testAlphaHttpRequests += 1;
        const url = new URL(String(input));
        const functionName = url.searchParams.get('function');
        const symbol = url.searchParams.get('symbol') ?? 'AAPL';
        if (functionName === 'SPLITS') {
          if (body.alphaFixture === 'quota') {
            return Response.json({ Note: 'The API rate limit is 25 requests per day.' }, { status: 429 });
          }
          if (body.alphaFixture === 'entitlement') {
            return Response.json({ Information: 'This endpoint is available under a premium subscription.' }, { status: 403 });
          }
          if (body.alphaFixture === 'response-rejected') {
            return Response.json({ Information: 'Alpha did not return requested split data.' });
          }
          if (body.alphaFixture === 'transient' || body.alphaFixture === 'transient-long') {
            return Response.json({ Information: 'Synthetic Alpha transient failure.' }, {
              status: 503,
              ...(body.alphaFixture === 'transient-long' ? { headers: { 'Retry-After': '14400' } } : {}),
            });
          }
          return Response.json({ symbol, data: [] });
        }
        if (functionName === 'OVERVIEW') {
          return Response.json({
            Symbol: symbol, Exchange: 'NASDAQ', Currency: 'USD', AssetType: 'Common Stock',
            Name: body.alphaFixture === 'issuer-mismatch' ? 'Different Issuer Inc.' : 'Apple Inc.', CIK: '320193',
          });
        }
        if (functionName === 'TIME_SERIES_DAILY') {
          const dates = ['2026-09-30', '2026-10-01', '2026-10-02', '2026-10-05'];
          return Response.json({
            'Meta Data': { '2. Symbol': symbol, '5. Time Zone': 'US/Eastern' },
            'Time Series (Daily)': body.alphaFixture === 'empty-bars' ? {} : Object.fromEntries(dates.map((date) => [date, {
              '1. open': '100', '2. high': '102', '3. low': '98', '4. close': '100',
            }])),
          });
        }
        return Response.json({ Error: 'Unsupported synthetic Alpha function.' }, { status: 400 });
      };
      const alphaProvider = new AlphaVantageDailyProvider(
        String(testEnv.ALPHA_VANTAGE_API_KEY), createSyntheticAlphaRequestTiming(), syntheticAlphaFetch,
      );
      const trackedAlpha: DailyMarketDataProvider = {
        name: 'alpha-vantage',
        getSplitEvents: async (request) => {
          this.testAlphaProviderRequests += 1;
          this.testProviderCallOrder.push('alpha-vantage');
          return alphaProvider.getSplitEvents(request);
        },
        getDailyBars: async (request) => {
          this.testAlphaProviderRequests += 1;
          return alphaProvider.getDailyBars(request);
        },
      };
      const fakeAlpacaProvider = body.alpacaFixture === 'production-http' || body.alpacaFixture === 'unreadable-json' ||
        body.alpacaFixture === 'captured-public' ||
        body.alpacaFixture === 'credential-denied-once'
        ? null
        : new FakeDailyMarketDataProvider('alpaca');
      let alpacaCredentialDenialCount = 0;
      const replayPage = <T extends { status: number; response: Record<string, unknown> }>(pages: T[], url: URL): T => {
        const pageIndex = url.searchParams.has('page_token') ? 1 : 0;
        const page = pages[pageIndex];
        if (!page) throw new Error('The captured Alpaca fixture lacks the requested page.');
        return page;
      };
      const fixtureAlpacaFetch: typeof fetch = async (input, init) => {
        this.testAlpacaHttpRequests += 1;
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = input instanceof Request ? input.method : init?.method ?? 'GET';
        if (method !== 'GET') throw new Error('Only fixture GET requests are supported.');
        if (url.hostname === 'data.alpaca.markets' && url.pathname === '/v1/corporate-actions') {
          if (body.alpacaFixture === 'unreadable-json') return new Response('{not-json', { status: 200 });
          if (body.alpacaFixture === 'credential-denied-once' && alpacaCredentialDenialCount++ === 0) {
            return Response.json({ message: 'Synthetic Alpaca key rejection.' }, { status: 401 });
          }
          if (body.alpacaFixture === 'captured-public' && replayFixture) {
            const coverage = replayFixture.corporateActions.requestCoverage;
            if (url.searchParams.get('start') !== coverage.processDateStart ||
                url.searchParams.get('end') !== coverage.processDateEnd ||
                url.searchParams.get('types') !== coverage.types.join(',') ||
                url.searchParams.get('symbols') !== 'AAPL' || url.searchParams.get('region') !== coverage.region ||
                url.searchParams.get('data_quality') !== coverage.dataQuality ||
                url.searchParams.get('limit') !== '1000' || url.searchParams.get('sort') !== 'asc') {
              throw new Error('Production Alpaca parser changed the captured corporate-action query coverage.');
            }
            return Response.json(replayPage(replayFixture.corporateActions.pages, url).response,
              { status: replayPage(replayFixture.corporateActions.pages, url).status });
          }
          return Response.json({
            corporate_actions: { forward_splits: [], reverse_splits: [], unit_splits: [] },
            next_page_token: null,
          });
        }
        if (url.hostname === 'paper-api.alpaca.markets' && url.pathname === '/v2/assets/AAPL') {
          if (body.alpacaFixture === 'captured-public' && replayFixture) {
            return Response.json(replayFixture.asset.response, { status: replayFixture.asset.status });
          }
          return Response.json({
            id: '00000000-0000-4000-8000-000000000001',
            symbol: 'AAPL',
            name: 'Apple Inc.',
            exchange: 'NASDAQ',
            class: 'us_equity',
            status: 'active',
          });
        }
        if (url.hostname === 'data.alpaca.markets' && url.pathname === '/v2/stocks/bars') {
          if (body.alpacaFixture === 'captured-public' && replayFixture) {
            const coverage = replayFixture.bars.requestCoverage;
            if (url.searchParams.get('feed') !== coverage.feed ||
                url.searchParams.get('adjustment') !== coverage.adjustment ||
                url.searchParams.get('timeframe') !== coverage.timeframe ||
                url.searchParams.get('start') !== coverage.start || url.searchParams.get('end') !== coverage.end ||
                url.searchParams.get('symbols') !== 'AAPL' || url.searchParams.get('currency') !== coverage.currency ||
                url.searchParams.get('asof') !== '-' || url.searchParams.get('limit') !== '10000' ||
                url.searchParams.get('sort') !== 'asc') {
              throw new Error('Production Alpaca parser changed the captured raw SIP bar query coverage.');
            }
            const page = replayPage(replayFixture.bars.pages, url);
            return Response.json(page.response, { status: page.status });
          }
          return Response.json({
            symbol: 'AAPL',
            bars: [
              { t: '2026-10-01T13:30:00Z', o: 100, h: 102, l: 98, c: 100 },
              { t: '2026-10-02T13:30:00Z', o: 100, h: 102, l: 98, c: 100 },
            ],
            next_page_token: null,
          });
        }
        throw new Error('Unexpected Alpaca fixture endpoint.');
      };
      const alpacaProvider: DailyMarketDataProvider = fakeAlpacaProvider
        ? fakeAlpacaProvider
        : new AlpacaDailyMarketDataProvider(
            'synthetic-alpaca-key-id', 'synthetic-alpaca-secret', 'paper', fixtureAlpacaFetch,
          );
      if (fakeAlpacaProvider && body.alpacaFixture === 'quota') {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic Alpaca request rate limit reached.', true, 3 * 60 * 60_000, false,
          'provider_burst_limit', 'corporate_actions', 429,
        );
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'transport') {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic Alpaca transport failure.', true, 10 * 60_000, false,
          'provider_transport_failure', 'corporate_actions', null,
        );
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'response-rejected') {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic Alpaca HTTP 400 provider response rejection.', false, null, false,
          'provider_response_rejected', 'corporate_actions', 400,
        );
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'entitlement') {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic Alpaca entitlement denial.', false, null, false,
          'provider_endpoint_entitlement', 'corporate_actions', 403,
        );
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'credential-denied') {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic Alpaca key rejection.', false, null, false,
          'provider_credentials_rejected', 'corporate_actions', 401,
        );
      } else if (fakeAlpacaProvider && body.chainFixture) {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic Alpaca endpoint entitlement denial.', false, null, false,
          'provider_endpoint_entitlement', 'corporate_actions', 403,
        );
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'invalid-feed') {
        fakeAlpacaProvider.metadataOverride = { feed: 'iex' };
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'adjusted-bars') {
        fakeAlpacaProvider.metadataOverride = { adjustmentMode: 'split' as 'none' };
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'wrong-session') {
        fakeAlpacaProvider.barSessionDateOverrides = { '2026-10-01': '2026-09-30' };
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'wrong-issuer') {
        fakeAlpacaProvider.metadataOverride = {
          securityIdentity: {
            scheme: 'ALPACA_ASSET_ID', value: '00000000-0000-4000-8000-000000000002',
            issuerName: 'Different Issuer Inc.',
          },
        };
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'malformed-splits') {
        fakeAlpacaProvider.splitFailure = new DailyMarketDataUnavailable(
          'Synthetic malformed Alpaca split response.', false, null, false,
          'provider_data_invalid', 'corporate_actions', 200,
        );
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'missing-bar') {
        fakeAlpacaProvider.missingDates.add('2026-10-01');
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'duplicate-session') {
        fakeAlpacaProvider.duplicateSessionDates.add('2026-10-01');
      } else if (fakeAlpacaProvider && body.alpacaFixture === 'delayed-hit') {
        fakeAlpacaProvider.barDelayMs = 750;
      }
      const trackedAlpaca: DailyMarketDataProvider = {
        name: 'alpaca',
        getSplitEvents: async (request) => {
          this.testAlpacaProviderRequests += 1;
          this.testProviderCallOrder.push('alpaca');
          return alpacaProvider.getSplitEvents(request);
        },
        getDailyBars: async (request) => {
          this.testAlpacaProviderRequests += 1;
          return alpacaProvider.getDailyBars(request);
        },
      };
      const chainFallbacks: DailyMarketDataProvider[] = [trackedAlpaca];
      if (body.chainFixture === 'third-success' || body.chainFixture === 'fourth-success' ||
          body.chainFixture === 'third-capacity') {
        const fakeTwelveDataProvider = new FakeDailyMarketDataProvider('twelvedata');
        if (body.chainFixture === 'fourth-success') {
          fakeTwelveDataProvider.splitFailure = new DailyMarketDataUnavailable(
            'Synthetic Twelve Data credential rejection.', false, null, false,
            'provider_credentials_rejected', 'splits', 401,
          );
        }
        chainFallbacks.push({
          name: 'twelvedata',
          getSplitEvents: async (request) => {
            this.testTwelveDataProviderRequests += 1;
            this.testProviderCallOrder.push('twelvedata');
            return fakeTwelveDataProvider.getSplitEvents(request);
          },
          getDailyBars: async (request) => {
            this.testTwelveDataProviderRequests += 1;
            const history = await fakeTwelveDataProvider.getDailyBars(request);
            const issuerName = request.savedSecurityIdentity?.issuerName ?? 'Apple Inc.';
            return {
              ...history,
              feed: 'time_series',
              securityIdentity: {
                scheme: 'TWELVE_DATA_LISTING',
                value: `${request.symbol}|${request.mic}|synthetic-issuer`.toLowerCase(),
                issuerName,
              },
            };
          },
        });
      }
      if (body.chainFixture === 'fourth-success') {
        const fakeFinnhubProvider = new FakeDailyMarketDataProvider('finnhub');
        chainFallbacks.push({
          name: 'finnhub',
          getSplitEvents: async (request) => {
            this.testFinnhubProviderRequests += 1;
            this.testProviderCallOrder.push('finnhub');
            return fakeFinnhubProvider.getSplitEvents(request);
          },
          getDailyBars: async (request) => {
            this.testFinnhubProviderRequests += 1;
            return fakeFinnhubProvider.getDailyBars(request);
          },
        });
      }
      this.testAlphaProviderRequests = 0;
      this.testAlphaHttpRequests = 0;
      this.testAlpacaProviderRequests = 0;
      this.testAlpacaHttpRequests = 0;
      this.testAlpacaEvaluations = 0;
      this.testTwelveDataProviderRequests = 0;
      this.testFinnhubProviderRequests = 0;
      this.testProviderCallOrder = [];
      this.testAlphaQuotaGate = null;
      this.dailyProviderOverride = null;
      this.dailyProviderSelectionOverride = {
        ...selection,
        provider: selection.provider ? trackedAlpha : null,
        fallbackProviders: chainFallbacks,
        fallbackProvider: chainFallbacks[0] ?? null,
      };
      this.testPriceOwnerIdOverride = body.ownerId.trim();
      return json(200, { ok: true, fixtureId });
    }
    if (action === 'inspect') {
      const providerRequestsReservedByProvider: Record<string, number | null> = {};
      for (const [provider, keys] of [
        ['alpha-vantage', [ALPHA_REQUEST_RESERVATIONS_KEY, 'price_request_reservations']],
        ['alpaca', [ALPACA_REQUEST_RESERVATIONS_KEY]],
        ['twelvedata', [TWELVE_DATA_REQUEST_RESERVATIONS_KEY]],
        ['finnhub', [FINNHUB_REQUEST_RESERVATIONS_KEY]],
      ] as const) {
        const unique = new Map<string, PriceRequestReservation>();
        let invalid = false;
        for (const key of keys) {
          const savedReservations = this.first<{ value: string }>(
            'SELECT value FROM dispatcher_meta WHERE key = ?', key,
          )?.value;
          if (!savedReservations) continue;
          try {
            const parsed: unknown = JSON.parse(savedReservations);
            if (!Array.isArray(parsed) || !parsed.every((entry: unknown) => isPriceRequestReservation(entry))) {
              invalid = true;
              break;
            }
            for (const entry of parsed as PriceRequestReservation[]) {
              unique.set(String(entry.at) + ':' + String(entry.count), entry);
            }
          } catch {
            invalid = true;
            break;
          }
        }
        providerRequestsReservedByProvider[provider] = invalid
          ? null
          : [...unique.values()].reduce((sum, entry) => sum + entry.count, 0);
      }
      const providerRequestsReserved = Object.values(providerRequestsReservedByProvider).some((value) => value === null)
        ? null
        : Object.values(providerRequestsReservedByProvider).reduce<number>((sum, value) => sum + (value ?? 0), 0);
      const emailPreviews = this.query<{ event_id: string; state: string; payload_json: string | null }>(
        'SELECT event_id, state, payload_json FROM email_deliveries',
      ).flatMap((delivery) => {
        if (!delivery.payload_json) return [];
        try {
          const payload = JSON.parse(delivery.payload_json) as Partial<EmailPayload>;
          return typeof payload.subject === 'string' && typeof payload.text === 'string'
            ? [{ eventId: delivery.event_id, state: delivery.state, subject: payload.subject, text: payload.text }]
            : [];
        } catch {
          return [];
        }
      });
      return json(200, {
        reminders: this.query<{ id: string; state: string; scheduled_at: number }>('SELECT id, state, scheduled_at FROM review_reminders'),
        occurrences: this.query<{ id: string; state: string; item_id: string; owner_id: string }>(
          'SELECT id, state, item_id, owner_id FROM review_occurrences',
        ),
        deliveries: this.query<{ state: string; attempt_count: number; next_attempt_at: number | null }>('SELECT state, attempt_count, next_attempt_at FROM email_deliveries'),
        pushDeliveries: this.query<{ idempotency_key: string; state: string; attempt_count: number; next_attempt_at: number | null; error_code: string | null; provider_message_id: string | null; deep_link: string }>(
          'SELECT idempotency_key, state, attempt_count, next_attempt_at, error_code, provider_message_id, deep_link FROM push_deliveries',
        ),
        emailPreviews,
        providerRequestsReserved,
        providerRequestsReservedByProvider,
        providerCooldownUntil: this.first<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', PRICE_PROVIDER_COOLDOWN_KEY,
        )?.value ? Number(this.first<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', PRICE_PROVIDER_COOLDOWN_KEY,
        )?.value) : null,
        alpacaCooldownUntil: this.first<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', ALPACA_PROVIDER_COOLDOWN_KEY,
        )?.value ? Number(this.first<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', ALPACA_PROVIDER_COOLDOWN_KEY,
        )?.value) : null,
        priceRules: this.query<{ id: string; state: string; revision: number; last_checked_session_date: string | null; processed_through_session_date: string | null; gap_from: string | null; blocked_reason: string | null }>(
          'SELECT id, state, revision, last_checked_session_date, processed_through_session_date, gap_from, blocked_reason FROM price_rules',
        ),
        priceEvents: this.query<Record<string, unknown>>('SELECT * FROM price_events'),
        priceGaps: this.query<Record<string, unknown>>('SELECT * FROM price_gaps'),
        priceObservations: this.query<{ listing_key: string; session_date: string; split_events_json: string }>(
          'SELECT listing_key, session_date, split_events_json FROM price_observations',
        ),
        priceWork: this.query<{ listing_key: string; data_provider: string; status: string; next_check_at: number | null; retry_count: number; error_code: string | null; error_summary: string | null; security_identity_type: string | null; security_identity_value: string | null; provider_identity_value: string | null }>('SELECT listing_key, data_provider, status, next_check_at, retry_count, error_code, error_summary, security_identity_type, security_identity_value, provider_identity_value FROM price_listing_work'),
        providerIdentities: this.query<{ listing_key: string; data_provider: string; identity_scheme: string; identity_value: string; issuer_name: string }>(
          'SELECT listing_key, data_provider, identity_scheme, identity_value, issuer_name FROM price_provider_identities',
        ),
        fakeProviderCalls: this.dailyProviderOverride instanceof FakeDailyMarketDataProvider
          ? { bars: this.dailyProviderOverride.calls.length, splits: this.dailyProviderOverride.splitCalls.length }
          : null,
        deferredAlphaProviderRequests: this.testAlphaProviderRequests,
        syntheticAlphaHttpRequests: this.testAlphaHttpRequests,
        syntheticAlpacaProviderRequests: this.testAlpacaProviderRequests,
        syntheticAlpacaHttpRequests: this.testAlpacaHttpRequests,
        syntheticAlpacaEvaluations: this.testAlpacaEvaluations,
        syntheticTwelveDataProviderRequests: this.testTwelveDataProviderRequests,
        syntheticFinnhubProviderRequests: this.testFinnhubProviderRequests,
        providerCallOrder: [...this.testProviderCallOrder],
        persistentlyUnavailableProviders: this.query<{ key: string }>(
          'SELECT key FROM dispatcher_meta WHERE key LIKE ?', `${PROVIDER_UNAVAILABLE_PREFIX}%`,
        ).map((entry) => entry.key.slice(PROVIDER_UNAVAILABLE_PREFIX.length)),
        inboxCount: this.first<{ count: number }>('SELECT COUNT(*) AS count FROM inbox_items')?.count ?? 0,
        notificationCount: this.first<{ count: number }>('SELECT COUNT(*) AS count FROM notification_events')?.count ?? 0,
        alarm: await this.state.storage.getAlarm(),
      });
    }
    return json(404, { detail: 'Unknown test operation.' });
  }
}
