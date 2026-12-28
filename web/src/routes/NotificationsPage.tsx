import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import type { AppNotification, NotificationCursor } from '../api/types';

export function NotificationsPage() {
  const [items, setItems] = useState<AppNotification[] | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [nextCursor, setNextCursor] = useState<NotificationCursor | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestInFlight = useRef(false);

  const refresh = useCallback(async (cursor?: NotificationCursor, append = false) => {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    try {
      const result = await api.notifications(cursor);
      setItems((current) => append ? [...(current ?? []), ...result.items] : result.items);
      setUnreadCount(result.unreadCount);
      setNextCursor(result.nextCursor);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load notifications.');
    } finally {
      requestInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onFocus = () => { if (document.visibilityState === 'visible') void refresh(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [refresh]);

  async function markRead(item: AppNotification) {
    try {
      await api.markNotificationRead(item.id);
      setItems((current) => current?.map((entry) => entry.id === item.id ? { ...entry, readAt: entry.readAt ?? Date.now() } : entry) ?? null);
      setUnreadCount((count) => Math.max(0, count - (item.readAt === null ? 1 : 0)));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update this notification.');
    }
  }

  return (
    <main className="mx-auto max-w-2xl px-5 py-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Notifications</h1>
          <p className="mt-1 text-xs text-(--color-ink-muted)">{unreadCount} unread · showing up to 50 recent in-app records</p>
        </div>
        <Link to="/settings/notifications" className="text-xs underline">Push settings</Link>
      </div>
      <p className="mt-3 text-xs text-(--color-ink-muted)">These records stay inside your account. Push is sent separately to installations you enable.</p>
      {error ? <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">{error} <button type="button" onClick={() => void refresh()} className="underline">Retry</button></p> : null}
      {items === null && !error ? <p className="mt-6 text-sm text-(--color-ink-muted)">Loading…</p> : null}
      {items?.length === 0 ? <p className="mt-6 rounded-xl border border-dashed border-(--color-border-subtle) p-5 text-sm text-(--color-ink-muted)">No in-app notification records yet.</p> : null}
      {items && items.length > 0 ? (
        <ul className="mt-6 space-y-3">
          {items.map((item) => (
            <li key={item.id} className={`rounded-xl border border-(--color-border-subtle) p-4 ${item.readAt === null ? 'bg-(--color-surface-raised)' : ''}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">{item.title}</p>
                  <p className="mt-1 text-sm text-(--color-ink-muted)">{item.body}</p>
                  <p className="mt-2 text-[11px] text-(--color-ink-muted)">{new Date(item.createdAt).toLocaleString()}</p>
                  {item.pushState ? <p className="mt-1 text-[11px] text-(--color-ink-muted)">Push delivery: {item.pushState.replaceAll('_', ' ')}{item.pushErrorSummary ? ` · ${item.pushErrorSummary}` : ''}</p> : null}
                </div>
                {item.readAt === null ? <button type="button" onClick={() => void markRead(item)} className="min-h-9 shrink-0 rounded-lg border border-(--color-border-subtle) px-3 text-xs">Mark read</button> : <span className="shrink-0 text-[11px] text-(--color-ink-muted)">Read</span>}
              </div>
              <Link to={item.deepLink} className="mt-3 inline-block text-xs font-medium underline">
                {item.deepLink === `/items/${item.itemId}` ? 'View price monitoring' : 'Open original event and strategy'}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {nextCursor ? <button type="button" onClick={() => void refresh(nextCursor, true)} className="mt-5 min-h-11 rounded-xl border border-(--color-border-subtle) px-4 text-sm">Load older notifications</button> : null}
    </main>
  );
}
