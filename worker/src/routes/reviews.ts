import { Hono } from 'hono';
import { z } from 'zod';
import { REVIEW_REMINDER_CHANNELS } from '@stockalarm/shared';
import { D1PortfolioRepository } from '../adapters/db/portfolio-repository';
import { callDispatcher, DispatcherClientError } from '../adapters/durable-objects/dispatcher-client';
import { resolveLocalSchedule, validateReminderChannels, validateThesis } from '../app/reviews/schedule';
import { selectDailyMarketDataProvider } from '../adapters/marketdata/daily';
import { firstEligibleSession, US_EQUITY_CALENDAR_FROM, US_EQUITY_CALENDAR_THROUGH } from '../domain/price-events/us-equity-calendar';
import { parsePositivePrice } from '../domain/price-events/threshold';
import { priceVenueForMic, type PriceVenue } from '../domain/instruments/exchanges';
import type { AppContext } from './context';
import { problem, requireSession } from './context';

export const reviews = new Hono<AppContext>();

const channelsSchema = z.array(z.enum(REVIEW_REMINDER_CHANNELS)).nullable().optional();
const planSchema = z.object({
  localDateTime: z.string().min(1).max(32),
  timezone: z.string().min(1).max(128),
  versionId: z.string().min(1).max(128),
  channels: channelsSchema,
}).strict();
const priceRuleSchema = z.object({
  direction: z.enum(['upper', 'lower']),
  threshold: z.string().min(1).max(37),
  currency: z.literal('USD'),
  versionId: z.string().min(1).max(128),
  channels: z.array(z.enum(['push', 'in_app', 'email'])).nullable().optional(),
}).strict();

interface SavedPriceListing {
  id: string;
  symbol: string;
  display_name: string;
  asset_type: string;
  exchange: string | null;
  currency: string;
  instrument_id: string | null;
  listing_symbol: string | null;
  listing_exchange: string | null;
  mic: string | null;
  listing_currency: string | null;
  monitorable: number | boolean | null;
  isin: string | null;
  figi: string | null;
  provider_display_name: string | null;
}

interface SavedPriceListingResolution {
  listing: SavedPriceListing | null;
  venue: PriceVenue | null;
  reason: string | null;
}

interface AccountEmailState {
  email: string;
  email_verified: number | boolean;
  default_review_channels: string | null;
}

function knownProblem(c: Parameters<typeof problem>[0], error: unknown) {
  if (error instanceof DispatcherClientError) {
    const status = error.status === 404 || error.status === 409 || error.status === 422 ? error.status : 500;
    return problem(c, status, status === 404 ? 'Not Found' : status === 409 ? 'Conflict' : 'Scheduler Error', error.message);
  }
  return null;
}

async function accountEmailState(env: AppContext['Bindings'], userId: string): Promise<AccountEmailState | null> {
  return env.DB.prepare(
    'SELECT u.email, u.email_verified, s.default_review_channels FROM users u ' +
      'LEFT JOIN user_settings s ON s.user_id = u.id WHERE u.id = ? LIMIT 1',
  ).bind(userId).first<AccountEmailState>();
}

