import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api/client';
import type { PriceEvent } from '../api/types';

function localTime(timestamp: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'long',
  }).format(timestamp);
}

function providerLabel(provider: string, feed: string, basis: string): string {
  const names: Record<string, string> = {
    'alpha-vantage': 'Alpha Vantage',
    alpaca: 'Alpaca',
    twelvedata: 'Twelve Data',
  };
  const name = names[provider] ?? provider;
  const selectedFeed = feed && feed !== 'unknown' ? feed.toUpperCase() : provider === 'alpaca' ? 'SIP' : 'feed unavailable';
  const selectedBasis = basis && basis !== 'unknown' ? basis : 'basis unavailable';
  return `${name} · ${selectedFeed} (${selectedBasis})`;
}

export function PriceEventPage() {
  const { id = '' } = useParams();
  const [event, setEvent] = useState<PriceEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setEvent(await api.priceEvent(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this price event');
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  async function retryEmail() {
    if (!window.confirm('The provider may have accepted an earlier email. A manual retry can send a duplicate. Continue?')) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.retryPriceEventEmail(id);
      await load();
      setNotice('Email retry queued.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not retry this email');
    } finally {
      setBusy(false);
    }
  }

  if (!event) {
    return <main className="mx-auto max-w-2xl px-5 py-8">
      {error ? <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p> : <p className="text-sm text-(--color-ink-muted)">Loading price event…</p>}
      <Link to="/" className="mt-3 inline-block text-xs underline">Back to portfolio</Link>
    </main>;
  }

  const observed = event.direction === 'upper'
    ? `Daily high ${event.observedHigh} ${event.currency} was at or above ${event.threshold} ${event.currency}.`
    : `Daily low ${event.observedLow} ${event.currency} was at or below ${event.threshold} ${event.currency}.`;
  const latestDelivery = event.deliveries[0];

  return (
    <main className="mx-auto max-w-2xl space-y-5 px-5 py-8">
      <header className="flex items-start gap-3">
        <Link to={event.itemId ? `/items/${encodeURIComponent(event.itemId)}` : '/'} className="text-sm text-(--color-ink-muted)">←</Link>
        <div className="min-w-0">
          <h1 className="break-words text-lg font-semibold">{event.providerSymbol} daily price event</h1>
          <p className="text-xs text-(--color-ink-muted)">Completed regular-session observation · {event.sessionDate}</p>
        </div>
      </header>

      {event.simulation ? <p className="rounded-lg bg-amber-100 p-3 text-xs text-amber-900 dark:bg-amber-900/30 dark:text-amber-100">Simulation fixture. This is not live market data.</p> : null}
      {event.gapBefore ? <p className="rounded-lg bg-amber-100 p-3 text-xs text-amber-900 dark:bg-amber-900/30 dark:text-amber-100">Earlier eligible coverage has a recorded unrecoverable gap. This event is the earliest proven match after that gap.</p> : null}

      <section className="space-y-3 rounded-xl border border-(--color-border-subtle) p-4">
        <div>
          <h2 className="text-sm font-medium">Observed condition</h2>
          <p className="mt-1 text-sm">{observed}</p>
          <p className="mt-1 text-xs text-(--color-ink-muted)">This condition was observed during the session; it does not identify an exact crossing time, execution price, or order.</p>
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-4">
          <div><dt className="text-(--color-ink-muted)">Open</dt><dd>{event.observedOpen ?? '—'} {event.currency}</dd></div>
          <div><dt className="text-(--color-ink-muted)">High</dt><dd>{event.observedHigh} {event.currency}</dd></div>
          <div><dt className="text-(--color-ink-muted)">Low</dt><dd>{event.observedLow} {event.currency}</dd></div>
          <div><dt className="text-(--color-ink-muted)">Close</dt><dd>{event.observedClose} {event.currency}</dd></div>
        </dl>
        <dl className="space-y-2 border-t border-(--color-border-subtle) pt-3 text-xs">
          <div><dt className="inline text-(--color-ink-muted)">Listing: </dt><dd className="inline">{event.exchange} · {event.mic} · {event.currency}</dd></div>
          <div><dt className="inline text-(--color-ink-muted)">Session: </dt><dd className="inline">{localTime(event.sessionOpenAt, event.timeZone)} – {localTime(event.sessionCloseAt, event.timeZone)} ({event.timeZone})</dd></div>
          <div data-testid="price-event-provider" aria-label="Provider provenance"><dt className="inline text-(--color-ink-muted)">Provider / feed: </dt><dd className="inline">{providerLabel(event.provider, event.providerFeed, event.priceBasis)} · {event.providerTimestamp}</dd></div>
          <div><dt className="inline text-(--color-ink-muted)">Fetched: </dt><dd className="inline">{localTime(event.fetchedAt, event.timeZone)}</dd></div>
          <div><dt className="inline text-(--color-ink-muted)">Price basis: </dt><dd className="inline">{event.priceBasis === 'raw' ? 'Raw, unadjusted daily OHLC' : event.priceBasis}</dd></div>
          <div><dt className="inline text-(--color-ink-muted)">Provider identity: </dt><dd className="inline">{event.providerIdentityScheme ?? 'Not recorded'}</dd></div>
          <div><dt className="inline text-(--color-ink-muted)">Rule: </dt><dd className="inline">{event.direction} · {event.threshold} {event.currency} · revision {event.ruleRevision}</dd></div>
        </dl>
      </section>

      <section className="space-y-2 rounded-xl border border-(--color-border-subtle) p-4">
        <h2 className="text-sm font-medium">Original strategy · version {event.versionNo}</h2>
        <p data-testid="price-event-snapshot" className="whitespace-pre-wrap break-words text-sm">{event.strategySnapshot}</p>
      </section>

      {event.deliveries.map((delivery) => (
        <section key={delivery.id} className="rounded-xl border border-(--color-border-subtle) p-3 text-xs">
          <p>Email: <span className="font-medium">{delivery.state}</span>{delivery.attemptCount ? ` · ${delivery.attemptCount} attempts` : ''}</p>
          {delivery.errorSummary ? <p className="mt-1 text-(--color-ink-muted)">{delivery.errorSummary}</p> : null}
          {delivery === latestDelivery && ['failed', 'manual_retry_required'].includes(delivery.state) ? (
            <button type="button" disabled={busy} onClick={() => void retryEmail()} className="mt-2 min-h-9 text-red-600 underline dark:text-red-400">Retry email (may send twice)</button>
          ) : null}
        </section>
      ))}

      {error ? <p role="alert" className="break-words text-xs text-red-600 dark:text-red-400">{error}</p> : null}
      {notice ? <p role="status" className="text-xs text-green-700 dark:text-green-400">{notice}</p> : null}
      <Link to={event.itemId ? `/items/${encodeURIComponent(event.itemId)}` : '/'} className="inline-block text-xs underline">Back to item</Link>
    </main>
  );
}
