import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import {
  currentSubscriptionId,
  clearPushDisabled,
  detachCurrentInstallation,
  isPushDisabled,
  markPushDisabled,
  optInFromUserGesture,
  optOutCurrentSubscription,
  prepareOneSignal,
  registerPushBinding,
  setPushSessionGeneration,
} from '../push/onesignal';

type PushState = 'loading' | 'unavailable' | 'unsupported' | 'install-required' | 'setup-error' | 'disable-error' | 'default' | 'dismissed' | 'denied' | 'subscribed' | 'disabled' | 'working';

function isInstalledIos(): { isIos: boolean; installed: boolean } {
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return { isIos: ios, installed };
}

function currentPlatform(): string {
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios_web';
  return /Android/i.test(navigator.userAgent) ? 'android_web' : 'desktop_web';
}

export function NotificationSettingsPage() {
  const [state, setState] = useState<PushState>('loading');
  const [message, setMessage] = useState<string | null>(null);
  const [otherDeviceCount, setOtherDeviceCount] = useState<number | null>(null);
  const [retryGeneration, setRetryGeneration] = useState(0);

  useEffect(() => {
    let current = true;
    async function load() {
      const { isIos, installed } = isInstalledIos();
      if (isIos && !installed) {
        if (current) setState('install-required');
        return;
      }
      if (typeof navigator.serviceWorker === 'undefined' ||
          typeof window.PushManager === 'undefined' || typeof window.Notification === 'undefined') {
        if (current) setState('unsupported');
        return;
      }
      try {
        const config = await api.pushConfig();
        if (!current) return;
        setPushSessionGeneration(config.sessionGeneration);
        if (!config.available || !config.appId) {
          setState('unavailable');
          return;
        }
        await prepareOneSignal(config.appId);
        if (!current) return;
        const permission = Notification.permission;
        if (permission === 'denied') {
          try { await detachCurrentInstallation(); } catch { /* status remains denied */ }
          setState('denied');
          return;
        }
        if (isPushDisabled()) {
          setState('disabled');
          setMessage('Push is detached from this account on this installation. Enable it here to register again.');
          return;
        }
        const id = currentSubscriptionId();
        if (permission === 'granted' && id) {
          await registerPushBinding(id, currentPlatform());
          if (current) setState('subscribed');
        } else if (permission === 'granted') {
          setState('default');
          setMessage('Permission is allowed, but this installation has no active push subscription yet. Tap Enable push to finish setup.');
        } else {
          setState('default');
        }
      } catch (error) {
        if (current) {
          setState('setup-error');
          setMessage(error instanceof Error ? error.message : 'Push setup could not be loaded. Check your connection and retry.');
        }
      }
      try {
        const devices = await api.pushSubscriptions();
        if (current) setOtherDeviceCount(devices.subscriptions.length);
      } catch { /* this count is optional */ }
    }
    void load();
    return () => { current = false; };
  }, [retryGeneration]);

  async function enablePush() {
    setMessage(null);
    setState('working');
    clearPushDisabled();
    try {
      // This call occurs synchronously inside the click handler before the
      // first await, so the platform permission prompt retains the gesture.
      const permissionRequest = optInFromUserGesture();
      await permissionRequest;
      if (Notification.permission === 'denied') {
        setState('denied');
        return;
      }
      if (Notification.permission !== 'granted') {
        setState('dismissed');
        setMessage('No permission choice was made. You can try again from this button when ready.');
        return;
      }
      const id = currentSubscriptionId();
      if (!id) throw new Error('Permission was granted, but OneSignal has not created a subscription yet. Try again after reconnecting.');
      await registerPushBinding(id, currentPlatform());
      setState('subscribed');
      setMessage('This installation is registered. Push channel selections can now reach it.');
    } catch (error) {
      setState('setup-error');
      setMessage(error instanceof Error ? error.message : 'Push could not be enabled. Check your connection and retry.');
    }
  }

  async function disablePush() {
    setState('working');
    setMessage(null);
    let localError: unknown = null;
    try {
      await detachCurrentInstallation();
      markPushDisabled();
      let optOutTimedOut = false;
      let timeout = 0;
      try {
        await Promise.race([
          optOutCurrentSubscription(),
          new Promise<void>((resolve) => { timeout = window.setTimeout(() => { optOutTimedOut = true; resolve(); }, 1_500); }),
        ]);
      } catch (error) { localError = error; }
      finally { window.clearTimeout(timeout); }
      if (optOutTimedOut) localError = new Error('OneSignal opt-out timed out.');
      setState('disabled');
      setMessage(localError
        ? 'The server detached this installation, so StockAlarm will stop targeting it. OneSignal did not confirm local opt-out; enable push here only when you want to register it again.'
        : 'Push is disabled on this installation. Other devices remain enabled.');
    } catch (error) {
      setState('disable-error');
      setMessage(error instanceof Error ? `Could not detach this installation from your account: ${error.message}` : 'Could not detach this installation from your account. Retry while online.');
    }
  }

  return (
    <main className="mx-auto max-w-2xl px-5 py-8">
      <Link to="/" className="text-xs underline">Back to portfolio</Link>
      <h1 className="mt-5 text-xl font-semibold">Notifications</h1>
      <p className="mt-2 text-sm text-(--color-ink-muted)">An in-app record is saved inside StockAlarm. Push is an operating-system notification for an installation that you enable.</p>

      <section className="mt-6 space-y-3 rounded-xl border border-(--color-border-subtle) p-4">
        <h2 className="text-sm font-semibold">Push on this installation</h2>
        {state === 'loading' || state === 'working' ? <p role="status" className="text-sm text-(--color-ink-muted)">{state === 'loading' ? 'Checking push support…' : 'Updating this installation…'}</p> : null}
        {state === 'unavailable' ? <p className="text-sm text-(--color-ink-muted)">Push delivery is not configured for this deployment yet. The in-app notification list is still available.</p> : null}
        {state === 'unsupported' ? <p className="text-sm text-(--color-ink-muted)">This browser does not support the service worker and push features StockAlarm needs. You can still use the in-app notification list.</p> : null}
        {state === 'install-required' ? (
          <div className="space-y-2 text-sm text-(--color-ink-muted)">
            <img src="/apple-touch-icon.png" alt="StockAlarm bell and price-line app icon" width="72" height="72" className="h-18 w-18 rounded-xl" />
            <p>On iPhone or iPad, push works from the Home Screen web app. Open StockAlarm in Safari, tap Share, choose Add to Home Screen, turn on Open as Web App, then tap Add. Launch StockAlarm from its Home Screen icon and return here.</p>
            <a href="https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/27/ios/27" target="_blank" rel="noreferrer" className="underline">Apple’s current installation steps</a>
          </div>
        ) : null}
        {state === 'denied' ? <p className="text-sm text-(--color-ink-muted)">Notifications are blocked for this web app. On iPhone, open Settings → Notifications → StockAlarm and enable Allow Notifications. Permission is controlled by iOS; StockAlarm will not keep prompting.</p> : null}
        {state === 'default' || state === 'dismissed' ? (
          <button type="button" onClick={() => void enablePush()} className="min-h-11 rounded-xl bg-(--color-accent) px-4 py-2 text-sm font-semibold text-white">
            {state === 'dismissed' ? 'Try enabling push again' : 'Enable push on this installation'}
          </button>
        ) : null}
        {state === 'setup-error' ? <button type="button" onClick={() => { setMessage(null); setState('loading'); setRetryGeneration((value) => value + 1); }} className="min-h-11 rounded-xl bg-(--color-accent) px-4 py-2 text-sm font-semibold text-white">Retry push setup</button> : null}
        {state === 'disable-error' ? <button type="button" onClick={() => void disablePush()} className="min-h-11 rounded-xl border border-(--color-border-subtle) px-4 py-2 text-sm font-medium">Retry disabling push</button> : null}
        {state === 'subscribed' ? (
          <div className="space-y-3">
            <p role="status" className="text-sm">Push is enabled on this installation.</p>
            <button type="button" onClick={() => void disablePush()} className="min-h-11 rounded-xl border border-(--color-border-subtle) px-4 py-2 text-sm font-medium">Disable push on this installation</button>
          </div>
        ) : null}
        {state === 'disabled' ? <button type="button" onClick={() => void enablePush()} className="min-h-11 rounded-xl bg-(--color-accent) px-4 py-2 text-sm font-semibold text-white">Enable push again</button> : null}
        {message ? <p role="status" className="text-sm text-(--color-ink-muted)">{message}</p> : null}
        {otherDeviceCount !== null ? <p className="text-xs text-(--color-ink-muted)">{otherDeviceCount} active installation{otherDeviceCount === 1 ? '' : 's'} are registered for this account.</p> : null}
        <p className="text-xs text-(--color-ink-muted)">Push setup is separate from choosing Push in an individual review reminder or price condition. iPhone requires iOS/iPadOS 16.4 or later and a Home Screen installation.</p>
      </section>
    </main>
  );
}
