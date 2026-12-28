import { describe, expect, it } from 'vitest';
import {
  evaluateEligibility,
  explainDelivery,
  resolveChannels,
  type AccountDefaults,
  type DeliveryFacts,
} from '../../worker/src/domain/channels/resolver';

/**
 * The three-state channel selection (ADR-0007) and per-delivery eligibility
 * (FR-0A5). Between them these carry acceptance criteria 5, 7, 8, 10 and 11.
 */

const defaults: AccountDefaults = {
  review: ['in_app'],
  preReview: ['in_app'],
  priceAlert: ['push', 'in_app'],
};

const allGood: DeliveryFacts = {
  emailVerified: true,
  emailUnsubscribed: false,
  hasPushSubscription: true,
  pushPermissionDenied: false,
  inAppEnabled: true,
};

describe('three-state selection (criteria 5, 7, 11)', () => {
  it('inherits the account default when unset', () => {
    const resolved = resolveChannels(null, 'review', defaults);

    expect(resolved.requested).toEqual(['in_app']);
    expect(resolved.silent).toBe(false);
    // Resolved at dispatch time, so changing the default changes this
    // reminder -- which is what "default" means.
    expect(resolved.source).toBe('account-default');
  });

  it('is explicitly silent when empty, whatever the default says', () => {
    const resolved = resolveChannels([], 'review', defaults);

    // Criterion 5: a review date with no channels appears in the calendar and
    // creates no external delivery. Criterion 11: it still reads as overdue.
    expect(resolved.requested).toEqual([]);
    expect(resolved.silent).toBe(true);
    expect(resolved.source).toBe('override');
  });

  it('never confuses "unset" with "empty"', () => {
    // If these two ever collapse, FR-072 and criterion 7 become mutually
    // unsatisfiable: either a silent reminder notifies, or a default can
    // never reach an existing reminder.
    const inherited = resolveChannels(null, 'review', defaults);
    const silenced = resolveChannels([], 'review', defaults);

    expect(inherited.silent).toBe(false);
    expect(silenced.silent).toBe(true);
  });

  it('overrides the account default when set (criterion 7)', () => {
    const resolved = resolveChannels(['push', 'email'], 'review', defaults);

    expect(resolved.requested).toEqual(['push', 'email']);
    expect(resolved.source).toBe('override');
  });

  it('keeps the three categories separate (§E.2)', () => {
    expect(resolveChannels(null, 'review', defaults).requested).toEqual(['in_app']);
    expect(resolveChannels(null, 'price_alert', defaults).requested).toEqual(['push', 'in_app']);
    expect(resolveChannels(null, 'pre_review', defaults).requested).toEqual(['in_app']);
  });

  it('is silent when the account default itself is empty', () => {
    const resolved = resolveChannels(null, 'review', { ...defaults, review: [] });
    expect(resolved.silent).toBe(true);
    expect(resolved.source).toBe('account-default');
  });

  it('drops duplicates and unknown channels rather than storing them', () => {
    const resolved = resolveChannels(
      ['push', 'push', 'sms' as never, 'in_app'],
      'review',
      defaults,
    );
    expect(resolved.requested).toEqual(['push', 'in_app']);
  });
});

describe('eligibility is per delivery, not part of resolution (FR-0A5)', () => {
  it('keeps an ineligible channel as a row with a reason', () => {
    const plans = evaluateEligibility(['push', 'email', 'in_app'], {
      ...allGood,
      emailVerified: false,
    });

    // Criterion 10 needs this row to exist. A channel filtered out during
    // resolution leaves the diagnostics screen nothing to explain.
    expect(plans).toHaveLength(3);
    expect(plans.find((p) => p.channel === 'email')).toEqual({
      channel: 'email',
      eligible: false,
      skippedReason: 'email_unverified',
    });
    expect(plans.find((p) => p.channel === 'push')?.eligible).toBe(true);
  });

  it('blocks email until it is verified (criterion 8)', () => {
    expect(
      evaluateEligibility(['email'], { ...allGood, emailVerified: false })[0]?.skippedReason,
    ).toBe('email_unverified');

    expect(evaluateEligibility(['email'], allGood)[0]?.eligible).toBe(true);
  });

  it('reports an unsubscribe ahead of verification', () => {
    // Someone who unsubscribed has a verified address; saying "not verified"
    // would be actively misleading.
    const plan = evaluateEligibility(['email'], { ...allGood, emailUnsubscribed: true })[0];
    expect(plan?.skippedReason).toBe('email_unsubscribed');
  });

  it('reports a denied permission ahead of the missing subscription it causes', () => {
    const plan = evaluateEligibility(['push'], {
      ...allGood,
      pushPermissionDenied: true,
      hasPushSubscription: false,
    })[0];

    // The denial is the actionable diagnosis; the absent subscription is a
    // consequence of it.
    expect(plan?.skippedReason).toBe('push_permission_denied');
  });

  it('distinguishes "no device registered" from "permission denied"', () => {
    const plan = evaluateEligibility(['push'], { ...allGood, hasPushSubscription: false })[0];
    expect(plan?.skippedReason).toBe('no_push_subscription');
  });

  it('never lets one channel affect another (criterion 9)', () => {
    const plans = evaluateEligibility(['push', 'email', 'in_app'], {
      ...allGood,
      hasPushSubscription: false,
    });

    expect(plans.find((p) => p.channel === 'push')?.eligible).toBe(false);
    expect(plans.find((p) => p.channel === 'email')?.eligible).toBe(true);
    expect(plans.find((p) => p.channel === 'in_app')?.eligible).toBe(true);
  });

  it('records the in-app channel as eligible even when everything else fails', () => {
    // FR-087: the inbox records the event even when every external channel
    // fails. It is the durable fallback, and cannot fail for external reasons.
    const plans = evaluateEligibility(['push', 'email', 'in_app'], {
      emailVerified: false,
      emailUnsubscribed: true,
      hasPushSubscription: false,
      pushPermissionDenied: true,
      inAppEnabled: true,
    });

    expect(plans.filter((p) => p.eligible).map((p) => p.channel)).toEqual(['in_app']);
  });
});

describe('explaining the effective configuration (§E.2, FR-088)', () => {
  it('says plainly when a plan is silent by choice', () => {
    const resolved = resolveChannels([], 'review', defaults);
    expect(explainDelivery(resolved, [])).toEqual([
      'Silent: this will appear in your calendar and send nothing.',
    ]);
  });

  it('distinguishes silence by choice from silence by default', () => {
    const inherited = resolveChannels(null, 'review', { ...defaults, review: [] });
    expect(explainDelivery(inherited, [])[0]).toContain('account default');
  });

  it('names the reason each channel will not be delivered', () => {
    const resolved = resolveChannels(['push', 'email', 'in_app'], 'review', defaults);
    const plans = evaluateEligibility(resolved.requested, {
      ...allGood,
      emailVerified: false,
      hasPushSubscription: false,
    });

    expect(explainDelivery(resolved, plans)).toEqual([
      'Push → not sent, because no device is registered.',
      'Email → not sent, because the address is not verified yet.',
      'In-app → always recorded.',
    ]);
  });
});
