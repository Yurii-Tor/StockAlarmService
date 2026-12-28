import { describe, expect, it } from 'vitest';
import {
  ALPHA_RESPONSE_REJECTED_BLOCK_REASON,
  ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC,
  LEGACY_ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC,
  isRecoverableAlphaSplitsResponseRejection,
} from '../../packages/shared/src/index';

const eligibleDiagnostic = {
  provider: 'alpha-vantage',
  blockedReason: ALPHA_RESPONSE_REJECTED_BLOCK_REASON,
  errorCode: 'provider_response_rejected',
};

describe('Alpha SPLITS response-rejection recovery diagnostic', () => {
  it.each([
    ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC,
    LEGACY_ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC,
  ])('accepts the exact persisted diagnostic %s', (errorSummary) => {
    expect(isRecoverableAlphaSplitsResponseRejection({ ...eligibleDiagnostic, errorSummary })).toBe(true);
  });

  it.each([
    { provider: 'alpaca' },
    { blockedReason: 'Alpha Vantage rejected the configured key or endpoint entitlement.' },
    { errorCode: 'provider_endpoint_entitlement' },
    { errorSummary: 'Daily provider failure: category=provider_response_rejected; function=OVERVIEW; http_status=200.' },
    { errorSummary: 'Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=403.' },
    { errorSummary: 'Daily price source failure: provider=alpaca; category=provider_response_rejected; function=SPLITS; http_status=200.' },
    { errorSummary: 'Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=200. ' },
  ])('rejects mismatched recovery metadata %#', (override) => {
    expect(isRecoverableAlphaSplitsResponseRejection({
      ...eligibleDiagnostic,
      errorSummary: LEGACY_ALPHA_SPLITS_RESPONSE_REJECTION_DIAGNOSTIC,
      ...override,
    })).toBe(false);
  });
});
