import { describe, expect, it } from 'vitest';
import { decimalValuesEqual, normalizeDecimalInput } from '../../web/src/lib/decimal-input';

describe('decimal input normalization', () => {
  it.each([
    ['1,25', '1.25'],
    ['1.25', '1.25'],
    ['0001,2500', '1.2500'],
    [',0000000000000000001', '0.0000000000000000001'],
    ['123456789012345678901234.123456789012', '123456789012345678901234.123456789012'],
    ['  12,50  ', '12.50'],
  ])('normalizes %s to %s without changing its digits', (input, expected) => {
    expect(normalizeDecimalInput(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    '',
    '0,',
    '.',
    '1,2.3',
    '1,,2',
    '1 000,25',
    '1e3',
    'NaN',
    'Infinity',
    '-1',
    '+1',
  ])('rejects incomplete or ambiguous value %j', (input) => {
    expect(normalizeDecimalInput(input).ok).toBe(false);
  });

  it('requires a positive value when the field needs one', () => {
    expect(normalizeDecimalInput('0,000', { positive: true })).toMatchObject({ ok: false });
    expect(normalizeDecimalInput('0,0000001', { positive: true })).toEqual({ ok: true, value: '0.0000001' });
    expect(normalizeDecimalInput('0')).toEqual({ ok: true, value: '0' });
  });

  it('keeps the existing price-threshold integer and fractional precision limits', () => {
    const limits = { positive: true, maxIntegerDigits: 24, maxFractionDigits: 12 };
    expect(normalizeDecimalInput('123456789012345678901234,123456789012', limits).ok).toBe(true);
    expect(normalizeDecimalInput('1234567890123456789012345,1', limits).ok).toBe(false);
    expect(normalizeDecimalInput('1,1234567890123', limits)).toMatchObject({ ok: false });
  });

  it('compares quote provenance by exact numeric value, independent of separator or scale spelling', () => {
    expect(decimalValuesEqual('480.150', '480,15')).toBe(true);
    expect(decimalValuesEqual('0.3000000000000000001', '0.3')).toBe(false);
  });
});
