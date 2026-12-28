import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../api/client';
import type { ItemDetail, ReviewEvent, ReviewPlanInput } from '../api/types';

function localInputValue(timestamp: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(timestamp);
  const part = (type: string) => parts.find((value) => value.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}

export function ReviewEventPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [event, setEvent] = useState<ReviewEvent | null>(null);
  const [item, setItem] = useState<ItemDetail | null>(null);
  const [versions, setVersions] = useState<Array<{ id: string; versionNo: number }>>([]);
  const [note, setNote] = useState('');
  const [scheduleNext, setScheduleNext] = useState(false);
  const [date, setDate] = useState('');
  const [versionId, setVersionId] = useState('');
  const [channels, setChannels] = useState<string[]>(['in_app']);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const review = await api.reviewEvent(id);
      setEvent(review);
      setNote(review.note ?? '');
      try {
        const currentItem = await api.getItem(review.itemId);
        setItem(currentItem);
        const history = await api.thesisVersions(review.itemId);
        setVersions(history.versions.map(({ id: versionId, versionNo }) => ({ id: versionId, versionNo })));
        setVersionId((current) => current || currentItem.thesis?.currentVersionId || '');
        setDate((current) => current || localInputValue(Date.now() + 24 * 60 * 60 * 1000, currentItem.timezone));
      } catch {
        // A deleted item keeps its immutable review snapshot readable.
        setItem(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this review');
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  async function complete() {
    if (!event) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      let nextReminder: ReviewPlanInput | null = null;
      if (scheduleNext) {
        if (!item || !versionId || !date) throw new Error('Choose a date and saved strategy version for the next review.');
        nextReminder = { localDateTime: date, timezone: item.timezone, versionId, channels };
      }
      const result = await api.completeReview(id, { note: note.trim() ? note : null, nextReminder });
      await load();
      setMessage(result.reminderId ? 'Review saved and the next reminder was scheduled.' : 'Review saved.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not complete this review');
    } finally {
      setBusy(false);
    }
  }

  async function retryEmail() {
    if (!window.confirm('The provider may have accepted the earlier message. A manual retry can create a duplicate email. Continue?')) return;
    setBusy(true);
    setError(null);
    try {
      await api.retryReviewEmail(id);
      await load();
      setMessage('Email retry queued.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not retry email');
    } finally {
      setBusy(false);
    }
  }

  if (error && !event) {
    return <main className="mx-auto max-w-2xl px-5 py-8"><p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p><Link to="/" className="mt-3 inline-block text-xs underline">Back to portfolio</Link></main>;
  }
  if (!event) return <main className="mx-auto max-w-2xl px-5 py-8 text-sm text-(--color-ink-muted)">Loading review…</main>;

  return (
    <main className="mx-auto max-w-2xl space-y-5 px-5 py-8">
      <header className="flex items-center gap-3">
        <Link to={item ? `/items/${item.id}` : '/'} className="text-sm text-(--color-ink-muted)">←</Link>
        <div>
          <h1 className="text-lg font-semibold">{event.symbol} strategy review</h1>
          <p className="text-xs text-(--color-ink-muted)">{event.resolvedLocalDateTime} · {event.timezone}</p>
        </div>
      </header>

      <section className="space-y-2 rounded-xl border border-(--color-border-subtle) p-4">
        <h2 className="text-sm font-medium">Original strategy · version {event.versionNo}</h2>
        <p data-testid="review-snapshot" className="whitespace-pre-wrap text-sm">{event.strategySnapshot}</p>
      </section>

      {event.deliveries.map((delivery, index) => (
        <section key={delivery.id} className="rounded-xl border border-(--color-border-subtle) p-3 text-xs">
          <p>Email: <span className="font-medium">{delivery.state}</span>{delivery.attemptCount ? ` · ${delivery.attemptCount} attempts` : ''}</p>
          {delivery.errorSummary ? <p className="mt-1 text-(--color-ink-muted)">{delivery.errorSummary}</p> : null}
          {index === 0 && ['failed', 'manual_retry_required'].includes(delivery.state) ? (
            <button type="button" disabled={busy} onClick={() => void retryEmail()} className="mt-2 text-red-600 underline dark:text-red-400">
              Retry email (may send twice)
            </button>
          ) : null}
        </section>
      ))}

      {event.state === 'reviewed' ? (
        <section className="rounded-xl bg-(--color-ink-muted)/8 p-4 text-sm">
          <p className="font-medium">Review completed</p>
          {event.note ? <p className="mt-2 whitespace-pre-wrap text-xs">{event.note}</p> : null}
          {event.followUpReminderId ? <p className="mt-2 text-xs text-(--color-ink-muted)">A follow-up reminder is scheduled.</p> : null}
        </section>
      ) : (
        <section className="space-y-4">
          <label className="block text-xs font-medium">
            Review notes
            <textarea data-testid="review-note" maxLength={5000} value={note} onChange={(event) => setNote(event.target.value)} className="mt-1 min-h-28 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm font-normal" placeholder="What changed? What did you learn?" />
            <span className="mt-1 block text-right font-normal text-(--color-ink-muted)">{note.length} / 5,000</span>
          </label>

          {item?.thesis && versions.length ? (
            <div className="space-y-3 rounded-xl border border-(--color-border-subtle) p-3">
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={scheduleNext} onChange={(event) => setScheduleNext(event.target.checked)} />
                Schedule another review
              </label>
              {scheduleNext ? (
                <>
                  <label className="block text-xs">Date and time in {item.timezone}
                    <input data-testid="next-review-date" type="datetime-local" required step={60} value={date} onChange={(event) => setDate(event.target.value)} className="mt-1 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm" />
                  </label>
                  {versions.length > 1 ? (
                    <label className="block text-xs">Choose the strategy version for this follow-up
                      <select data-testid="next-review-version" value={versionId} onChange={(event) => setVersionId(event.target.value)} className="mt-1 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm">
                        {versions.map((version) => <option key={version.id} value={version.id}>Version {version.versionNo}</option>)}
                      </select>
                    </label>
                  ) : (
                    <p data-testid="next-review-version-info" className="text-xs text-(--color-ink-muted)">
                      This follow-up will use current saved strategy version {versions[0]!.versionNo}.
                    </p>
                  )}
                  <fieldset className="space-y-2 text-xs">
                    <legend className="mb-1 font-medium">Notifications</legend>
                    {(['in_app', 'email'] as const).map((channel) => (
                      <label key={channel} className="flex items-center gap-2">
                        <input type="checkbox" checked={channels.includes(channel)} onChange={(event) => setChannels((current) => event.target.checked ? [...current, channel] : current.filter((value) => value !== channel))} />
                        {channel === 'in_app' ? 'In app' : 'Email'}
                      </label>
                    ))}
                    {channels.length === 0 ? <p className="text-(--color-ink-muted)">Silent follow-up.</p> : null}
                  </fieldset>
                </>
              ) : null}
            </div>
          ) : null}

          {error ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
          {message ? <p role="status" className="text-xs text-green-700 dark:text-green-400">{message}</p> : null}
          <button type="button" data-testid="complete-review" disabled={busy} onClick={() => void complete()} className="rounded-lg bg-(--color-accent) px-4 py-2 text-xs font-semibold text-white disabled:opacity-40">
            {busy ? 'Saving…' : 'Mark reviewed'}
          </button>
        </section>
      )}
      {error && event.state === 'reviewed' ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
      <button type="button" onClick={() => navigate(item ? `/items/${item.id}` : '/')} className="text-xs underline">Back to item</button>
    </main>
  );
}