async function savedPriceListing(
  env: AppContext['Bindings'], userId: string, itemId: string,
): Promise<SavedPriceListingResolution> {
  const listing = await env.DB.prepare(
    'SELECT i.id, i.symbol, i.display_name, i.asset_type, i.exchange, i.currency, i.instrument_id, ' +
      'n.symbol AS listing_symbol, n.exchange AS listing_exchange, n.mic, n.currency AS listing_currency, ' +
      'n.is_monitorable AS monitorable, n.isin, n.figi, n.display_name AS provider_display_name FROM investment_items i ' +
      'LEFT JOIN instruments n ON n.id = i.instrument_id ' +
      'WHERE i.id = ? AND i.user_id = ? AND i.deleted_at IS NULL LIMIT 1',
  ).bind(itemId, userId).first<SavedPriceListing>();
  if (!listing) return { listing: null, venue: null, reason: 'No such active item.' };
  const venue = priceVenueForMic(listing.mic);
  const asset = listing.asset_type.toLowerCase();
  const savedExchanges = [listing.exchange, listing.listing_exchange]
    .map((value) => value?.trim().toUpperCase() || null);
  const itemCurrency = listing.currency.toUpperCase();
  const listingCurrency = listing.listing_currency?.toUpperCase() ?? null;

  if (!listing.instrument_id || !listing.listing_symbol ||
      listing.monitorable !== 1 && listing.monitorable !== true ||
      !(/stock|equity|etf/.test(asset))) {
    return { listing, venue, reason: 'Price conditions need a saved, monitorable stock listing.' };
  }
  if (!venue) {
    return { listing, venue: null, reason: 'Price conditions require a supported XNAS/NASDAQ or XNYS/NYSE listing MIC.' };
  }
  if (savedExchanges.some((exchange) => exchange !== null && exchange !== venue.exchange)) {
    return { listing, venue, reason: 'Saved exchange metadata must match the listing MIC.' };
  }
  if (listing.listing_symbol.toUpperCase() !== listing.symbol.toUpperCase()) {
    return { listing, venue, reason: 'The saved item symbol must match its linked instrument symbol.' };
  }
  if (itemCurrency !== 'USD' || listingCurrency !== 'USD' || itemCurrency !== listingCurrency) {
    return { listing, venue, reason: 'Price conditions require matching USD item and instrument currencies.' };
  }
  if (env.DAILY_PRICE_DATA_PROVIDER === 'alpha-vantage' &&
      (!['stock', 'equity'].includes(asset) || (!listing.isin && !listing.figi) || !listing.provider_display_name?.trim())) {
    return {
      listing,
      venue,
      reason: 'Alpha Vantage live monitoring currently supports only saved common stocks with an ISIN or FIGI and a catalog issuer name for CIK mapping; this security is unsupported until those fields are present.',
    };
  }
  return { listing, venue, reason: null };
}

function priceAccessProblem(c: Parameters<typeof problem>[0], userId: string): Response | null {
  const selection = selectDailyMarketDataProvider(c.env);
  if (selection.simulationOnly) return null;
  const ownerId = c.env.PRICE_EVENTS_OWNER_USER_ID?.trim();
  if (ownerId && ownerId !== userId) {
    return problem(c, 403, 'Forbidden', 'Live daily price features are restricted to the configured owner account.');
  }
  if (!selection.provider || !ownerId) {
    return problem(c, 503, 'Price Monitoring Unavailable',
      'Daily price alerts are not active yet.', 'price_feature_unavailable');
  }
  return null;
}

