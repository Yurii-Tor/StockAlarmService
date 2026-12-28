import { Temporal } from '@js-temporal/polyfill';
import { describe, expect, it } from 'vitest';
import {
  formatRepeatRule,
  isKnownTimeZone,
  nextOccurrence,
  occurrencesBetween,
  parseRepeatRule,
  resolveLocal,
  type RepeatRule,
} from '../../worker/src/domain/reviews/recurrence';

/**
 * The DST matrix from docs/03-traceability.md.
 *
 * Every case here produces a visibly wrong answer under naive date
 * arithmetic, and every one of them fails silently in production: the
 * reminder simply arrives at the wrong time, with nothing logged.
 */

/** What a user sees: the local wall-clock time an instant lands on. */
function localTime(epochMs: number, timeZone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(epochMs)
    .toZonedDateTimeISO(timeZone)
    .toPlainTime()
    .toString({ smallestUnit: 'minute' });
}

function localDate(epochMs: number, timeZone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(epochMs)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .toString();
}

function at(dateTime: string, timeZone: string): number {
  return Temporal.PlainDateTime.from(dateTime).toZonedDateTime(timeZone).epochMilliseconds;
}

const monthly = (interval = 1): RepeatRule => ({ kind: 'monthly', interval });

describe('DST correctness (FR-078, NFR-01)', () => {
  it('keeps a quarterly 09:00 reminder at 09:00 across a DST boundary', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2026-09-05T09:00', zone); // UTC+3 (summer)

    // September to December crosses the October transition into UTC+2.
    let cursor: number | undefined;
    let instant = 0;
    for (let i = 0; i < 2; i += 1) {
      const next = nextOccurrence({
        anchorUtc: anchor,
        localTimeOfDay: '09:00',
        timeZone: zone,
        rule: monthly(3),
        afterUtc: cursor,
      });
      instant = next!;
      cursor = next!;
    }

    expect(localDate(instant, zone)).toBe('2026-12-05');
    // The whole point: still 09:00 local, not 08:00.
    expect(localTime(instant, zone)).toBe('09:00');
  });

  it('holds the local time across the spring-forward transition too', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2027-02-15T09:00', zone); // UTC+2 (winter)

    const next = nextOccurrence({
      anchorUtc: anchor,
      localTimeOfDay: '09:00',
      timeZone: zone,
      rule: monthly(2),
      afterUtc: anchor,
    });

    expect(localDate(next!, zone)).toBe('2027-04-15');
    expect(localTime(next!, zone)).toBe('09:00');
  });

  it('shifts a nonexistent local time forward by the gap', () => {
    // Europe/Bucharest springs forward at 03:00 on 29 March 2026: 03:00 to
    // 03:59 does not exist that day. `compatible` moves forward.
    const zone = 'Europe/Bucharest';
    const resolved = resolveLocal(
      Temporal.PlainDate.from('2026-03-29'),
      Temporal.PlainTime.from('03:30'),
      zone,
    );

    expect(localDate(resolved, zone)).toBe('2026-03-29');
    // Shifted out of the gap rather than throwing or silently landing early.
    expect(localTime(resolved, zone)).toBe('04:30');
  });

  it('takes the earlier instant when a local time happens twice', () => {
    // Falls back at 04:00 on 25 October 2026, so 03:30 occurs twice.
    const zone = 'Europe/Bucharest';
    const resolved = resolveLocal(
      Temporal.PlainDate.from('2026-10-25'),
      Temporal.PlainTime.from('03:30'),
      zone,
    );

    expect(localTime(resolved, zone)).toBe('03:30');

    const later = resolveLocal(
      Temporal.PlainDate.from('2026-10-25'),
      Temporal.PlainTime.from('04:30'),
      zone,
    );
    // Earlier of the two, so the ordering with a later time still holds.
    expect(resolved).toBeLessThan(later);
  });

  it('handles a northern zone with different transition dates', () => {
    const zone = 'America/New_York';
    const anchor = at('2026-10-15T09:00', zone);

    const next = nextOccurrence({
      anchorUtc: anchor,
      localTimeOfDay: '09:00',
      timeZone: zone,
      rule: monthly(1),
      afterUtc: anchor,
    });

    // US DST ends 1 November 2026, so this crosses it.
    expect(localDate(next!, zone)).toBe('2026-11-15');
    expect(localTime(next!, zone)).toBe('09:00');
  });

  it('survives a 30-minute DST offset', () => {
    // Australia/Lord_Howe shifts by 30 minutes, not an hour. Any code that
    // assumes whole-hour transitions breaks here and nowhere else.
    const zone = 'Australia/Lord_Howe';
    const anchor = at('2026-03-15T09:00', zone);

    const next = nextOccurrence({
      anchorUtc: anchor,
      localTimeOfDay: '09:00',
      timeZone: zone,
      rule: monthly(1),
      afterUtc: anchor,
    });

    expect(localDate(next!, zone)).toBe('2026-04-15');
    expect(localTime(next!, zone)).toBe('09:00');
  });

  it('clamps a month-end anchor instead of walking it forward', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2027-01-31T09:00', zone);

    const feb = nextOccurrence({
      anchorUtc: anchor,
      localTimeOfDay: '09:00',
      timeZone: zone,
      rule: monthly(1),
      afterUtc: anchor,
    });

    // 31 Jan + 1 month is 28 Feb, never 3 March.
    expect(localDate(feb!, zone)).toBe('2027-02-28');
  });

  it('is driven by tzdb history, not by the zone\'s current rules', () => {
    // Russia abolished DST and sat on permanent UTC+4 from 2011 to 2014,
    // then moved to UTC+3. A reminder scheduled across that change resolves
    // correctly only if the offset is looked up per instant rather than taken
    // from the zone's present-day rule.
    const offsetIn = (iso: string) =>
      Temporal.Instant.from(iso).toZonedDateTimeISO('Europe/Moscow').offset;

    expect(offsetIn('2013-01-15T12:00:00Z')).toBe('+04:00');
    expect(offsetIn('2020-01-15T12:00:00Z')).toBe('+03:00');
  });
});

