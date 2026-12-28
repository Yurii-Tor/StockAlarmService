import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import type { ItemDetail, ReviewEvent, ReviewPlanInput, ReviewReminder } from '../api/types';

function localInputValue(timestamp: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(timestamp);
  const part = (type: string) => parts.find((value) => value.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}

function ChannelFields({
  value,
  onChange,
}: {
  value: string[];
  onChange: (channels: string[]) => void;
}) {
  function toggle(channel: string, checked: boolean) {
    onChange(checked ? [...new Set([...value, channel])] : value.filter((entry) => entry !== channel));
  }

  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-xs font-medium">Notifications</legend>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={value.includes('push')} onChange={(event) => toggle('push', event.target.checked)} />
        Push (OS notification)
      </label>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={value.includes('in_app')} onChange={(event) => toggle('in_app', event.target.checked)} />
        In app
      </label>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={value.includes('email')} onChange={(event) => toggle('email', event.target.checked)} />
        Email
      </label>
      <p className="text-[11px] text-(--color-ink-muted)">Push requires an enabled installation. In-app records appear in Notifications.</p>
      {value.length === 0 ? <p className="text-[11px] text-(--color-ink-muted)">Silent review: no notification will be sent.</p> : null}
    </fieldset>
  );
}

export function ReviewPlans({
  item,
  strategySaved,
  onEditStrategy,
}: {
  item: ItemDetail;
  strategySaved: boolean;
  onEditStrategy: () => void;
}) {
  const [reminders, setReminders] = useState<ReviewReminder[]>([]);
  const [events, setEvents] = useState<ReviewEvent[]>([]);
  const [versions, setVersions] = useState<Array<{ id: string; versionNo: number; body: string }>>([]);
  const [date, setDate] = useState(() => localInputValue(Date.now() + 24 * 60 * 60 * 1000, item.timezone));
  const versionId = item.thesis?.currentVersionId ?? '';
  const [channels, setChannels] = useState<string[]>(['in_app']);
  const [editId, setEditId] = useState<string | null>(null);
  const [editDate, setEditDate] = useState('');
  const [editVersionId, setEditVersionId] = useState('');
  const [editChannels, setEditChannels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const creating = useRef(false);
  const createAttempt = useRef<{ signature: string; key: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [schedule, history] = await Promise.all([
        api.reviewPlans(item.id),
        api.thesisVersions(item.id),
      ]);
      setReminders(schedule.reminders);
      setEvents(schedule.events);
      setVersions(history.versions.map(({ id, versionNo, body }) => ({ id, versionNo, body })));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load review plans');
    }
  }, [item.id, item.thesis?.currentVersionId]);

  useEffect(() => { void load(); }, [load]);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (busy || creating.current) return;
    creating.current = true;
    setBusy(true);
    setError(null);
    try {
      const body: ReviewPlanInput = {
        localDateTime: date, timezone: item.timezone, versionId, channels: [...channels].sort(),
      };
      const signature = JSON.stringify({ itemId: item.id, ...body });
      // A lost response may hide a successful save. Retain this key for the
      // unchanged intent, including a second click after a successful save.
      const attempt = createAttempt.current?.signature === signature
        ? createAttempt.current
        : { signature, key: crypto.randomUUID() };
      createAttempt.current = attempt;
      await api.createReviewPlan(item.id, body, attempt.key);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not schedule this review');
    } finally {
      creating.current = false;
      setBusy(false);
    }
  }

  function beginEdit(reminder: ReviewReminder) {
    setEditId(reminder.id);
    setEditDate(reminder.localDateTime);
    setEditVersionId(reminder.versionId);
    setEditChannels(reminder.channels ?? ['in_app']);
  }

  async function saveEdit(reminder: ReviewReminder) {
    setBusy(true);
    setError(null);
    try {
      await api.updateReviewPlan(reminder.id, {
        revision: reminder.revision,
        localDateTime: editDate,
        timezone: reminder.timezone,
        versionId: editVersionId,
        channels: editChannels,
      });
      setEditId(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update this review');
    } finally {
      setBusy(false);
    }
  }

  async function cancel(reminder: ReviewReminder) {
    setBusy(true);
    setError(null);
    try {
      await api.cancelReviewPlan(reminder.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel this review');
    } finally {
      setBusy(false);
    }
  }

  const pending = reminders.filter((reminder) => reminder.state === 'scheduled');

  return (
    <section data-testid="review-plans" className="space-y-4 border-t border-(--color-border-subtle) pt-5">
      <div>
        <h2 className="text-sm font-medium">Review reminders</h2>
        <p className="mt-1 text-xs text-(--color-ink-muted)">Times use {item.timezone}. Each review keeps the strategy version selected when it was scheduled.</p>
      </div>

      {!item.thesis || versions.length === 0 || !strategySaved ? (
        <p className="rounded-lg border border-dashed border-(--color-border-subtle) p-3 text-xs text-(--color-ink-muted)">
          {!item.thesis || versions.length === 0
            ? 'Save a strategy version before scheduling a review.'
            : 'Save your current strategy edits as a new version before scheduling a review.'}
          <button type="button" onClick={onEditStrategy} className="ml-2 min-h-9 underline">Edit strategy</button>
        </p>
      ) : (
        <form onSubmit={(event) => void create(event)} className="space-y-3 rounded-xl border border-(--color-border-subtle) p-3">
          <label className="block text-xs">
            Review date and time
            <input data-testid="review-date" type="datetime-local" required step={60} value={date} onChange={(event) => setDate(event.target.value)} className="mt-1 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm" />
          </label>
          <div data-testid="review-version" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>New reminders use current strategy version {item.thesis.currentVersionNo}.</span>
            <button type="button" onClick={onEditStrategy} className="min-h-9 rounded px-2 underline">Edit strategy</button>
          </div>
          <ChannelFields value={channels} onChange={setChannels} />
          <button data-testid="create-review" disabled={busy || !date || !versionId} className="rounded-lg bg-(--color-accent) px-4 py-2 text-xs font-semibold text-white disabled:opacity-40">
            {busy ? 'Saving…' : 'Schedule review'}
          </button>
        </form>
      )}

      {error ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}

      {pending.length > 0 ? (
        <ul className="space-y-2">
          {pending.map((reminder) => (
            <li key={reminder.id} className="rounded-xl border border-(--color-border-subtle) p-3">
              {editId === reminder.id ? (
                <div className="space-y-3">
                  <label className="block text-xs">Date and time
                    <input type="datetime-local" required step={60} value={editDate} onChange={(event) => setEditDate(event.target.value)} className="mt-1 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm" />
                  </label>
                  {versions.length > 1 ? (
                    <label className="block text-xs">Rebind this reminder to a saved strategy version
                      <select data-testid="edit-review-version" value={editVersionId} onChange={(event) => setEditVersionId(event.target.value)} className="mt-1 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm">
                        {versions.map((version) => <option key={version.id} value={version.id}>Version {version.versionNo}</option>)}
                      </select>
                    </label>
                  ) : (
                    <p data-testid="edit-review-version-info" className="text-xs text-(--color-ink-muted)">
                      This reminder remains linked to saved strategy version {reminder.versionNo}.
                    </p>
                  )}
                  <ChannelFields value={editChannels} onChange={setEditChannels} />
                  <div className="flex gap-3">
                    <button type="button" disabled={busy} onClick={() => void saveEdit(reminder)} className="text-xs font-medium underline">Save changes</button>
                    <button type="button" onClick={() => setEditId(null)} className="text-xs underline">Cancel edit</button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">{reminder.resolvedLocalDateTime} · version {reminder.versionNo}</p>
                    <p className="text-[11px] text-(--color-ink-muted)">{reminder.timezone} · {reminder.channels?.length ? reminder.channels.join(', ') : 'silent'}</p>
                  </div>
                  <div className="flex shrink-0 gap-3">
                    <button type="button" disabled={busy} onClick={() => beginEdit(reminder)} className="text-xs underline">Edit</button>
                    <button type="button" disabled={busy} onClick={() => void cancel(reminder)} className="text-xs text-red-600 underline dark:text-red-400">Cancel</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {events.length > 0 ? (
        <div>
          <h3 className="mb-2 text-xs font-medium">Past reviews</h3>
          <ul className="space-y-2">
            {events.map((review) => (
              <li key={review.id}>
                <Link to={`/reviews/${encodeURIComponent(review.id)}`} data-testid={`review-event-${review.id}`} className="block rounded-lg border border-(--color-border-subtle) p-3 text-xs underline">
                  {review.resolvedLocalDateTime} · version {review.versionNo} · {review.state === 'reviewed' ? 'Reviewed' : 'Due'}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