async function checkPriceChannels(
  c: Parameters<typeof problem>[0], userId: string, selected: string[] | null,
): Promise<{ channels: string[] | null; error: ReturnType<typeof problem> | null }> {
  let effective: string[];
  if (selected === null) {
    const row = await c.env.DB.prepare(
      'SELECT default_price_alert_channels FROM user_settings WHERE user_id = ? LIMIT 1',
    ).bind(userId).first<{ default_price_alert_channels: string | null }>();
    try {
      const defaults = row?.default_price_alert_channels ? JSON.parse(row.default_price_alert_channels) as unknown : ['in_app'];
      effective = Array.isArray(defaults) ? defaults.filter((channel): channel is string => channel === 'push' || channel === 'in_app' || channel === 'email') : ['in_app'];
    } catch {
      effective = ['in_app'];
    }
  } else {
    effective = selected;
  }
  if (effective.includes('email')) {
    const account = await accountEmailState(c.env, userId);
    if (!account?.email_verified) return { channels: null, error: problem(c, 422, 'Unprocessable Entity', 'Verify the account email before enabling price-event email.') };
    try {
      const preference = await callDispatcher<{ enabled: boolean }>(c.env, 'get-email-preference', { ownerId: userId });
      if (!preference.enabled) return { channels: null, error: problem(c, 422, 'Unprocessable Entity', 'Enable reminder email in email preferences first.') };
    } catch (error) {
      return { channels: null, error: knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not read email preferences.') };
    }
  }
  return { channels: selected, error: null };
}

async function priceRuleSnapshot(
  c: Parameters<typeof problem>[0], userId: string, itemId: string, versionId: string,
): Promise<{ version: Awaited<ReturnType<D1PortfolioRepository['getThesisVersion']>>; error: Response | null }> {
  const version = await new D1PortfolioRepository(c.env.DB).getThesisVersion(userId, itemId, versionId);
  if (!version) return { version: null, error: problem(c, 422, 'Unprocessable Entity', 'Choose a saved strategy version for this item.') };
  try {
    validateThesis(version.body);
  } catch (error) {
    return { version: null, error: problem(c, 422, 'Unprocessable Entity', error instanceof Error ? error.message : 'The strategy cannot be pinned.') };
  }
  return { version, error: null };
}

async function checkChannels(
  c: Parameters<typeof problem>[0],
  userId: string,
  selected: string[] | null,
): Promise<{ channels: string[] | null; error: ReturnType<typeof problem> | null }> {
  let effective: string[];
  if (selected === null) {
    const account = await accountEmailState(c.env, userId);
    if (!account) return { channels: null, error: problem(c, 404, 'Not Found', 'No such account.') };
    try {
      const defaults = account.default_review_channels ? JSON.parse(account.default_review_channels) as unknown : ['in_app'];
      effective = Array.isArray(defaults) ? defaults.filter((item): item is string => typeof item === 'string') : ['in_app'];
    } catch {
      effective = ['in_app'];
    }
  } else {
    effective = selected;
  }

  if (effective.some((channel) => !(REVIEW_REMINDER_CHANNELS as readonly string[]).includes(channel))) {
    return {
      channels: null,
      error: problem(c, 422, 'Unprocessable Entity', 'Choose push, in-app, and/or email for this reminder, or choose silent.'),
    };
  }
  if (effective.includes('email')) {
    const account = await accountEmailState(c.env, userId);
    if (!account?.email_verified) {
      return {
        channels: null,
        error: problem(c, 422, 'Unprocessable Entity', 'Verify the account email before enabling reminder email.'),
      };
    }
    try {
      const preference = await callDispatcher<{ enabled: boolean }>(c.env, 'get-email-preference', { ownerId: userId });
      if (!preference.enabled) {
        return {
          channels: null,
          error: problem(c, 422, 'Unprocessable Entity', 'Enable reminder email in email preferences first.'),
        };
      }
    } catch (error) {
      return {
        channels: null,
        error: knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not read email preferences.'),
      };
    }
  }
  return { channels: selected, error: null };
}

function parseLocalSchedule(
  c: Parameters<typeof problem>[0],
  localDateTime: string,
  timezone: string,
): { scheduledAt: number; resolvedLocalDateTime: string } | Response {
  try {
    return resolveLocalSchedule(localDateTime, timezone);
  } catch (error) {
    return problem(
      c,
      422,
      'Unprocessable Entity',
      error instanceof Error ? error.message : 'The date, time, or IANA time zone is invalid.',
    );
  }
}

function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}

function requestId(c: Parameters<typeof problem>[0]): string | null {
  const value = c.req.header('Idempotency-Key');
  return value && value.length >= 8 && value.length <= 128 ? value : null;
}

reviews.get('/investment-items/:id/review-plans', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view review plans.');
  const item = await new D1PortfolioRepository(c.env.DB).getItem(session.user.id, c.req.param('id'));
  if (!item) return problem(c, 404, 'Not Found', 'No such active item.');
  try {
    const result = await callDispatcher(c.env, 'list-item', { ownerId: session.user.id, itemId: item.id });
    return c.json(result);
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load review plans.');
  }
});

