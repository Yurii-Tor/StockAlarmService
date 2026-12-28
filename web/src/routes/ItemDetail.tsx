import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../api/client';
import type { ItemDetail as Item } from '../api/types';
import { instrumentSubtitle } from '../lib/format';
import { formatInstantInZone } from '../lib/zoned-date-time';
import { ReviewPlans } from '../components/ReviewPlans';
import { PriceRules } from '../components/PriceRules';
import { MAX_THESIS_LENGTH } from '@stockalarm/shared';

/**
 * One investment item: position, thesis, and the history of that thesis.
 *
 * The thesis editor saves a new version rather than replacing the old one
 * (FR-054) — the point of the product is being able to read what you actually
 * thought at the time, not what you have since talked yourself into.
 */
export function ItemDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();

  const [item, setItem] = useState<Item | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [thesis, setThesis] = useState('');
  const [savingThesis, setSavingThesis] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [versions, setVersions] = useState<
    Array<{ id: string; versionNo: number; body: string; changeSummary: string | null }> | null
  >(null);
  const thesisEditor = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    try {
      const detail = await api.getItem(id);
      setItem(detail);
      setThesis(detail.thesis?.body ?? '');
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load this item');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveThesis() {
    setSavingThesis(true);
    setSaveError(null);
    try {
      await api.saveThesis(id, thesis);
      const [detail, history] = await Promise.all([api.getItem(id), api.thesisVersions(id)]);
      setItem(detail);
      setThesis(detail.thesis?.body ?? thesis);
      setVersions(history.versions);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Could not save the thesis');
    } finally {
      setSavingThesis(false);
    }
  }

  async function remove() {
    setDeleting(true);
    setActionError(null);
    try {
      await api.deleteItem(id);
      navigate('/');
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not delete this item');
      setDeleting(false);
    }
  }

  if (loadError && !item) {
    return (
      <main className="mx-auto max-w-2xl px-5 py-8">
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">{loadError}</p>
        <Link to="/" className="mt-3 inline-block text-xs underline">
          Back to portfolio
        </Link>
      </main>
    );
  }

  if (!item) {
    return <main className="mx-auto max-w-2xl px-5 py-8 text-sm text-(--color-ink-muted)">Loading…</main>;
  }

  const unchanged = thesis === (item.thesis?.body ?? '');

  return (
    <main className="mx-auto max-w-2xl px-5 py-8 space-y-6">
      <header className="flex items-start gap-3">
        <Link to="/" className="text-sm text-(--color-ink-muted)">
          ←
        </Link>
        <div className="min-w-0">
          <h1 className="text-lg font-semibold">
            {item.symbol} — {item.displayName}
          </h1>
          <p className="text-xs text-(--color-ink-muted)">
            {instrumentSubtitle(item.exchange, item.assetType, item.currency)}
          </p>
        </div>
      </header>

      {item.lots.length > 0 ? (
        <section
          data-testid="position"
          className="rounded-2xl border border-(--color-border-subtle) bg-(--color-surface-raised) p-4"
        >
          <h2 className="mb-2 text-sm font-medium">Position</h2>
          <dl className="grid grid-cols-3 gap-3 text-sm">
            <div>
              <dt className="text-[11px] text-(--color-ink-muted)">Quantity</dt>
              <dd className="tnum">{item.totalQuantity}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-(--color-ink-muted)">Avg entry</dt>
              <dd className="tnum">{item.averageEntryPrice}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-(--color-ink-muted)">Fees</dt>
              <dd className="tnum">{item.totalFees}</dd>
            </div>
          </dl>
          {/* No cross-currency totals anywhere (FR-053): an item has one
              currency, and items are never summed together. */}
          <p className="mt-2 text-[11px] text-(--color-ink-muted)">
            All figures in {item.currency}.
          </p>
          <div data-testid="purchase-dates" className="mt-4 border-t border-(--color-border-subtle) pt-3">
            <h3 className="mb-2 text-xs font-medium">Purchase dates</h3>
            <ul className="space-y-1 text-xs">
              {item.lots.map((lot, index) => (
                <li key={lot.id} className="flex flex-wrap gap-x-2">
                  <span>Purchase {index + 1}:</span>
                  <time dateTime={new Date(lot.boughtAt).toISOString()}>
                    {formatInstantInZone(lot.boughtAt, item.timezone)} ({item.timezone})
                  </time>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : (
        <section data-testid="position" className="rounded-2xl border border-dashed border-(--color-border-subtle) p-4 text-center text-sm text-(--color-ink-muted)">
          Watching — no position recorded.
        </section>
      )}

      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium">Thesis</h2>
          {item.thesis ? (
            <span data-testid="current-thesis-version" className="text-[11px] text-(--color-ink-muted)">
              Current saved strategy: version {item.thesis.currentVersionNo} of {item.thesis.versionCount}
            </span>
          ) : null}
        </div>

        <textarea
          data-testid="thesis-editor"
          ref={thesisEditor}
          aria-label="Investment strategy"
          value={thesis}
          onChange={(e) => setThesis(e.target.value)}
          placeholder="What do you expect, and what would prove you wrong?"
          className="min-h-40 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm outline-none focus:border-(--color-accent)"
        />
        <p className={`text-[11px] ${thesis.length > MAX_THESIS_LENGTH ? 'text-red-600 dark:text-red-400' : 'text-(--color-ink-muted)'}`}>
          {thesis.length.toLocaleString()} / {MAX_THESIS_LENGTH.toLocaleString()} characters
        </p>
        {item.thesis && !unchanged ? <p data-testid="thesis-unsaved" className="text-xs text-(--color-ink-muted)">Unsaved strategy edits. Save a new version before creating a reminder or price rule.</p> : null}

        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="save-thesis"
            disabled={savingThesis || unchanged || thesis.trim() === '' || thesis.length > MAX_THESIS_LENGTH}
            onClick={() => void saveThesis()}
            className="rounded-lg bg-(--color-accent) px-4 py-2 text-xs font-semibold text-white disabled:opacity-40"
          >
            {savingThesis ? 'Saving…' : item.thesis ? 'Save new version' : 'Save thesis'}
          </button>

          {item.thesis ? (
            <button
              type="button"
              data-testid="show-history"
              onClick={async () => {
                const r = await api.thesisVersions(id);
                setVersions(r.versions);
              }}
              className="min-h-9 rounded px-2 text-xs underline"
            >
              History
            </button>
          ) : null}
        </div>
        {saveError ? <p role="alert" data-testid="thesis-save-error" className="break-words text-xs text-red-600 dark:text-red-400">{saveError}</p> : null}
        {loadError ? <p role="alert" className="break-words text-xs text-red-600 dark:text-red-400">{loadError}</p> : null}
        {versions?.length === 1 ? <p className="text-[11px] text-(--color-ink-muted)">Only version 1 is saved so far. Save a changed strategy to create version 2.</p> : null}
        {versions?.length && versions.length > 1 ? <p className="text-[11px] text-(--color-ink-muted)">Saved versions are read-only snapshots. Viewing one does not change the current strategy.</p> : null}
        {thesis.length > MAX_THESIS_LENGTH ? (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">Keep the strategy at or below {MAX_THESIS_LENGTH.toLocaleString()} characters.</p>
        ) : null}

        {/* Editing never overwrites: earlier versions stay readable exactly as
            written (FR-054, §E.3). */}
        {versions ? (
          <ol data-testid="thesis-history" className="mt-3 space-y-3">
            {versions.map((v) => (
              <li key={v.id} className="rounded-lg border border-(--color-border-subtle) p-3">
                <p className="mb-1 text-[11px] text-(--color-ink-muted)">
                  Version {v.versionNo}
                  {v.changeSummary ? ` — ${v.changeSummary}` : ''}
                </p>
                <p className="whitespace-pre-wrap text-xs">{v.body}</p>
              </li>
            ))}
          </ol>
        ) : null}
      </section>

      <ReviewPlans
        item={item}
        strategySaved={unchanged && Boolean(item.thesis)}
        onEditStrategy={() => {
          thesisEditor.current?.focus();
          thesisEditor.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }}
      />

      <PriceRules
        item={item}
        strategySaved={unchanged && Boolean(item.thesis)}
        onEditStrategy={() => {
          thesisEditor.current?.focus();
          thesisEditor.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }}
      />

      <section>
        {actionError ? <p role="alert" className="mb-2 break-words text-xs text-red-600 dark:text-red-400">{actionError}</p> : null}
        <p className="mb-2 text-[11px] text-(--color-ink-muted)">
          Deleting cancels scheduled reviews and queued emails. An email already being sent may still arrive.
        </p>
        <button
          type="button"
          data-testid="delete-item"
          disabled={deleting}
          onClick={() => void remove()}
          className="text-xs text-red-600 underline disabled:opacity-40 dark:text-red-400"
        >
          {deleting ? 'Deleting…' : 'Delete this item'}
        </button>
      </section>
    </main>
  );
}
