/**
 * Effective delivery channels (§D.1, §D.2, §E.2, §H.1 step 2).
 *
 * This module decides two separate questions that are easy to conflate, and
 * conflating them breaks three acceptance criteria:
 *
 *   1. **Which channels did the user ask for?** Answered by `resolveChannels`
 *      from the three-state selection and the account defaults.
 *   2. **Can each of those actually be delivered right now?** Answered by
 *      `evaluateEligibility`, per channel, *after* the event exists.
 *
 * Keeping them apart is what makes criterion 10 possible. The tempting
 * shortcut is to drop an unverified email during step 1 — but a channel
 * removed before the event is written leaves no evidence anywhere, and the
 * diagnostics screen is then unable to say why nothing arrived (FR-0A5).
 */

export const CHANNELS = ['push', 'email', 'in_app'] as const;
export type Channel = (typeof CHANNELS)[number];

/** §E.2 requires three separate defaults, not one shared list. */
export type ChannelCategory = 'review' | 'pre_review' | 'price_alert';

/**
 * The three-state selection. See ADR-0007 — these are NOT interchangeable.
 *
 *   null  -> inherit the account default for this category
 *   []    -> explicitly silent, regardless of defaults
 *   [...] -> explicit override
 */
export type ChannelSelection = readonly Channel[] | null;

export interface AccountDefaults {
  review: readonly Channel[];
  preReview: readonly Channel[];
  priceAlert: readonly Channel[];
}

export interface ResolvedChannels {
  /** Exactly what the user asked for. Never filtered by eligibility. */
  requested: readonly Channel[];
  /**
   * True when the effective set is empty. §H.1 step 3: no NotificationEvent
   * is created, and the occurrence stays visible and due in the app.
   */
  silent: boolean;
  /** Where the answer came from, for the §E.2 "effective configuration" view. */
  source: 'override' | 'account-default';
}

function defaultsFor(category: ChannelCategory, defaults: AccountDefaults): readonly Channel[] {
  switch (category) {
    case 'review':
      return defaults.review;
    case 'pre_review':
      return defaults.preReview;
    case 'price_alert':
      return defaults.priceAlert;
  }
}

/** Removes duplicates and anything unrecognised, preserving order. */
function normalise(channels: readonly string[]): Channel[] {
  const seen = new Set<string>();
  const out: Channel[] = [];
  for (const raw of channels) {
    const channel = raw as Channel;
    if (!CHANNELS.includes(channel) || seen.has(channel)) continue;
    seen.add(channel);
    out.push(channel);
  }
  return out;
}

export function resolveChannels(
  selection: ChannelSelection,
  category: ChannelCategory,
  defaults: AccountDefaults,
): ResolvedChannels {
  // `null` means inherit, and inheritance is resolved at dispatch time on
  // purpose: changing an account default then affects existing reminders,
  // which is what "default" means.
  if (selection === null) {
    const requested = normalise(defaultsFor(category, defaults));
    return { requested, silent: requested.length === 0, source: 'account-default' };
  }

  // An empty array is an explicit choice to stay silent, and outranks any
  // account default. Collapsing this with `null` makes FR-072 and criterion 7
  // mutually unsatisfiable.
  const requested = normalise(selection);
  return { requested, silent: requested.length === 0, source: 'override' };
}

// ---------------------------------------------------------------------------
// Eligibility — evaluated per delivery, never during resolution
// ---------------------------------------------------------------------------

export const SKIP_REASONS = [
  'email_unverified',
  'email_unsubscribed',
  'no_push_subscription',
  'push_permission_denied',
  'channel_disabled',
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface DeliveryFacts {
  /** §E.3: email is an active channel only once verified (criterion 8). */
  emailVerified: boolean;
  emailUnsubscribed: boolean;
  /** An active OneSignal subscription exists for this user. */
  hasPushSubscription: boolean;
  /** The user denied the browser permission prompt. */
  pushPermissionDenied: boolean;
  inAppEnabled: boolean;
}

export interface DeliveryPlan {
  channel: Channel;
  eligible: boolean;
  skippedReason?: SkipReason;
}

/**
 * Turns requested channels into per-channel delivery rows.
 *
 * Every requested channel gets a row. An ineligible one is marked skipped
 * with a specific reason rather than omitted, because criterion 10 requires
 * the diagnostics screen to *identify the issue* — and it can only do that if
 * a row exists to point at.
 */
export function evaluateEligibility(
  requested: readonly Channel[],
  facts: DeliveryFacts,
): DeliveryPlan[] {
  return requested.map((channel): DeliveryPlan => {
    switch (channel) {
      case 'email':
        if (facts.emailUnsubscribed) {
          return { channel, eligible: false, skippedReason: 'email_unsubscribed' };
        }
        if (!facts.emailVerified) {
          return { channel, eligible: false, skippedReason: 'email_unverified' };
        }
        return { channel, eligible: true };

      case 'push':
        // Order matters: a denied permission is a more useful diagnosis than
        // the missing subscription it causes.
        if (facts.pushPermissionDenied) {
          return { channel, eligible: false, skippedReason: 'push_permission_denied' };
        }
        if (!facts.hasPushSubscription) {
          return { channel, eligible: false, skippedReason: 'no_push_subscription' };
        }
        return { channel, eligible: true };

      case 'in_app':
        // The durable record (FR-087). Disabling it is possible but unusual,
        // and it is the one channel that cannot fail for external reasons.
        return facts.inAppEnabled
          ? { channel, eligible: true }
          : { channel, eligible: false, skippedReason: 'channel_disabled' };
    }
  });
}

/**
 * A human-readable account of what will happen, for §E.2's requirement that
 * settings "explain the effective delivery configuration".
 *
 * Computed server-side deliberately: a second implementation in the client
 * would drift, and the explanation the user reads would stop matching the
 * logic that actually runs (FR-088).
 */
export function explainDelivery(resolved: ResolvedChannels, plans: DeliveryPlan[]): string[] {
  if (resolved.silent) {
    return [
      resolved.source === 'override'
        ? 'Silent: this will appear in your calendar and send nothing.'
        : 'Silent: your account default for this is no channels.',
    ];
  }

  return plans.map((plan) => {
    switch (plan.skippedReason) {
      case 'email_unverified':
        return 'Email → not sent, because the address is not verified yet.';
      case 'email_unsubscribed':
        return 'Email → not sent, because you unsubscribed.';
      case 'no_push_subscription':
        return 'Push → not sent, because no device is registered.';
      case 'push_permission_denied':
        return 'Push → not sent, because notification permission was denied.';
      case 'channel_disabled':
        return `${plan.channel} → not sent, because the channel is switched off.`;
      default:
        return plan.channel === 'in_app'
          ? 'In-app → always recorded.'
          : `${plan.channel === 'push' ? 'Push' : 'Email'} → will be sent.`;
    }
  });
}
