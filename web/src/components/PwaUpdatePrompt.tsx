import { useEffect, useRef, useState } from 'react';
import { saveFormStateForUpdate } from '../pwa/updates';

export function PwaUpdatePrompt({ userId }: { userId: string }) {
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);
  const [available, setAvailable] = useState(false);
  const [error, setError] = useState(false);
  const updating = useRef(false);

  useEffect(() => {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
    let active = true;
    let currentRegistration: ServiceWorkerRegistration | null = null;
    const onControllerChange = () => {
      if (updating.current) window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);

    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((value) => {
      if (!active) return;
      currentRegistration = value;
      setRegistration(value);
      if (value.waiting && navigator.serviceWorker.controller) setAvailable(true);
      value.addEventListener('updatefound', () => {
        const installing = value.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) setAvailable(true);
        });
      });
      void value.update().catch(() => undefined);
    }).catch(() => { if (active) setError(true); });

    return () => {
      active = false;
      void currentRegistration;
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
    };
  }, []);

  function applyUpdate() {
    const waiting = registration?.waiting;
    if (!waiting) {
      setError(true);
      return;
    }
    saveFormStateForUpdate(userId);
    updating.current = true;
    waiting.postMessage('STOCKALARM_SKIP_WAITING');
  }

  if (!available && !error) return null;
  return (
    <aside className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 pb-2" role="status">
      {available ? <p className="text-xs text-(--color-ink-muted)">A StockAlarm update is ready. Updating reloads the app and restores visible form fields.</p> : <p className="text-xs text-(--color-ink-muted)">StockAlarm could not check for an update. The current app remains available.</p>}
      {available ? <button type="button" onClick={applyUpdate} className="min-h-9 rounded-lg border border-(--color-border-subtle) px-3 text-xs font-medium">Install update and reload</button> : null}
      {available ? <button type="button" onClick={() => setAvailable(false)} className="min-h-9 px-2 text-xs underline">Later</button> : null}
    </aside>
  );
}