reviews.post('/investment-items/:id/review-plans', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to schedule a review.');
  const key = requestId(c);
  if (!key) return problem(c, 400, 'Bad Request', 'An Idempotency-Key header is required.');
  const raw = await c.req.json().catch(() => null);
  const parsed = planSchema.safeParse(raw);
  if (!parsed.success) return problem(c, 422, 'Unprocessable Entity', 'Provide a date, time, time zone, and strategy version.');

  const repo = new D1PortfolioRepository(c.env.DB);
  const item = await repo.getItem(session.user.id, c.req.param('id'));
  if (!item) return problem(c, 404, 'Not Found', 'No such active item.');
  const version = await repo.getThesisVersion(session.user.id, item.id, parsed.data.versionId);
  if (!version) return problem(c, 422, 'Unprocessable Entity', 'Choose a saved strategy version for this item.');
  try {
    validateThesis(version.body);
  } catch (error) {
    return problem(c, 422, 'Unprocessable Entity', error instanceof Error ? error.message : 'The strategy cannot be scheduled.');
  }
  if (version.id !== item.thesis?.currentVersionId) {
    return problem(c, 409, 'Conflict', 'A new reminder must use the current strategy version. Reload the item and try again.');
  }

  const channels = validateReminderChannels(parsed.data.channels ?? null);
  const checked = await checkChannels(c, session.user.id, channels);
  if (checked.error) return checked.error;
  const schedule = parseLocalSchedule(c, parsed.data.localDateTime, parsed.data.timezone);
  if (isResponse(schedule)) return schedule;

  try {
    const result = await callDispatcher<Record<string, unknown>>(c.env, 'create-reminder', {
      ownerId: session.user.id,
      itemId: item.id,
      symbol: item.symbol,
      displayName: item.displayName,
      versionId: version.id,
      versionNo: version.versionNo,
      strategySnapshot: version.body,
      scheduledAt: schedule.scheduledAt,
      localDateTime: parsed.data.localDateTime,
      resolvedLocalDateTime: schedule.resolvedLocalDateTime,
      timezone: parsed.data.timezone,
      channels: checked.channels,
      requestId: key,
      now: c.get('clock').now(),
    });
    return c.json(result, 201);
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not create the reminder.');
  }
});

reviews.patch('/review-plans/:id', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to edit this reminder.');
  const raw = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!raw || !Number.isInteger(raw.revision)) return problem(c, 422, 'Unprocessable Entity', 'A reminder revision is required.');

  try {
    const current = await callDispatcher<Record<string, unknown>>(c.env, 'get-reminder', {
      ownerId: session.user.id,
      reminderId: c.req.param('id'),
    });
    const item = await new D1PortfolioRepository(c.env.DB).getItem(session.user.id, String(current.itemId));
    if (!item) return problem(c, 404, 'Not Found', 'No such active item.');

    const localDateTime = typeof raw.localDateTime === 'string' ? raw.localDateTime : String(current.localDateTime);
    const timezone = typeof raw.timezone === 'string' ? raw.timezone : String(current.timezone);
    const schedule = parseLocalSchedule(c, localDateTime, timezone);
    if (isResponse(schedule)) return schedule;
    const update: Record<string, unknown> = {
      ownerId: session.user.id,
      reminderId: c.req.param('id'),
      revision: raw.revision,
      scheduledAt: schedule.scheduledAt,
      localDateTime,
      resolvedLocalDateTime: schedule.resolvedLocalDateTime,
      timezone,
      now: c.get('clock').now(),
    };

    if (Object.hasOwn(raw, 'channels')) {
      const channels = validateReminderChannels(raw.channels);
      const checked = await checkChannels(c, session.user.id, channels);
      if (checked.error) return checked.error;
      update.channels = checked.channels;
    }
    if (typeof raw.versionId === 'string') {
      const version = await new D1PortfolioRepository(c.env.DB).getThesisVersion(
        session.user.id,
        item.id,
        raw.versionId,
      );
      if (!version) return problem(c, 422, 'Unprocessable Entity', 'Choose a saved strategy version for this item.');
      validateThesis(version.body);
      update.versionId = version.id;
      update.versionNo = version.versionNo;
      update.strategySnapshot = version.body;
    }

    return c.json(await callDispatcher(c.env, 'update-reminder', update));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 422, 'Unprocessable Entity', error instanceof Error ? error.message : 'Could not update the reminder.');
  }
});

