import { latestPublishedSession } from '../../domain/price-events/us-equity-calendar';
import { AlphaVantageDailyProvider, type AlphaVantageRequestTiming } from './alpha-vantage-daily';

export interface AlphaVantageSmokeInput {
  symbol: string;
  exchange: 'NASDAQ' | 'NYSE';
  savedSecurityIdentity: { type: 'ISIN' | 'FIGI'; value: string; issuerName: string };
}

export interface AlphaVantageSmokeResult {
  provider: string;
  symbol: string;
  exchange: string;
  mic: string;
  currency: string;
  timeZone: string;
  adjustmentMode: string;
  sessionDate: string;
  bar: { sessionDate: string; providerTimestamp: string; open: string; high: string; low: string; close: string };
  splitEventCount: number;
}

export class AlphaVantageSmokeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AlphaVantageSmokeInputError';
  }
}

const USAGE = 'Usage: npm run probe:alpha-vantage -- <symbol> <NASDAQ|NYSE> <ISIN|FIGI> <saved-identity-value> "<saved-issuer-name>"';

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validIsin(value: string): boolean {
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(value)) return false;
  const digits = [...value].map((character) => {
    const code = character.charCodeAt(0);
    return code >= 65 && code <= 90 ? String(code - 55) : character;
  }).join('');
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const digit = Number(digits[index]);
    const doubled = double ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
    double = !double;
  }
  return sum % 10 === 0;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeInput(value: unknown): AlphaVantageSmokeInput {
  const input = record(value);
  const identity = record(input?.savedSecurityIdentity);
  if (!input || !identity) throw new AlphaVantageSmokeInputError(USAGE);

  const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
  const exchange = typeof input.exchange === 'string' ? input.exchange.trim().toUpperCase() : '';
  const type = typeof identity.type === 'string' ? identity.type.trim().toUpperCase() : '';
  const identityValue = typeof identity.value === 'string' ? identity.value.trim().toUpperCase() : '';
  const issuerName = typeof identity.issuerName === 'string' ? identity.issuerName.trim() : '';
  const validIdentity = type === 'ISIN'
    ? validIsin(identityValue)
    : type === 'FIGI' && /^BBG[A-Z0-9]{9}$/.test(identityValue);

  if (!/^[A-Z0-9.-]{1,20}$/.test(symbol) || !['NASDAQ', 'NYSE'].includes(exchange) || !validIdentity ||
      issuerName.length > 160 || !/\p{L}/u.test(issuerName) || hasControlCharacter(issuerName)) {
    throw new AlphaVantageSmokeInputError(
      'Provide a supported symbol and exchange, a valid saved ISIN or FIGI, and its non-empty catalog issuer name.',
    );
  }

  return {
    symbol,
    exchange: exchange as AlphaVantageSmokeInput['exchange'],
    savedSecurityIdentity: {
      type: type as 'ISIN' | 'FIGI',
      value: identityValue,
      issuerName,
    },
  };
}

export function parseAlphaVantageSmokeArgs(args: readonly string[]): AlphaVantageSmokeInput {
  if (args.length !== 5) throw new AlphaVantageSmokeInputError(USAGE);
  const [symbol, exchange, type, value, issuerName] = args;
  return normalizeInput({ symbol, exchange, savedSecurityIdentity: { type, value, issuerName } });
}

/** Runs the same selected adapter path as live smoke; callers provide the key out of band. */
export async function runAlphaVantageSmoke(
  value: unknown,
  apiKey: string,
  now = Date.now(),
  requestTiming?: AlphaVantageRequestTiming,
): Promise<AlphaVantageSmokeResult> {
  const input = normalizeInput(value);
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('The Alpha Vantage API key is empty.');
  const session = latestPublishedSession(now);
  if (!session) throw new Error('No supported completed session is eligible for a provider check.');

  const mic = input.exchange === 'NASDAQ' ? 'XNAS' : 'XNYS';
  const provider = new AlphaVantageDailyProvider(apiKey.trim(), requestTiming);
  const identity = {
    symbol: input.symbol,
    exchange: input.exchange,
    mic,
    currency: 'USD',
    savedSecurityIdentity: input.savedSecurityIdentity,
    sessions: [session],
  };
  const splits = await provider.getSplitEvents(identity);
  const history = await provider.getDailyBars({ ...identity, sessions: [session] });
  const bar = history.bars.find((candidate) => candidate.sessionDate === session.sessionDate);
  if (!bar) throw new Error('The provider has not returned the expected completed daily bar.');

  return {
    provider: provider.name,
    symbol: history.symbol,
    exchange: history.exchange,
    mic: history.mic,
    currency: history.currency,
    timeZone: history.timeZone,
    adjustmentMode: history.adjustmentMode,
    sessionDate: session.sessionDate,
    bar,
    splitEventCount: splits.length,
  };
}
