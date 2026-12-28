import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import type { EmailPreference } from '../api/types';

export function EmailSettingsPage() {
  const [preference, setPreference] = useState<EmailPreference | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.emailPreference().then(setPreference).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not load email preferences'));
  }, []);

  async function change(enabled: boolean) {
    if (!preference) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.setEmailPreference(enabled);
      setPreference({ ...preference, enabled: result.enabled });
      setMessage(enabled
        ? 'Reminder email is enabled.'
        : `Reminder email is disabled. ${result.inFlight ? `${result.inFlight} message(s) already being sent may still finish.` : 'No message was in flight.'}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update email preferences');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-xl space-y-5 px-5 py-8">
      <header className="flex items-center gap-3">
        <Link to="/" className="text-sm text-(--color-ink-muted)">←</Link>
        <h1 className="text-lg font-semibold">Reminder email</h1>
      </header>
      {preference ? (
        <section className="space-y-4 rounded-xl border border-(--color-border-subtle) p-4">
          <p className="text-sm">Account email: <span className="font-medium">{preference.email}</span></p>
          <p className="text-xs text-(--color-ink-muted)">Verification: {preference.emailVerified ? 'verified' : 'not verified'}</p>
          <label className="flex items-center gap-3 text-sm">
            <input
              data-testid="email-reminders-enabled"
              type="checkbox"
              checked={preference.enabled}
              disabled={busy || (!preference.emailVerified && !preference.enabled)}
              onChange={(event) => void change(event.target.checked)}
            />
            Send email when a strategy review is due
          </label>
          {!preference.emailVerified ? <p className="text-xs text-(--color-ink-muted)">Verify this address by signing in through its magic link before enabling reminder email.</p> : null}
        </section>
      ) : !error ? <p className="text-sm text-(--color-ink-muted)">Loading…</p> : null}
      {message ? <p role="status" className="text-xs text-green-700 dark:text-green-400">{message}</p> : null}
      {error ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
    </main>
  );
}