reviews.delete('/review-plans/:id', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to cancel this reminder.');
  try {
    return c.json(await callDispatcher(c.env, 'cancel-reminder', {
      ownerId: session.user.id,
      reminderId: c.req.param('id'),
      now: c.get('clock').now(),
    }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not cancel the reminder.');
  }
});

reviews.get('/review-events/:id', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view this review.');
  try {
    return c.json(await callDispatcher(c.env, 'get-event', {
      ownerId: session.user.id,
      occurrenceId: c.req.param('id'),
    }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load this review.');
  }
});

reviews.post('/review-events/:id/review', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to complete this review.');
  const body = await c.req.json().catch(() => null) as {
    note?: unknown;
    nextReminder?: { localDateTime?: unknown; timezone?: unknown; versionId?: unknown; channels?: unknown } | null;
  } | null;
  if (!body || (body.note !== undefined && body.note !== null &&
      (typeof body.note !== 'string' || body.note.length > 5000))) {
    return problem(c, 422, 'Unprocessable Entity', 'Review notes must be text of 5,000 characters or fewer.');
  }

  try {
    const occurrence = await callDispatcher<Record<string, unknown>>(c.env, 'get-event', {
      ownerId: session.user.id,
      occurrenceId: c.req.param('id'),
    });
    if (occurrence.reviewedAt !== null && occurrence.reviewedAt !== undefined) {
      return c.json(await callDispatcher(c.env, 'review-event', {
        ownerId: session.user.id,
        occurrenceId: c.req.param('id'),
        note: body.note ?? null,
        now: c.get('clock').now(),
      }));
    }

    let next: Record<string, unknown> | null = null;
    if (body.nextReminder) {
      const fields = body.nextReminder;
      if (typeof fields.localDateTime !== 'string' || typeof fields.timezone !== 'string' || typeof fields.versionId !== 'string') {
        return problem(c, 422, 'Unprocessable Entity', 'A next review needs a date, time, time zone, and saved strategy version.');
      }
      const item = await new D1PortfolioRepository(c.env.DB).getItem(session.user.id, String(occurrence.itemId));
      if (!item) return problem(c, 404, 'Not Found', 'No such active item.');
      const version = await new D1PortfolioRepository(c.env.DB).getThesisVersion(
        session.user.id,
        item.id,
        fields.versionId,
      );
      if (!version) return problem(c, 422, 'Unprocessable Entity', 'Choose a saved strategy version for this item.');
      validateThesis(version.body);
      const channels = validateReminderChannels(fields.channels ?? null);
      const checked = await checkChannels(c, session.user.id, channels);
      if (checked.error) return checked.error;
      const schedule = parseLocalSchedule(c, fields.localDateTime, fields.timezone);
      if (isResponse(schedule)) return schedule;
      next = {
        ownerId: session.user.id,
        itemId: item.id,
        symbol: item.symbol,
        displayName: item.displayName,
        versionId: version.id,
        versionNo: version.versionNo,
        strategySnapshot: version.body,
        scheduledAt: schedule.scheduledAt,
        localDateTime: fields.localDateTime,
        resolvedLocalDateTime: schedule.resolvedLocalDateTime,
        timezone: fields.timezone,
        channels: checked.channels,
        requestId: 'review-' + c.req.param('id'),
        now: c.get('clock').now(),
      };
    }

    return c.json(await callDispatcher(c.env, 'review-event', {
      ownerId: session.user.id,
      occurrenceId: c.req.param('id'),
      note: body.note ?? null,
      nextReminder: next,
      now: c.get('clock').now(),
    }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 422, 'Unprocessable Entity', error instanceof Error ? error.message : 'Could not complete this review.');
  }
});

reviews.post('/review-events/:id/email-retry', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to retry this email.');
  const body = await c.req.json().catch(() => null) as { confirmDuplicateRisk?: unknown } | null;
  if (body?.confirmDuplicateRisk !== true) {
    return problem(c, 422, 'Unprocessable Entity', 'Explicit confirmation is required because the first email may have been accepted.');
  }
  const account = await accountEmailState(c.env, session.user.id);
  if (!account?.email_verified) return problem(c, 422, 'Unprocessable Entity', 'Verify the account email before retrying.');
  try {
    const preference = await callDispatcher<{ enabled: boolean }>(c.env, 'get-email-preference', { ownerId: session.user.id });
    if (!preference.enabled) return problem(c, 422, 'Unprocessable Entity', 'Enable reminder email before retrying.');
    return c.json(await callDispatcher(c.env, 'retry-email', {
      ownerId: session.user.id,
      occurrenceId: c.req.param('id'),
      now: c.get('clock').now(),
    }), 202);
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not retry this email.');
  }
});

reviews.get('/email-preferences', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view email preferences.');
  const account = await accountEmailState(c.env, session.user.id);
  if (!account) return problem(c, 404, 'Not Found', 'No such account.');
  try {
    const preference = await callDispatcher<{ enabled: boolean }>(c.env, 'get-email-preference', { ownerId: session.user.id });
    return c.json({ ...preference, email: session.user.email, emailVerified: Boolean(account.email_verified) });
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load email preferences.');
  }
});

