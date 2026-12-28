/**
 * Types and Zod schemas shared by the Worker API and the web client,
 * so validation is defined once (ADR-0004).
 */

export const NOTIFICATION_CHANNELS = ['push', 'email', 'in_app'] as const;
export type NotificationChannelType = (typeof NOTIFICATION_CHANNELS)[number];

/**
 * Three-state channel selection. See ADR-0007 — these states are NOT
 * interchangeable and must never be normalised to one another:
 *
 *   null  -> inherit the account default for this category
 *   []    -> explicitly silent; never notify, regardless of defaults
 *   [...] -> explicit override of the account default
 */
export type ChannelSelection = readonly NotificationChannelType[] | null;

/** Maximum UTF-16 code units accepted for a saved thesis, used by API and UI. */
export const MAX_THESIS_LENGTH = 20_000;

/** Channels implemented by the first time-reminder slice. */
export const REVIEW_REMINDER_CHANNELS = ['push', 'in_app', 'email'] as const;
export type ReviewReminderChannel = (typeof REVIEW_REMINDER_CHANNELS)[number];

export const QUOTE_FRESHNESS = ['realtime', 'delayed', 'stale', 'unavailable'] as const;
export type QuoteFreshness = (typeof QUOTE_FRESHNESS)[number];

export const ALPHA_RESPONSE_REJECTED_BLOCK_REASON =
  'Alpha Vantage did not return the requested market data.';
export const ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC =
  'Daily price source failure: provider=alpha-vantage; category=provider_response_rejected; function=SPLITS; http_status=200.';
export const LEGACY_ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC =
  'Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=200.';

export function isRecoverableAlphaSplitsResponseRejection(input: {
  provider: string | null | undefined;
  blockedReason: string | null | undefined;
  errorCode: string | null | undefined;
  errorSummary: string | null | undefined;
}): boolean {
  return input.provider === 'alpha-vantage' &&
    input.blockedReason === ALPHA_RESPONSE_REJECTED_BLOCK_REASON &&
    input.errorCode === 'provider_response_rejected' &&
    (input.errorSummary === ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC ||
      input.errorSummary === LEGACY_ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC);
}
