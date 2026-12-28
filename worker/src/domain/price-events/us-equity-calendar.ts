import { Temporal } from '@js-temporal/polyfill';

/**
 * Bounded NYSE/Nasdaq regular-session calendar. The explicit closures and
 * shortened sessions below are transcribed from the official 2026–2028 NYSE
 * calendar; Nasdaq's published 2026 schedule agrees for that year. Dates
 * outside this source range are blocked instead of extrapolated.
 */
export const US_EQUITY_CALENDAR_SOURCE =
  'NYSE Holidays & Trading Hours (2026–2028), with Nasdaq 2026 cross-check';
export const US_EQUITY_CALENDAR_FROM = '2026-01-01';
export const US_EQUITY_CALENDAR_THROUGH = '2028-12-31';
export const US_EQUITY_TIME_ZONE = 'America/New_York';

const closures = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19',
  '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
]);

const earlyCloses = new Set([
  '2026-11-27', '2026-12-24',
  '2027-11-26',
  '2028-07-03', '2028-11-24',
]);

export interface USRegularSession {
  sessionDate: string;
  openAt: number;
  closeAt: number;
  timeZone: typeof US_EQUITY_TIME_ZONE;
  openLocalTime: '09:30';
  closeLocalTime: '13:00' | '16:00';
  earlyClose: boolean;
}

export class UnsupportedCalendarRange extends RangeError {
  constructor(date: string) {
    super(`The US trading calendar is supported only from ${US_EQUITY_CALENDAR_FROM} through ${US_EQUITY_CALENDAR_THROUGH}; ${date} is outside that range.`);
    this.name = 'UnsupportedCalendarRange';
  }
}

function requireSupported(date: Temporal.PlainDate): void {
  if (Temporal.PlainDate.compare(date, Temporal.PlainDate.from(US_EQUITY_CALENDAR_FROM)) < 0 ||
      Temporal.PlainDate.compare(date, Temporal.PlainDate.from(US_EQUITY_CALENDAR_THROUGH)) > 0) {
    throw new UnsupportedCalendarRange(date.toString());
  }
}

function localInstant(date: Temporal.PlainDate, time: string): number {
  return Number(Temporal.PlainDateTime.from(`${date.toString()}T${time}`)
    .toZonedDateTime(US_EQUITY_TIME_ZONE, { disambiguation: 'reject' }).epochMilliseconds);
}

export function sessionForDate(value: string): USRegularSession | null {
  let date: Temporal.PlainDate;
  try {
    date = Temporal.PlainDate.from(value, { overflow: 'reject' });
  } catch {
    throw new RangeError('Enter a valid ISO trading-session date.');
  }
  if (date.toString() !== value) throw new RangeError('Enter a valid ISO trading-session date.');
  requireSupported(date);
  if (date.dayOfWeek > 5 || closures.has(value)) return null;
  const earlyClose = earlyCloses.has(value);
  const closeLocalTime = earlyClose ? '13:00' : '16:00';
  return {
    sessionDate: value,
    openAt: localInstant(date, '09:30'),
    closeAt: localInstant(date, closeLocalTime),
    timeZone: US_EQUITY_TIME_ZONE,
    openLocalTime: '09:30',
    closeLocalTime,
    earlyClose,
  };
}

