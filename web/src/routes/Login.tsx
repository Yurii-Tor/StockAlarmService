import { useEffect, useRef, useState } from 'react';
import {
  api,
  authReturnPathForCurrentLocation,
  consumeAuthErrorFromLocation,
  rememberAuthReturnPath,
  safeAuthReturnPath,
} from '../api/client';
import type { AuthMethods } from '../api/types';

type LoginStep = 'email' | 'code';

/** Email code stays in this window; the same message also offers a link for other contexts. */
export function Login() {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<LoginStep>('email');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [methods, setMethods] = useState<AuthMethods | null>(null);
  const [authRecovery, setAuthRecovery] = useState<string | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const signInPending = useRef(false);

  const resendWaitSeconds = resendAvailableAt === null
    ? 0
    : Math.max(0, Math.ceil((resendAvailableAt - clockNow) / 1000));

  useEffect(() => {
    if (resendAvailableAt === null) return;

    let timer: number | undefined;
    const update = () => {
      const now = Date.now();
      setClockNow(now);
      if (now < resendAvailableAt) {
        timer = window.setTimeout(update, Math.min(1000, resendAvailableAt - now));
      }
    };
    update();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [resendAvailableAt]);

  useEffect(() => {
    const reason = consumeAuthErrorFromLocation();
    if (!reason) return;

    setAuthRecovery(reason === 'state_mismatch'
      ? 'This sign-in attempt could not be verified. Start a fresh sign-in in this browser.'
      : 'Sign-in did not complete. Start a fresh attempt below.');
  }, []);

  useEffect(() => {
    api.authMethods().then(setMethods).catch(() => setMethods(null));
  }, []);

  async function sendEmail(e?: React.FormEvent<HTMLFormElement>) {
    e?.preventDefault();
    if (signInPending.current) return;
    const waitSeconds = resendAvailableAt === null
      ? 0
      : Math.max(0, Math.ceil((resendAvailableAt - Date.now()) / 1000));
    if (waitSeconds > 0) {
      setNotice(`A new email can be requested in about ${waitSeconds} seconds. If you have a code for this address, you can try entering it.`);
      return;
    }
    signInPending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAuthRecovery(null);
    try {
      const callbackURL = authReturnPathForCurrentLocation();
      rememberAuthReturnPath(callbackURL);
      const result = await api.requestEmailSignIn(email.trim(), callbackURL);
      if (result.status === 'throttled') {
        const now = Date.now();
        setClockNow(now);
        setResendAvailableAt(now + result.retryAfterSeconds * 1000);
        setNotice(`No new email was sent. Try again in about ${result.retryAfterSeconds} seconds. If you have a code for this address, you can try entering it.`);
        return;
      }
      const now = Date.now();
      setClockNow(now);
      setResendAvailableAt(now + result.resendAfterSeconds * 1000);
      setEmail((current) => current.trim());
      setCode('');
      setStep('code');
      setNotice('The latest sign-in email has been sent. Enter its code here to stay in this app window; its link may open another browser on your phone.');
    } catch {
      setError('We could not send the email. Your address is still here; please try again after a short wait.');
    } finally {
      signInPending.current = false;
      setBusy(false);
    }
  }

  async function verifyCode(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (signInPending.current) return;
    signInPending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.verifyEmailSignInCode(email.trim(), code);
      window.location.assign(safeAuthReturnPath(result.redirectTo));
    } catch {
      setError('That code is incorrect, expired, or already used. Check the latest email or request another one.');
    } finally {
      signInPending.current = false;
      setBusy(false);
    }
  }

  async function continueWithGoogle() {
    if (signInPending.current) return;
    signInPending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAuthRecovery(null);
    let redirectStarted = false;
    try {
      const callbackURL = authReturnPathForCurrentLocation();
      rememberAuthReturnPath(callbackURL);
      const result = await api.signInWithGoogle(callbackURL);
      if (!result.url) throw new Error('Google sign-in is not available');
      window.location.assign(result.url);
      redirectStarted = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start Google sign-in');
    } finally {
      if (!redirectStarted) {
        signInPending.current = false;
        setBusy(false);
      }
    }
  }

  function enterExistingCode() {
    const normalizedEmail = email.trim();
    if (!normalizedEmail) return;
    setEmail(normalizedEmail);
    setCode('');
    setStep('code');
    setError(null);
    setNotice('Enter a code you already received for this email. This choice does not send a new email or confirm that a code is still valid.');
  }

  function changeEmail() {
    setStep('email');
    setCode('');
    setError(null);
    setNotice(null);
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-5 py-10">
      <h1 className="text-2xl font-semibold">StockAlarm</h1>
      <p className="mt-1 mb-8 text-sm text-(--color-ink-muted)">
        Record why you bought something, and be reminded to revisit it.
      </p>

      {authRecovery ? (
        <p role="alert" data-testid="auth-recovery" className="mb-4 rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) p-4 text-sm">
          {authRecovery}
        </p>
      ) : null}

      {methods?.magicLink.available === false ? (
        <p className="rounded-xl border border-(--color-border-subtle) p-4 text-sm text-(--color-ink-muted)">
          Email sign-in is currently unavailable.
        </p>
      ) : step === 'email' ? (
        <form onSubmit={(event) => void sendEmail(event)} className="space-y-3">
          <p className="text-sm text-(--color-ink-muted)">
            We’ll send one email with a six-digit code and an alternative sign-in link. Entering the code keeps you in this app window.
          </p>
          <label htmlFor="email" className="block text-sm font-medium">
            Email
          </label>
          <input
            id="email"
            data-testid="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="w-full rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-3 text-base outline-none focus:border-(--color-accent) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          />
          <button
            type="submit"
            data-testid="send-email-signin"
            disabled={busy || resendWaitSeconds > 0}
            className="min-h-11 w-full rounded-xl bg-(--color-accent) px-4 py-3 text-sm font-semibold text-white disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            {busy
              ? 'Sending…'
              : resendWaitSeconds > 0
                ? `Email available in ${resendWaitSeconds} seconds`
                : authRecovery
                  ? 'Send a new sign-in email'
                  : 'Send a sign-in code and link'}
          </button>
          {notice ? <p role="status" className="text-xs text-(--color-ink-muted)">{notice}</p> : null}
          {error ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
          <button
            type="button"
            data-testid="use-existing-email-code"
            disabled={busy || !email.trim()}
            onClick={enterExistingCode}
            className="min-h-11 w-full rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-3 text-sm font-medium disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            I already have a code
          </button>
        </form>
      ) : (
        <form onSubmit={(event) => void verifyCode(event)} className="space-y-3">
          <p data-testid="email-signin-code-sent" className="text-sm text-(--color-ink-muted)">
            Enter the six-digit code sent to <span className="font-medium text-(--color-ink)">{email}</span>.
            The code completes sign-in in this app window; the email link is an alternative.
          </p>
          {notice ? <p role="status" className="text-xs text-(--color-ink-muted)">{notice}</p> : null}
          <label htmlFor="sign-in-code" className="block text-sm font-medium">
            Six-digit sign-in code
          </label>
          <input
            id="sign-in-code"
            data-testid="email-signin-code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
            className="w-full rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-3 text-center text-xl tracking-[0.3em] outline-none focus:border-(--color-accent) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          />
          <button
            type="submit"
            data-testid="verify-email-signin-code"
            disabled={busy || code.length !== 6}
            className="min-h-11 w-full rounded-xl bg-(--color-accent) px-4 py-3 text-sm font-semibold text-white disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            {busy ? 'Verifying…' : 'Verify code and continue'}
          </button>
          <button
            type="button"
            data-testid="resend-email-signin"
            disabled={busy || resendWaitSeconds > 0}
            onClick={() => void sendEmail()}
            className="min-h-11 w-full rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-3 text-sm font-medium disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            {resendWaitSeconds > 0 ? `Resend available in ${resendWaitSeconds} seconds` : 'Resend sign-in email'}
          </button>
          <button
            type="button"
            data-testid="change-signin-email"
            disabled={busy}
            onClick={changeEmail}
            className="min-h-11 w-full rounded-xl px-4 py-3 text-sm font-medium text-(--color-ink-muted) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            Use a different email address
          </button>
          {error ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
        </form>
      )}

      {methods?.google.available ? (
        <>
          <div className="my-6 flex items-center gap-3 text-xs text-(--color-ink-muted)">
            <span className="h-px flex-1 bg-(--color-border-subtle)" />
            or
            <span className="h-px flex-1 bg-(--color-border-subtle)" />
          </div>
          <button
            type="button"
            data-testid="google-signin"
            disabled={busy}
            onClick={() => void continueWithGoogle()}
            className="min-h-11 w-full rounded-xl border border-(--color-border-subtle) bg-(--color-surface-raised) px-4 py-3 text-center text-sm font-medium disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
          >
            {authRecovery ? 'Try Google sign-in again' : 'Continue with Google'}
          </button>
        </>
      ) : null}
    </main>
  );
}
