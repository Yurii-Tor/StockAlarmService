import { Temporal } from '@js-temporal/polyfill';

/**
 * Review recurrence (FR-078, NFR-01, ADR-0003).
 *
 * The product's core promise is firing a reminder at a time the user chose,
 * possibly years later. Two failure modes here are silent, and therefore the
 * ones worth designing against:
 *
 *   1. **Drift.** Adding a month to a UTC instant makes a 09:00
 *      Europe/Bucharest reminder set in September fire at 08:00 in December.
 *      Nothing errors; the user just gets it at the wrong time.
 *   2. **Unrepresentable local times.** A recurrence can land on a
 *      spring-forward gap (a local time that does not exist) or a fall-back
 *      overlap (one that happens twice).
 *
 * So recurrence advances the **local date**, recombines it with the wall-clock
 * time the user meant, and only then resolves to an instant in their zone.
 */

export type RepeatKind = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface RepeatRule {
  kind: RepeatKind;
  /** Every `interval` units. 3 with `monthly` is the spec's quarterly preset. */
  interval: number;
  /** Inclusive last local date, if the user set an end. */
  until?: string | undefined;
  /** Total occurrences including the first, if the user set a count. */
  count?: number | undefined;
}

export const NO_REPEAT: RepeatRule = { kind: 'none', interval: 1 };

/**
 * §C.2's preset list is closed: Off, 1 week, 1 month, 3, 6, 12 months, and a
 * custom recurring quarterly. Full RFC 5545 buys nothing here and costs a
 * large correctness surface, so this is a small closed value object stored in
 * an RRULE-compatible string — adopting a real RRULE engine later is a parser
 * swap with no data migration (ASM-024).
 */
export function formatRepeatRule(rule: RepeatRule): string {
  if (rule.kind === 'none') return 'none';

  const parts = [`FREQ=${rule.kind.toUpperCase()}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count !== undefined) parts.push(`COUNT=${rule.count}`);
  if (rule.until !== undefined) parts.push(`UNTIL=${rule.until}`);
  return parts.join(';');
}

const KINDS: Record<string, RepeatKind> = {
  DAILY: 'daily',
  WEEKLY: 'weekly',
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
};

export function parseRepeatRule(raw: string): RepeatRule {
  if (!raw || raw === 'none') return NO_REPEAT;

  const fields = new Map(
    raw.split(';').map((part) => {
      const [key = '', value = ''] = part.split('=');
      return [key.toUpperCase(), value];
    }),
  );

  const kind = KINDS[(fields.get('FREQ') ?? '').toUpperCase()];
  if (!kind) return NO_REPEAT;

  const interval = Number(fields.get('INTERVAL') ?? '1');
  const count = fields.has('COUNT') ? Number(fields.get('COUNT')) : undefined;
  const until = fields.get('UNTIL');

  return {
    kind,
    interval: Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : 1,
    ...(count !== undefined && Number.isFinite(count) ? { count } : {}),
    ...(until ? { until } : {}),
  };
}

export interface OccurrenceInput {
  /** Anchor instant, epoch ms — the first occurrence the user chose. */
  anchorUtc: number;
  /** The wall-clock time they meant, `HH:MM`. */
  localTimeOfDay: string;
  /** IANA zone id. */
  timeZone: string;
  rule: RepeatRule;
  /**
   * Return the first occurrence strictly after this instant. Omit for the
   * anchor itself.
   */
  afterUtc?: number | undefined;
  /** Occurrences already generated, so COUNT can be honoured. */
  generated?: number | undefined;
}

/**
 * Resolves a local date and time to an instant, with both DST edges decided
 * explicitly rather than by accident.
 *
 * `compatible` is the documented policy: a nonexistent local time (spring
 * forward) shifts **forward** by the gap; an ambiguous one (fall back) takes
 * the **earlier** instant.
 */
export function resolveLocal(
  date: Temporal.PlainDate,
  time: Temporal.PlainTime,
  timeZone: string,
): number {
  return date
    .toPlainDateTime(time)
    .toZonedDateTime(timeZone, { disambiguation: 'compatible' })
    .epochMilliseconds;
}

function advance(date: Temporal.PlainDate, rule: RepeatRule): Temporal.PlainDate {
  // `constrain` clamps month-end: 31 Jan plus one month is 28/29 Feb, never
  // 3 March. Without it a monthly reminder set on the 31st walks forward
  // through the year.
  const options = { overflow: 'constrain' } as const;

  switch (rule.kind) {
    case 'daily':
      return date.add({ days: rule.interval }, options);
    case 'weekly':
      return date.add({ weeks: rule.interval }, options);
    case 'monthly':
      return date.add({ months: rule.interval }, options);
    case 'yearly':
      return date.add({ years: rule.interval }, options);
    case 'none':
      return date;
  }
}

/**
 * The next occurrence, or null when the plan has finished.
 *
 * Null is a real answer, not an error: a one-shot plan has no next
 * occurrence, and neither does a recurrence past its COUNT or UNTIL.
 */
export function nextOccurrence(input: OccurrenceInput): number | null {
  const { anchorUtc, localTimeOfDay, timeZone, rule, afterUtc, generated = 0 } = input;

  const time = Temporal.PlainTime.from(localTimeOfDay);
  const anchorDate = Temporal.Instant.fromEpochMilliseconds(anchorUtc)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate();

  const anchorInstant = resolveLocal(anchorDate, time, timeZone);

  if (afterUtc === undefined) return anchorInstant;
  if (rule.kind === 'none') return anchorInstant > afterUtc ? anchorInstant : null;

  const until = rule.until ? Temporal.PlainDate.from(rule.until) : null;

  let date = anchorDate;
  let instant = anchorInstant;
  let index = generated;

  // Bounded so a malformed rule cannot spin forever. Ten thousand steps is
  // ~27 years of daily occurrences, far past anything this product plans for.
  for (let guard = 0; guard < 10_000; guard += 1) {
    if (instant > afterUtc) return instant;

    index += 1;
    if (rule.count !== undefined && index >= rule.count) return null;

    date = advance(date, rule);
    if (until && Temporal.PlainDate.compare(date, until) > 0) return null;

    instant = resolveLocal(date, time, timeZone);
  }

  return null;
}

/** Every occurrence in a window, for the calendar (§I.5). */
export function occurrencesBetween(
  input: Omit<OccurrenceInput, 'afterUtc'>,
  fromUtc: number,
  toUtc: number,
  limit = 500,
): number[] {
  const out: number[] = [];
  let cursor: number | undefined = undefined;
  let generated = 0;

  for (let guard = 0; guard < limit; guard += 1) {
    const next: number | null = nextOccurrence({ ...input, afterUtc: cursor, generated });
    if (next === null || next > toUtc) break;

    if (next >= fromUtc) out.push(next);
    cursor = next;
    generated += 1;
  }

  return out;
}

/** Validates an IANA zone against the runtime's tzdb before it is stored. */
export function isKnownTimeZone(timeZone: string): boolean {
  try {
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(timeZone);
    return true;
  } catch {
    return false;
  }
}