reviews.put('/email-preferences', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to change email preferences.');
  const body = await c.req.json().catch(() => null) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== 'boolean') return problem(c, 422, 'Unprocessable Entity', 'Choose whether reminder email is enabled.');
  if (body.enabled) {
    const account = await accountEmailState(c.env, session.user.id);
    if (!account?.email_verified) return problem(c, 422, 'Unprocessable Entity', 'Verify the account email before enabling reminder email.');
  }
  try {
    return c.json(await callDispatcher(c.env, 'set-email-preference', {
      ownerId: session.user.id,
      enabled: body.enabled,
      now: c.get('clock').now(),
    }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not update email preferences.');
  }
});

function priceRuleBody(
  userId: string,
  item: SavedPriceListing,
  venue: PriceVenue,
  version: NonNullable<Awaited<ReturnType<D1PortfolioRepository['getThesisVersion']>>>,
  channels: string[] | null,
  parsed: z.infer<typeof priceRuleSchema>,
  now: number,
): Record<string, unknown> {
  return {
    ownerId: userId,
    itemId: item.id,
    symbol: item.listing_symbol,
    displayName: item.display_name,
    exchange: venue.exchange,
    mic: venue.mic,
    currency: item.listing_currency!.toUpperCase(),
    savedSecurityIdentity: item.isin
      ? { type: 'ISIN', value: item.isin, issuerName: item.provider_display_name ?? '' }
      : item.figi
        ? { type: 'FIGI', value: item.figi, issuerName: item.provider_display_name ?? '' }
        : null,
    direction: parsed.direction,
    threshold: parsed.threshold,
    versionId: version.id,
    versionNo: version.versionNo,
    strategySnapshot: version.body,
    channels,
    now,
  };
}

reviews.get('/investment-items/:id/price-rules', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view price conditions.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  const resolved = await savedPriceListing(c.env, session.user.id, c.req.param('id'));
  if (!resolved.listing) return problem(c, 404, 'Not Found', resolved.reason ?? 'No such active item.');
  const now = c.get('clock').now();
  const currentProvider = selectDailyMarketDataProvider(c.env);
  let providerStatus = {
    provider: currentProvider.provider?.name ?? c.env.DAILY_PRICE_DATA_PROVIDER ?? 'disabled',
    fallbackProvider: currentProvider.fallbackProvider?.name ?? null,
    fallbackBlockedReason: currentProvider.fallbackBlockedReason ?? null,
    simulation: currentProvider.simulationOnly,
    blockedReason: currentProvider.blockedReason ?? null,
  };
  let firstSession: ReturnType<typeof firstEligibleSession> | null = null;
  let calendarBlockedReason: string | null = null;
  try {
    firstSession = firstEligibleSession(now);
  } catch (error) {
    calendarBlockedReason = error instanceof Error ? error.message : 'The supported US trading calendar cannot resolve this date.';
  }
  let current: Record<string, unknown>;
  try {
    current = await callDispatcher(c.env, 'list-price-rules', { ownerId: session.user.id, itemId: resolved.listing.id });
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load price conditions.');
  }
  if (c.env.DISPATCHER_TEST_MODE === 'true') {
    try {
      providerStatus = await callDispatcher(c.env, 'get-daily-provider-status', {}) as typeof providerStatus;
    } catch (error) {
      return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load price provider status.');
    }
  }
  return c.json({
    ...current,
    supported: resolved.reason === null,
    unsupportedReason: resolved.reason,
    listing: {
      symbol: resolved.listing.listing_symbol,
      displayName: resolved.listing.display_name,
      exchange: resolved.venue?.exchange ?? null,
      mic: resolved.venue?.mic ?? null,
      currency: resolved.listing.listing_currency,
      providerIdentity: resolved.listing.isin ? 'saved ISIN → Alpha Vantage CIK mapping' : resolved.listing.figi ? 'saved FIGI → Alpha Vantage CIK mapping' : 'unavailable',
    },
    ...providerStatus,
    blockedReason: providerStatus.blockedReason ?? calendarBlockedReason,
    calendar: {
      timeZone: 'America/New_York',
      regularSession: '09:30–16:00 America/New_York; early closes vary.',
      firstEligibleSession: firstSession?.sessionDate ?? null,
      source: 'NYSE 2026–2028 with Nasdaq 2026 cross-check',
      supportedFrom: US_EQUITY_CALENDAR_FROM,
      supportedThrough: US_EQUITY_CALENDAR_THROUGH,
    },
  });
});

