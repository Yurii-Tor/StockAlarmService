import { describe, expect, it } from 'vitest';
import { buildCreateItemCommand } from '../../worker/src/app/portfolio/create-item';

const manual = {
  symbol: 'PRIVATE',
  displayName: 'Private Holding',
  assetType: 'other',
  currency: 'USD',
};

function buildWithTimestamp(boughtAt: unknown) {
  return buildCreateItemCommand(
    'owner',
    {
      manual,
      intent: 'open',
      lot: { quantity: '1', entryPrice: '1', boughtAt },
    },
    null,
    { timezone: 'Europe/Kyiv' },
    1_800_000_000_000,
  );
}

describe('create-item timestamp validation', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, 8_640_000_000_000_001])(
    'rejects unsupported epoch milliseconds %s with a field error',
    (boughtAt) => {
      const result = buildWithTimestamp(boughtAt);
      expect(result).toMatchObject({
        ok: false,
        errors: [expect.objectContaining({ field: 'lot.boughtAt' })],
      });
    },
  );

  it('accepts the last representable millisecond and distinguishes omission from an explicit undefined value', () => {
    const supported = buildWithTimestamp(8_640_000_000_000_000);
    expect(supported).toMatchObject({ ok: true, command: { lot: { boughtAt: 8_640_000_000_000_000 } } });

    const explicitUndefined = buildCreateItemCommand(
      'owner',
      { manual, intent: 'open', lot: { quantity: '1', entryPrice: '1', boughtAt: undefined } },
      null,
      { timezone: 'Europe/Kyiv' },
      1_800_000_000_000,
    );
    expect(explicitUndefined).toMatchObject({ ok: false, errors: [expect.objectContaining({ field: 'lot.boughtAt' })] });
  });
});
