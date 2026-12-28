import type {
  DailyBarRequest,
  DailyCorporateAction,
  DailyMarketDataProvider,
  DailyPriceHistory,
} from '../../app/ports/daily-market-data';

/** Explicit fixture-only daily provider for isolated local development/tests. */
export class FakeDailyMarketDataProvider implements DailyMarketDataProvider {
  readonly name: string;
  readonly calls: DailyBarRequest[] = [];
  readonly splitCalls: Array<Omit<DailyBarRequest, 'sessions'>> = [];
  splitEvents: DailyCorporateAction[] = [];
  barValues = { open: '100', high: '102', low: '98', close: '100' };
  barSessionDateOverrides: Record<string, string> = {};
  missingDates = new Set<string>();
  duplicateSessionDates = new Set<string>();
  barFailure: Error | null = null;
  splitFailure: Error | null = null;
  beforeBars: (() => Promise<void>) | null = null;
  barDelayMs = 0;
  metadataOverride: Partial<Omit<DailyPriceHistory, 'bars'>> = {};

  constructor(name = 'fake') {
    this.name = name;
  }

  async getDailyBars(request: DailyBarRequest): Promise<DailyPriceHistory> {
    this.calls.push(structuredClone(request));
    if (this.barDelayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, this.barDelayMs));
    if (this.beforeBars) await this.beforeBars();
    if (this.barFailure) throw this.barFailure;
    return {
      provider: this.name,
      symbol: request.symbol,
      exchange: request.exchange,
      mic: request.mic,
      currency: request.currency,
      timeZone: 'America/New_York',
      feed: this.name === 'alpaca' ? 'sip' : 'fixture',
      priceBasis: 'raw',
      adjustmentMode: 'none',
      securityIdentity: this.name === 'alpaca' ? {
        scheme: 'ALPACA_ASSET_ID',
        value: '00000000-0000-4000-8000-000000000001',
        issuerName: request.savedSecurityIdentity?.issuerName ?? 'Test Security',
      } : null,
      ...this.metadataOverride,
      bars: [...request.sessions].reverse().filter((session) => !this.missingDates.has(session.sessionDate)).flatMap((session) => {
        const sessionDate = this.barSessionDateOverrides[session.sessionDate] ?? session.sessionDate;
        const bar = {
          sessionDate,
          providerTimestamp: this.name === 'alpaca' ? `${sessionDate}T15:00:00Z` : `${sessionDate} 09:30:00`,
          ...this.barValues,
        };
        return this.duplicateSessionDates.has(session.sessionDate) ? [bar, { ...bar }] : [bar];
      }),
    };
  }

  async getSplitEvents(request: DailyBarRequest): Promise<DailyCorporateAction[]> {
    this.splitCalls.push(structuredClone(request));
    if (this.splitFailure) throw this.splitFailure;
    return structuredClone(this.splitEvents);
  }
}
