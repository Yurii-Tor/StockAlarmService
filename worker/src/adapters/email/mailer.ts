/**
 * Outbound email.
 *
 * Phase 1 needs this only for magic-link sign-in. Phase 7 builds the full
 * NotificationChannel abstraction (spec §H.2) on top of the same Resend
 * transport; this port is deliberately narrow until then.
 *
 * Workers cannot open SMTP sockets, so the transport is an HTTP API (ADR-0006).
 */

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  readonly name: string;
  send(message: EmailMessage, options?: MailSendOptions): Promise<MailResult>;
}

export interface MailSendOptions {
  idempotencyKey?: string;
  attempt?: number;
}

export interface MailResult {
  provider: string;
  providerMessageId: string | null;
}

export class MailerError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly uncertain: boolean,
  ) {
    super(code);
  }
}

/**
 * Development fallback. Writes the message to the log instead of sending.
 *
 * This exists so sign-in works locally with no API key, and it is chosen
 * ONLY when RESEND_API_KEY is absent -- never as a silent fallback when a
 * real send fails, which would hide a broken login flow.
 */
export class ConsoleMailer implements Mailer {
  readonly name = 'console';

  async send(): Promise<MailResult> {
    // Do not log recipients, magic-link tokens, reminder URLs, or strategy text.
    console.log(JSON.stringify({ event: 'email_captured_locally' }));
    return { provider: 'console', providerMessageId: null };
  }
}

export class ResendMailer implements Mailer {
  readonly name = 'resend';

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(message: EmailMessage, options: MailSendOptions = {}): Promise<MailResult> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      'content-type': 'application/json',
    };
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

    let response: Response;
    try {
      response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      });
    } catch {
      throw new MailerError('network_error', true, true);
    }

    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { name?: string } | null;
      const code = payload?.name === 'invalid_idempotent_request'
        ? 'idempotency_payload_mismatch'
        : payload?.name === 'concurrent_idempotent_requests'
          ? 'idempotency_request_in_progress'
          : `resend_http_${response.status}`;
      const retryable = response.status === 429 || response.status >= 500 || code === 'idempotency_request_in_progress';
      throw new MailerError(code, retryable, false);
    }

    const payload = await response.json().catch(() => null) as { id?: string } | null;
    return { provider: 'resend', providerMessageId: payload?.id ?? null };
  }
}

/** Deterministic transport for workerd retry tests; never makes a network call. */
export class FakeMailer implements Mailer {
  readonly name = 'fake';

  constructor(private readonly failAttempts: number) {}

  async send(_message: EmailMessage, options: MailSendOptions = {}): Promise<MailResult> {
    const attempt = options.attempt ?? 0;
    if (attempt > 0 && attempt <= this.failAttempts) {
      throw new MailerError('fake_temporary_failure', true, true);
    }
    return {
      provider: 'fake',
      providerMessageId: options.idempotencyKey ? `fake-${options.idempotencyKey}` : null,
    };
  }
}

/**
 * Selects the mail transport.
 *
 * `auto` (the default) uses Resend when a key is present and the console
 * otherwise. `console` forces the log-only transport, which is what tests
 * pin: without it, adding a real key to .dev.vars makes the suite send
 * actual email through a live provider. That is not hypothetical -- it was
 * observed, and it broke the auth tests when Resend rejected the send.
 */
export function createMailer(env: {
  EMAIL_TRANSPORT?: string;
  EMAIL_FAKE_FAIL_ATTEMPTS?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
}): Mailer {
  const transport = env.EMAIL_TRANSPORT ?? 'auto';

  if (transport === 'console') return new ConsoleMailer();

  if (transport === 'fake') {
    const parsed = Number(env.EMAIL_FAKE_FAIL_ATTEMPTS ?? 0);
    const failAttempts = Number.isFinite(parsed) ? Math.max(0, Math.min(parsed, 10)) : 0;
    return new FakeMailer(failAttempts);
  }

  if (transport === 'resend' && !env.RESEND_API_KEY) {
    // Explicitly asking for Resend without a key is a misconfiguration, not
    // a reason to silently downgrade to logging links nobody will read.
    throw new Error(
      'EMAIL_TRANSPORT=resend but RESEND_API_KEY is not set. Set the secret, or use "console".',
    );
  }

  if (env.RESEND_API_KEY) {
    return new ResendMailer(
      env.RESEND_API_KEY,
      env.EMAIL_FROM ?? 'StockAlarm <noreply@stockalarm.torproduction.com>',
    );
  }

  return new ConsoleMailer();
}
