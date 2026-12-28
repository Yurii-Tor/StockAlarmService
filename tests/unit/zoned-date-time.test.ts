import { describe, expect, it } from 'vitest';
import {
  formatInstantInZone,
  localDateTimeInputForInstant,
  resolveLocalDateTime,
} from '../../web/src/lib/zoned-date-time';

describe('purchase date-time conversion', () => {
  it('renders and resolves wall time in the selected zone, independent of the browser zone', () => {
    const instant = Date.parse('2026-01-15T12:00:00.000Z');
    expect(localDateTimeInputForInstant(instant, 'Europe/Kyiv')).toBe('2026-01-15T14:00');
    expect(localDateTimeInputForInstant(instant, 'UTC')).toBe('2026-01-15T12:00');
    const resolved = resolveLocalDateTime('2026-01-15T14:00', 'Europe/Kyiv');
    expect(resolved).toMatchObject({ epochMilliseconds: instant, localDateTime: '2026-01-15T14:00', adjustedForGap: false });
    expect(formatInstantInZone(instant, 'Europe/Kyiv')).toBe('2026-01-15 14:00');
  });

  it('advances a DST-gap purchase time by the gap using the compatible policy', () => {
    const resolved = resolveLocalDateTime('2026-03-29T03:30', 'Europe/Kyiv');
    expect(resolved).toEqual({
      epochMilliseconds: Date.parse('2026-03-29T01:30:00.000Z'),
      localDateTime: '2026-03-29T04:30',
      adjustedForGap: true,
    });
  });

  it('chooses the earlier instant for an overlapping local time', () => {
    const resolved = resolveLocalDateTime('2026-10-25T03:30', 'Europe/Kyiv');
    expect(resolved).toEqual({
      epochMilliseconds: Date.parse('2026-10-25T00:30:00.000Z'),
      localDateTime: '2026-10-25T03:30',
      adjustedForGap: false,
    });
  });
});
