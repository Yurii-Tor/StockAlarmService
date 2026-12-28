import { Temporal } from '@js-temporal/polyfill';

/** Render an instant as a minute-precision datetime-local value in its zone. */
export function localDateTimeInputForInstant(
  instant: string | number,
  timeZone: string,
): string {
  const value = typeof instant === 'string'
    ? Temporal.Instant.from(instant)
    : Temporal.Instant.fromEpochMilliseconds(instant);
  return value
    .toZonedDateTimeISO(timeZone)
    .toPlainDateTime()
    .toString({ smallestUnit: 'minute' });
}

export interface ResolvedLocalDateTime {
  epochMilliseconds: number;
  localDateTime: string;
  adjustedForGap: boolean;
}

/**
 * Resolve a wall-clock value in the selected IANA zone using ADR-0003's
 * compatible rule: earlier instant for overlaps, forward by the gap for gaps.
 */
export function resolveLocalDateTime(
  localDateTime: string,
  timeZone: string,
): ResolvedLocalDateTime {
  const plain = Temporal.PlainDateTime.from(localDateTime, { overflow: 'reject' });
  const resolved = plain.toZonedDateTime(timeZone, { disambiguation: 'compatible' });
  const resolvedLocalDateTime = resolved
    .toPlainDateTime()
    .toString({ smallestUnit: 'minute' });
  const requestedLocalDateTime = plain.toString({ smallestUnit: 'minute' });
  return {
    epochMilliseconds: resolved.epochMilliseconds,
    localDateTime: resolvedLocalDateTime,
    adjustedForGap: resolvedLocalDateTime !== requestedLocalDateTime,
  };
}

/** Display a saved instant as unambiguous wall time in the item's saved zone. */
export function formatInstantInZone(instant: number, timeZone: string): string {
  return localDateTimeInputForInstant(instant, timeZone).replace('T', ' ');
}
