export interface DecimalInputOptions {
  positive?: boolean;
  maxIntegerDigits?: number;
  maxFractionDigits?: number;
}

export type DecimalInputResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

/**
 * Convert a completed user-entered decimal into the API's dot-decimal form.
 * Values stay strings throughout; the only normalization is the separator
 * and insignificant leading zeroes in the whole-number part.
 */
export function normalizeDecimalInput(
  input: string,
  options: DecimalInputOptions = {},
): DecimalInputResult {
  const value = input.trim();
  if (!value) return { ok: false, error: 'Enter a number.' };

  if (/^[,.]$/.test(value) || /^\d+[,.]$/.test(value)) {
    return { ok: false, error: 'Finish the digits after the decimal separator.' };
  }

  const match = /^(?:(\d+)(?:([,.])(\d+))?|([,.])(\d+))$/.exec(value);
  if (!match) {
    return {
      ok: false,
      error: 'Use digits with one comma or dot as the decimal separator.',
    };
  }

  const whole = (match[1] ?? '0').replace(/^0+(?=\d)/, '');
  const fraction = match[3] ?? match[5] ?? '';
  if (options.maxIntegerDigits !== undefined && whole.length > options.maxIntegerDigits) {
    return {
      ok: false,
      error: `Use no more than ${options.maxIntegerDigits} digits before the decimal separator.`,
    };
  }
  if (options.maxFractionDigits !== undefined && fraction.length > options.maxFractionDigits) {
    return {
      ok: false,
      error: `Use no more than ${options.maxFractionDigits} digits after the decimal separator.`,
    };
  }

  if (options.positive && BigInt(whole + fraction) === 0n) {
    return { ok: false, error: 'Enter a number greater than zero.' };
  }

  return { ok: true, value: fraction ? `${whole}.${fraction}` : whole };
}

/** Compare two valid decimal strings by numeric value without using floats. */
export function decimalValuesEqual(left: string, right: string): boolean {
  const a = normalizeDecimalInput(left);
  const b = normalizeDecimalInput(right);
  if (!a.ok || !b.ok) return false;

  const [aWhole, aFraction = ''] = a.value.split('.');
  const [bWhole, bFraction = ''] = b.value.split('.');
  const scale = Math.max(aFraction.length, bFraction.length);
  return BigInt((aWhole ?? '0') + aFraction.padEnd(scale, '0')) ===
    BigInt((bWhole ?? '0') + bFraction.padEnd(scale, '0'));
}