reviews.post('/investment-items/:id/price-rules', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to create a price condition.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  const key = requestId(c);
  if (!key) return problem(c, 400, 'Bad Request', 'An Idempotency-Key header is required.');
  const parsed = priceRuleSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return problem(c, 422, 'Unprocessable Entity', 'Provide a direction, positive threshold, USD currency, strategy version, and valid notification selection.');
  try { parsePositivePrice(parsed.data.threshold); }
  catch (error) { return problem(c, 422, 'Unprocessable Entity', error instanceof Error ? error.message : 'Enter a positive price threshold.'); }
  const resolved = await savedPriceListing(c.env, session.user.id, c.req.param('id'));
  if (!resolved.listing) return problem(c, 404, 'Not Found', resolved.reason ?? 'No such active item.');
  if (resolved.reason) return problem(c, 422, 'Unprocessable Entity', resolved.reason);
  if (!resolved.venue) return problem(c, 422, 'Unprocessable Entity', 'The saved listing has no supported MIC.');
  if (parsed.data.currency !== resolved.listing.listing_currency?.toUpperCase()) return problem(c, 422, 'Unprocessable Entity', 'The threshold currency must match the saved listing currency.');
  const snapshot = await priceRuleSnapshot(c, session.user.id, resolved.listing.id, parsed.data.versionId);
  if (snapshot.error) return snapshot.error;
  const checked = await checkPriceChannels(c, session.user.id, parsed.data.channels ?? null);
  if (checked.error) return checked.error;
  try {
    const result = await callDispatcher(c.env, 'create-price-rule', {
      ...priceRuleBody(session.user.id, resolved.listing, resolved.venue, snapshot.version!, checked.channels, parsed.data, c.get('clock').now()),
      requestId: key,
    });
    return c.json(result, 201);
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not create the price condition.');
  }
});

