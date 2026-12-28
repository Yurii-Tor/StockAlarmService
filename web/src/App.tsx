import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useNavigate } from 'react-router';
import { api, ApiError, clearAuthReturnPath, consumeAuthErrorFromLocation } from './api/client';
import type { Me } from './api/types';
import { Login } from './routes/Login';
import { Dashboard } from './routes/Dashboard';
import { AddInvestment } from './routes/AddInvestment';
import { ItemDetail } from './routes/ItemDetail';
import { ReviewEventPage } from './routes/ReviewEventPage';
import { EmailSettingsPage } from './routes/EmailSettingsPage';
import { PriceEventPage } from './routes/PriceEventPage';
import { NotificationsPage } from './routes/NotificationsPage';
import { NotificationSettingsPage } from './routes/NotificationSettingsPage';
import { PwaUpdatePrompt } from './components/PwaUpdatePrompt';
import { detachCurrentPushBinding, resumePushBinding } from './push/onesignal';
import { restoreFormStateAfterUpdate } from './pwa/updates';

/**
 * Session gate.
 *
 * The session is an HttpOnly cookie the page cannot read, so "am I signed in"
 * is answered by asking the server rather than by inspecting storage
 * (ADR-0004). A 401 is the signed-out state; other check failures keep private
 * content hidden and offer a retry.
 */
export function App() {
  return (
    <BrowserRouter>
      <SessionGate />
    </BrowserRouter>
  );
}

function SessionGate() {
  const navigate = useNavigate();
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'signed-out' | 'restore-error'>('loading');
  const currentMe = useRef<Me | null>(null);
  const lastAuthenticatedUserId = useRef<string | null>(null);
  const sessionCheck = useRef(0);
  const navigateRef = useRef(navigate);

  useLayoutEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  const verifySession = useCallback(async () => {
    const attempt = ++sessionCheck.current;
    setState('loading');

    try {
      const value = await api.me();
      if (attempt !== sessionCheck.current) return;

      const previousUserId = lastAuthenticatedUserId.current;
      clearAuthReturnPath();
      currentMe.current = value;
      lastAuthenticatedUserId.current = value.user.id;
      setMe(value);
      setState('ready');

      if (previousUserId && previousUserId !== value.user.id) {
        // A cached document can belong to a different account than the
        // current browser cookie. Reset route-local state before showing it.
        navigateRef.current('/', { replace: true });
      }
    } catch (err: unknown) {
      if (attempt !== sessionCheck.current) return;

      if (err instanceof ApiError && err.status === 401) {
        currentMe.current = null;
        setMe(null);
        setState('signed-out');
        return;
      }

      console.error('Session check failed', err);
      setState('restore-error');
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const gateBeforePageHide = () => {
      if (currentMe.current) root.setAttribute('data-session-restore', 'pending');
    };
    const verifyAfterPageRestore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // Set the CSS gate synchronously, then replace the cached identity with
      // the authoritative session before private UI is made visible again.
      root.setAttribute('data-session-restore', 'pending');
      void verifySession();
    };

    window.addEventListener('pagehide', gateBeforePageHide);
    window.addEventListener('pageshow', verifyAfterPageRestore);
    void verifySession();

    return () => {
      sessionCheck.current += 1;
      window.removeEventListener('pagehide', gateBeforePageHide);
      window.removeEventListener('pageshow', verifyAfterPageRestore);
      root.removeAttribute('data-session-restore');
    };
  }, [verifySession]);

  useLayoutEffect(() => {
    if (state !== 'loading') document.documentElement.removeAttribute('data-session-restore');
  }, [state]);

  const onSignedOut = () => {
    // Invalidate any in-flight session check so it cannot restore stale auth.
    sessionCheck.current += 1;
    currentMe.current = null;
    setMe(null);
    setState('signed-out');
  };

  return (
    <>
      {state === 'loading' ? (
        <div className="flex min-h-dvh items-center justify-center text-sm text-(--color-ink-muted)">
          Checking session…
        </div>
      ) : state === 'restore-error' ? (
        <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-4 px-5 text-center">
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            We couldn’t verify your session, so account content is hidden. Check your connection and retry.
          </p>
          <button
            type="button"
            onClick={() => void verifySession()}
            className="min-h-11 rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            Retry session check
          </button>
        </main>
      ) : state === 'signed-out' || !me ? (
        <Login />
      ) : (
        <AuthenticatedApp
          key={me.user.id}
          me={me}
          onSignedOut={onSignedOut}
        />
      )}
    </>
  );
}

function AuthenticatedApp({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const signOutPending = useRef(false);

  useEffect(() => {
    consumeAuthErrorFromLocation();
    resumePushBinding();
    restoreFormStateAfterUpdate(me.user.id);
  }, [me.user.id]);

  async function signOut() {
    if (signOutPending.current) return;
    signOutPending.current = true;
    setSigningOut(true);
    setSignOutError(null);

    try {
      try { await detachCurrentPushBinding(); } catch { /* the session revocation below remains authoritative */ }
      // Server sign-out remains authoritative even if the optional push API is
      // unavailable. Dispatcher targeting also requires a live auth session.
      await api.signOut();
      onSignedOut();
      navigate('/login', { replace: true });
    } catch (error) {
      // An expired session is already signed out at the server boundary.
      if (error instanceof ApiError && error.status === 401) {
        onSignedOut();
        navigate('/login', { replace: true });
        return;
      }
      resumePushBinding();
      setSignOutError('Could not confirm sign-out. Check your connection and try again.');
      signOutPending.current = false;
      setSigningOut(false);
    }
  }

  return (
    <>
      <header
        data-testid="authenticated-header"
        aria-busy={signingOut}
        className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-3"
        style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}
      >
        <span className="min-w-0 flex-1 truncate text-xs text-(--color-ink-muted)" data-testid="account-email">
          {me.user.email}
        </span>
        <nav className="flex items-center gap-3 text-xs">
          <Link to="/notifications" className="min-h-9 inline-flex items-center underline">Notifications</Link>
          <Link to="/settings/notifications" className="min-h-9 inline-flex items-center underline">Push settings</Link>
        </nav>
        <button
          type="button"
          data-testid="sign-out"
          disabled={signingOut}
          onClick={() => void signOut()}
          className="min-h-11 shrink-0 rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-2 text-sm font-medium disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
        >
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </header>
      {signOutError ? (
        <p role="alert" className="mx-auto max-w-6xl px-5 pb-3 text-sm text-red-600 dark:text-red-400">
          {signOutError}
        </p>
      ) : null}
      <PwaUpdatePrompt userId={me.user.id} />
      <Routes>
        <Route path="/" element={<Dashboard me={me} />} />
        <Route path="/add" element={<AddInvestment />} />
        <Route path="/items/:id" element={<ItemDetail />} />
        <Route path="/reviews/:id" element={<ReviewEventPage />} />
        <Route path="/price-events/:id" element={<PriceEventPage />} />
        <Route path="/settings/email" element={<EmailSettingsPage />} />
        <Route path="/notifications" element={<NotificationsPage />} />
        <Route path="/settings/notifications" element={<NotificationSettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
}
