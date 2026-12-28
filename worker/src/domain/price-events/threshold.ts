/** Exact decimal parsing for one-shot daily price conditions. */
const DECIMAL_PATTERN = /^(?:0|[1-9]\d{0,23})(?:\.\d{1,12})?$/;

export interface ExactDecimal {
  coefficient: bigint;
  scale: number;
}

export function parsePositivePrice(value: unknown): ExactDecimal {
  if (typeof value !== 'string' || value.length > 37 || !DECIMAL_PATTERN.test(value)) {
    throw new TypeError('Enter a positive price using up to 24 whole and 12 decimal digits.');
  }
  const [whole, fractional = ''] = value.split('.');
  const coefficient = BigInt(whole + fractional);
  if (coefficient <= 0n) throw new RangeError('The price threshold must be greater than zero.');
  return { coefficient, scale: fractional.length };
}

export function comparePriceDecimals(left: string, right: string): number {
  const a = parsePositivePrice(left);
  const b = parsePositivePrice(right);
  const scale = Math.max(a.scale, b.scale);
  const x = a.coefficient * 10n ** BigInt(scale - a.scale);
  const y = b.coefficient * 10n ** BigInt(scale - b.scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

export type PriceDirection = 'upper' | 'lower';

export function dailyConditionMatches(
  direction: PriceDirection,
  threshold: string,
  sessionHigh: string,
  sessionLow: string,
): boolean {
  parsePositivePrice(threshold);
  parsePositivePrice(sessionHigh);
  parsePositivePrice(sessionLow);
  return direction === 'upper'
    ? comparePriceDecimals(sessionHigh, threshold) >= 0
    : comparePriceDecimals(sessionLow, threshold) <= 0;
}