export function sessionsBetween(start: string, end: string, limit = 90): USRegularSession[] {
  const first = Temporal.PlainDate.from(start, { overflow: 'reject' });
  const last = Temporal.PlainDate.from(end, { overflow: 'reject' });
  requireSupported(first);
  requireSupported(last);
  if (Temporal.PlainDate.compare(first, last) > 0) throw new RangeError('The session range is reversed.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 370) throw new RangeError('The session range limit is invalid.');
  const sessions: USRegularSession[] = [];
  for (let date = first; Temporal.PlainDate.compare(date, last) <= 0; date = date.add({ days: 1 })) {
    const session = sessionForDate(date.toString());
    if (session) sessions.push(session);
    if (sessions.length > limit) throw new RangeError('The requested session window exceeds its bounded limit.');
  }
  return sessions;
}

/** Return the oldest bounded session window in an interval, without skipping later sessions. */
export function sessionsFrom(start: string, through: string, limit = 30): USRegularSession[] {
  const first = Temporal.PlainDate.from(start, { overflow: 'reject' });
  const last = Temporal.PlainDate.from(through, { overflow: 'reject' });
  requireSupported(first);
  requireSupported(last);
  if (Temporal.PlainDate.compare(first, last) > 0) return [];
  if (!Number.isInteger(limit) || limit < 1 || limit > 90) throw new RangeError('The session window limit is invalid.');
  const result: USRegularSession[] = [];
  for (let date = first; Temporal.PlainDate.compare(date, last) <= 0 && result.length < limit; date = date.add({ days: 1 })) {
    const session = sessionForDate(date.toString());
    if (session) result.push(session);
  }
  return result;
}

export function nextTradingSessionAfter(sessionDate: string): USRegularSession {
  const date = Temporal.PlainDate.from(sessionDate, { overflow: 'reject' });
  requireSupported(date);
  for (let next = date.add({ days: 1 }); Temporal.PlainDate.compare(next, Temporal.PlainDate.from(US_EQUITY_CALENDAR_THROUGH)) <= 0; next = next.add({ days: 1 })) {
    const session = sessionForDate(next.toString());
    if (session) return session;
  }
  throw new UnsupportedCalendarRange(US_EQUITY_CALENDAR_THROUGH);
}

/** First complete session whose opening instant is at or after activation. */
export function firstEligibleSession(activationAt: number): USRegularSession {
  if (!Number.isFinite(activationAt)) throw new TypeError('The activation instant is invalid.');
  const date = Temporal.Instant.fromEpochMilliseconds(activationAt)
    .toZonedDateTimeISO(US_EQUITY_TIME_ZONE).toPlainDate();
  let current = Temporal.PlainDate.compare(date, Temporal.PlainDate.from(US_EQUITY_CALENDAR_FROM)) < 0
    ? Temporal.PlainDate.from(US_EQUITY_CALENDAR_FROM)
    : date;
  requireSupported(current);
  for (; Temporal.PlainDate.compare(current, Temporal.PlainDate.from(US_EQUITY_CALENDAR_THROUGH)) <= 0; current = current.add({ days: 1 })) {
    const session = sessionForDate(current.toString());
    if (session && session.openAt >= activationAt) return session;
  }
  throw new UnsupportedCalendarRange(US_EQUITY_CALENDAR_THROUGH);
}

/**
 * Operational check time: 10:00 America/New_York on the next supported
 * trading session. Alpha Vantage publishes no exact daily-bar SLA; a missing
 * date stays a coverage gap and follows the bounded retry policy.
 */
export function priceCheckAt(sessionDate: string): number {
  const next = nextTradingSessionAfter(sessionDate);
  return localInstant(Temporal.PlainDate.from(next.sessionDate), '10:00');
}

export function latestPublishedSession(now: number): USRegularSession | null {
  const localDate = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(US_EQUITY_TIME_ZONE).toPlainDate();
  let current = localDate;
  if (Temporal.PlainDate.compare(current, Temporal.PlainDate.from(US_EQUITY_CALENDAR_THROUGH)) > 0) {
    throw new UnsupportedCalendarRange(current.toString());
  }
  if (Temporal.PlainDate.compare(current, Temporal.PlainDate.from(US_EQUITY_CALENDAR_FROM)) > 0) current = current.subtract({ days: 1 });
  for (; Temporal.PlainDate.compare(current, Temporal.PlainDate.from(US_EQUITY_CALENDAR_FROM)) >= 0; current = current.subtract({ days: 1 })) {
    const session = sessionForDate(current.toString());
    if (session && session.closeAt <= now && priceCheckAt(session.sessionDate) <= now) return session;
  }
  return null;
}
