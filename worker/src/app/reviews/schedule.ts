import { Temporal } from '@js-temporal/polyfill';
import { MAX_THESIS_LENGTH, REVIEW_REMINDER_CHANNELS } from '@stockalarm/shared';

export { MAX_THESIS_LENGTH, REVIEW_REMINDER_CHANNELS };

export interface ResolvedSchedule {
  scheduledAt: number;
  resolvedLocalDateTime: string;
}

/** Resolve local wall time with the project-wide ADR-0003 compatible policy. */
export function resolveLocalSchedule(localDateTime: string, timezone: string): ResolvedSchedule {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(localDateTime)) {
    throw new RangeError('Enter a valid local date and time.');
  }
  if (!timezone || timezone.length > 128) throw new RangeError('Enter a valid IANA time zone.');

  const plain = Temporal.PlainDateTime.from(localDateTime, { overflow: 'reject' });
  const zoned = plain.toZonedDateTime(timezone, { disambiguation: 'compatible' });
  return {
    scheduledAt: Number(zoned.epochMilliseconds),
    resolvedLocalDateTime: zoned.toPlainDateTime().toString({ smallestUnit: 'minute' }),
  };
}

export function validateReminderChannels(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((channel) =>
    typeof channel !== 'string' || !(REVIEW_REMINDER_CHANNELS as readonly string[]).includes(channel),
  )) {
    throw new TypeError('Choose only in-app and email channels, or choose silent.');
  }
  return [...new Set(value as string[])];
}

export function validateThesis(body: string): void {
  if (!body.trim()) throw new TypeError('A saved strategy is required.');
  if (body.length > MAX_THESIS_LENGTH) {
    throw new RangeError('Strategy text must be ' + MAX_THESIS_LENGTH + ' characters or fewer.');
  }
}