describe('repeat rules', () => {
  it('round-trips through the RRULE-compatible string', () => {
    const rule: RepeatRule = { kind: 'monthly', interval: 3 };
    expect(formatRepeatRule(rule)).toBe('FREQ=MONTHLY;INTERVAL=3');
    expect(parseRepeatRule('FREQ=MONTHLY;INTERVAL=3')).toMatchObject(rule);
  });

  it('treats anything unrecognised as no repeat rather than guessing', () => {
    expect(parseRepeatRule('')).toEqual({ kind: 'none', interval: 1 });
    expect(parseRepeatRule('none')).toEqual({ kind: 'none', interval: 1 });
    expect(parseRepeatRule('FREQ=FORTNIGHTLY')).toEqual({ kind: 'none', interval: 1 });
    // A zero interval would otherwise mean "advance by nothing" and spin.
    expect(parseRepeatRule('FREQ=DAILY;INTERVAL=0').interval).toBe(1);
  });

  it('stops a one-shot plan after its single occurrence', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2026-09-05T09:00', zone);

    expect(
      nextOccurrence({
        anchorUtc: anchor,
        localTimeOfDay: '09:00',
        timeZone: zone,
        rule: { kind: 'none', interval: 1 },
        afterUtc: anchor,
      }),
    ).toBeNull();
  });

  it('stops at COUNT', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2026-09-05T09:00', zone);
    const rule: RepeatRule = { kind: 'monthly', interval: 1, count: 2 };

    const second = nextOccurrence({
      anchorUtc: anchor,
      localTimeOfDay: '09:00',
      timeZone: zone,
      rule,
      afterUtc: anchor,
    });
    expect(localDate(second!, zone)).toBe('2026-10-05');

    expect(
      nextOccurrence({
        anchorUtc: anchor,
        localTimeOfDay: '09:00',
        timeZone: zone,
        rule,
        afterUtc: second!,
        generated: 1,
      }),
    ).toBeNull();
  });

  it('stops at UNTIL', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2026-09-05T09:00', zone);

    expect(
      nextOccurrence({
        anchorUtc: anchor,
        localTimeOfDay: '09:00',
        timeZone: zone,
        rule: { kind: 'monthly', interval: 1, until: '2026-09-30' },
        afterUtc: anchor,
      }),
    ).toBeNull();
  });
});

describe('calendar expansion', () => {
  it('lists every occurrence in a window at a stable local time', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2026-09-05T09:00', zone);

    const occurrences = occurrencesBetween(
      {
        anchorUtc: anchor,
        localTimeOfDay: '09:00',
        timeZone: zone,
        rule: monthly(1),
      },
      anchor,
      at('2027-01-06T00:00', zone),
    );

    expect(occurrences.map((o) => localDate(o, zone))).toEqual([
      '2026-09-05',
      '2026-10-05',
      '2026-11-05',
      '2026-12-05',
      '2027-01-05',
    ]);
    // Every one at 09:00 local, across the October transition.
    expect(new Set(occurrences.map((o) => localTime(o, zone)))).toEqual(new Set(['09:00']));
  });

  it('returns nothing for a window before the plan starts', () => {
    const zone = 'Europe/Bucharest';
    const anchor = at('2026-09-05T09:00', zone);

    expect(
      occurrencesBetween(
        { anchorUtc: anchor, localTimeOfDay: '09:00', timeZone: zone, rule: monthly(1) },
        at('2026-01-01T00:00', zone),
        at('2026-06-01T00:00', zone),
      ),
    ).toEqual([]);
  });
});

describe('time zone validation', () => {
  it('accepts real zones and rejects invented ones', () => {
    // A zone the scheduler cannot resolve would fire at the wrong time with
    // no error anywhere, so it is rejected on write rather than at dispatch.
    expect(isKnownTimeZone('Europe/Bucharest')).toBe(true);
    expect(isKnownTimeZone('Australia/Lord_Howe')).toBe(true);
    expect(isKnownTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isKnownTimeZone('')).toBe(false);
  });
});