reviews.get('/price-rules/:id', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view this price condition.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  try {
    return c.json(await callDispatcher(c.env, 'get-price-rule', { ownerId: session.user.id, ruleId: c.req.param('id') }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load this price condition.');
  }
});

async function mutatePriceRule(c: Parameters<typeof problem>[0], rearm: boolean): Promise<Response> {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to update this price condition.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  const ruleId = c.req.param('id');
  let current: Record<string, unknown>;
  try {
    current = await callDispatcher(c.env, 'get-price-rule', { ownerId: session.user.id, ruleId });
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load this price condition.');
  }
  const itemId = typeof current.itemId === 'string' ? current.itemId : '';
  const resolved = await savedPriceListing(c.env, session.user.id, itemId);
  if (!resolved.listing) return problem(c, 404, 'Not Found', resolved.reason ?? 'No such active item.');
  if (resolved.reason) return problem(c, 422, 'Unprocessable Entity', resolved.reason);
  if (!resolved.venue) return problem(c, 422, 'Unprocessable Entity', 'The saved listing has no supported MIC.');
  const parsed = priceRuleSchema.extend({ revision: z.number().int().positive() }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return problem(c, 422, 'Unprocessable Entity', 'Provide the current revision, direction, positive threshold, USD currency, strategy version, and valid notification selection.');
  try { parsePositivePrice(parsed.data.threshold); }
  catch (error) { return problem(c, 422, 'Unprocessable Entity', error instanceof Error ? error.message : 'Enter a positive price threshold.'); }
  if (parsed.data.currency !== resolved.listing.listing_currency?.toUpperCase()) return problem(c, 422, 'Unprocessable Entity', 'The threshold currency must match the saved listing currency.');
  const snapshot = await priceRuleSnapshot(c, session.user.id, itemId, parsed.data.versionId);
  if (snapshot.error) return snapshot.error;
  const checked = await checkPriceChannels(c, session.user.id, parsed.data.channels ?? null);
  if (checked.error) return checked.error;
  try {
    return c.json(await callDispatcher(c.env, rearm ? 'rearm-price-rule' : 'update-price-rule', {
      ...priceRuleBody(session.user.id, resolved.listing, resolved.venue, snapshot.version!, checked.channels, parsed.data, c.get('clock').now()),
      ruleId,
      revision: parsed.data.revision,
    }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not update the price condition.');
  }
}

reviews.patch('/price-rules/:id', (c) => mutatePriceRule(c, false));
reviews.post('/price-rules/:id/rearm', (c) => mutatePriceRule(c, true));

reviews.post('/price-rules/:id/disable', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to disable this price condition.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  const body = z.object({ revision: z.number().int().positive() }).strict().safeParse(await c.req.json().catch(() => null));
  if (!body.success) return problem(c, 422, 'Unprocessable Entity', 'A current rule revision is required.');
  try {
    const result = await callDispatcher(c.env, 'disable-price-rule', {
      ownerId: session.user.id, ruleId: c.req.param('id'), revision: body.data.revision, now: c.get('clock').now(),
    });
    return c.json(result);
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not disable the price condition.');
  }
});

reviews.post('/price-rules/:id/recover', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to recover this price condition.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  const key = requestId(c);
  if (!key) return problem(c, 400, 'Bad Request', 'An Idempotency-Key header is required.');
  const parsed = z.object({ revision: z.number().int().positive(), acknowledgeUnknownReadiness: z.literal(true) })
    .strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return problem(c, 422, 'Unprocessable Entity', 'Provide the current revision and acknowledge one retry while provider readiness is unknown.');
  }

  const ruleId = c.req.param('id');
  let current: Record<string, unknown>;
  try {
    current = await callDispatcher(c.env, 'get-price-rule', { ownerId: session.user.id, ruleId });
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load this price condition.');
  }
  if (current.revision !== parsed.data.revision || typeof current.itemId !== 'string') {
    return problem(c, 409, 'Conflict', 'The price condition changed. Reload before recovering it.');
  }
  const resolved = await savedPriceListing(c.env, session.user.id, current.itemId);
  if (!resolved.listing) return problem(c, 404, 'Not Found', resolved.reason ?? 'No such active item.');
  if (resolved.reason || !resolved.venue) {
    return problem(c, 422, 'Unprocessable Entity', resolved.reason ?? 'The saved listing is not eligible for price monitoring.');
  }
  try {
    return c.json(await callDispatcher(c.env, 'recover-blocked-price-rule', {
      ownerId: session.user.id,
      ruleId,
      revision: parsed.data.revision,
      requestId: key,
      acknowledgeUnknownReadiness: true,
      now: c.get('clock').now(),
    }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not recover this price condition.');
  }
});

reviews.get('/price-events/:id', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view this price event.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  try {
    return c.json(await callDispatcher(c.env, 'get-price-event', { ownerId: session.user.id, eventId: c.req.param('id') }));
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not load this price event.');
  }
});

reviews.post('/price-events/:id/email-retry', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to retry this email.');
  const accessError = priceAccessProblem(c, session.user.id);
  if (accessError) return accessError;
  const body = z.object({ confirmDuplicateRisk: z.literal(true) }).strict().safeParse(await c.req.json().catch(() => null));
  if (!body.success) return problem(c, 422, 'Unprocessable Entity', 'Confirm that an earlier accepted message may arrive as a duplicate.');
  try {
    const result = await callDispatcher(c.env, 'retry-price-email', {
      ownerId: session.user.id, eventId: c.req.param('id'), now: c.get('clock').now(),
    });
    return c.json(result, 202);
  } catch (error) {
    return knownProblem(c, error) ?? problem(c, 500, 'Scheduler Error', 'Could not retry this price-event email.');
  }
});
