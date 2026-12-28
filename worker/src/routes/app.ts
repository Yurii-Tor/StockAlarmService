import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { createDb, schema, type Database } from '../adapters/db/client';
import { createMailer } from '../adapters/email/mailer';
import {
  consumeCapturedEmailSignInMessagesForTest,
  consumeCapturedMagicLinkUrlForTest,
  createAuth,
  describeAuthMethods,
  handleAuthRequest,
} from '../adapters/auth';
import { SystemClock } from '../adapters/time/system-clock';
import { instruments } from './instruments';
import { investmentItems } from './investment-items';
import { admin } from './admin';
import { reviews } from './reviews';
import { push } from './push';
import type { AppContext } from './context';
import { problem } from './context';

export const api = new Hono<AppContext>();

/** Per-request wiring. D1 and KV bindings are per-invocation, not global. */
api.use('*', async (c, next) => {
  const db = createDb(c.env.DB);
  const mailer = createMailer(c.env);
  c.set('db', db);
  c.set('mailer', mailer);
  c.set('clock', new SystemClock());
  c.set('auth', createAuth(db, c.env, mailer, c.env.DB));
  await next();
  c.header('cache-control', 'no-store');
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

api.get('/health/live', (c) => c.json({ status: 'live' }));

api.get('/health/ready', async (c) => {
  /**
   * Reminder correctness depends on the runtime's time-zone data. A stale
   * tzdata makes reminders fire an hour off with NO error raised, so it is
   * checked here and reviewed quarterly (ADR-0003, docs/04-operations.md §6).
   *
   * Australia/Lord_Howe is the probe on purpose: its 30-minute DST offset is
   * the case that breaks naive implementations.
   */
  const timeZoneDataOk = (() => {
    try {
      const fmt = new Intl.DateTimeFormat('en', {
        timeZone: 'Australia/Lord_Howe',
        timeZoneName: 'longOffset',
      });
      return fmt.format(0).length > 0;
    } catch {
      return false;
    }
  })();

  const database = await (async (): Promise<'ok' | 'unavailable'> => {
    try {
      await c.env.DB.prepare('select 1').first();
      return 'ok';
    } catch {
      return 'unavailable';
    }
  })();

  const schemaVersion = await (async (): Promise<number | null> => {
    try {
      const row = await c.env.DB.prepare(
        `select count(*) as c from sqlite_master where type = 'table'`,
      ).first<{ c: number }>();
      return row?.c ?? null;
    } catch {
      return null;
    }
  })();

  const ready = timeZoneDataOk && database === 'ok';

  return c.json(
    {
      status: ready ? 'ready' : 'degraded',
      checks: { database, timeZoneDataOk, tableCount: schemaVersion },
      marketDataProvider: c.env.MARKET_DATA_PROVIDER,
      auth: {
        ...describeAuthMethods(c.env, c.get('mailer')),
        /**
         * The origin auth actually resolved for THIS request. Diagnostic,
         * because it decides both where magic links point and whether session
         * cookies are marked Secure -- and a Secure cookie issued over http
         * is dropped by browsers with no error anywhere.
         */
        baseUrl: c.env.APP_BASE_URL,
        /**
         * False here means browsers will drop the session cookie, because a
         * `Secure` cookie cannot be set over http. Surfaced rather than left
         * to be discovered as "sign-in does nothing".
         */
        cookiesWillWork:
          c.env.APP_BASE_URL.startsWith('https://') || c.env.APP_BASE_URL.includes('127.0.0.1') || c.env.APP_BASE_URL.includes('localhost'),
      },
    },
    ready ? 200 : 503,
  );
});

// ---------------------------------------------------------------------------
// Auth (Better Auth owns everything under /auth)
// ---------------------------------------------------------------------------

function safeCallbackURL(value: unknown, baseURL: string): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return null;
  }
  try {
    const base = new URL(baseURL);
    const target = new URL(value, base);
    if (target.origin !== base.origin) return null;
    return target.pathname + target.search + target.hash;
  } catch {
    return null;
  }
}

api.get('/auth/methods', (c) => c.json(describeAuthMethods(c.env, c.get('mailer'))));

api.on(['GET', 'POST'], '/auth/*', async (c) => {
  const path = new URL(c.req.url).pathname;
  const auth = c.get('auth');
  if (c.req.method === 'POST' &&
      (path.endsWith('/auth/sign-in/magic-link') ||
       path.endsWith('/auth/sign-in/social') ||
       path.endsWith('/auth/email-sign-in/request'))) {
    const body = await c.req.raw.clone().json().catch(() => null) as Record<string, unknown> | null;
    if (body) {
      const normalizedBody = { ...body };
      let changed = false;
      for (const field of ['callbackURL', 'errorCallbackURL'] as const) {
        if (!Object.hasOwn(body, field)) continue;
        const callbackURL = safeCallbackURL(body[field], c.env.APP_BASE_URL);
        if (!callbackURL) {
          return c.json({ message: `A same-origin path is required for ${field}.` }, 422);
        }
        normalizedBody[field] = callbackURL;
        changed = true;
      }
      if (changed) {
        const headers = new Headers(c.req.raw.headers);
        headers.set('content-type', 'application/json');
        const request = new Request(c.req.raw, {
          headers,
          body: JSON.stringify(normalizedBody),
        });
        return handleAuthRequest(auth, request);
      }
    }
  }
  return handleAuthRequest(auth, c.req.raw);
});

api.post('/__test/dispatcher/:action', async (c) => {
  if (c.env.DISPATCHER_TEST_MODE !== 'true' || !c.env.ADMIN_TOKEN ||
      c.req.header('authorization') !== `Bearer ${c.env.ADMIN_TOKEN}`) {
    return problem(c, 404, 'Not Found', 'No such route.');
  }
  const id = c.env.DISPATCHER.idFromName('stockalarm-personal-scheduler-v1');
  const stub = c.env.DISPATCHER.get(id);
  const body = await c.req.raw.clone().arrayBuffer();
  return stub.fetch(new Request(`https://dispatcher.internal/__test/${c.req.param('action')}`, {
    method: 'POST',
    headers: { authorization: c.req.header('authorization') ?? '', 'content-type': c.req.header('content-type') ?? 'application/json' },
    body,
  }));
});

api.post('/__test/magic-link/consume', (c) => {
  if (c.env.DISPATCHER_TEST_MODE !== 'true' || !c.env.ADMIN_TOKEN ||
      c.req.header('authorization') !== `Bearer ${c.env.ADMIN_TOKEN}`) {
    return problem(c, 404, 'Not Found', 'No such route.');
  }
  const url = consumeCapturedMagicLinkUrlForTest();
  if (!url) return problem(c, 404, 'Not Found', 'No captured magic link.');
  return c.json({ url }, 200, { 'cache-control': 'no-store' });
});

api.post('/__test/email-sign-in/consume', (c) => {
  if (c.env.DISPATCHER_TEST_MODE !== 'true' || !c.env.ADMIN_TOKEN ||
      c.req.header('authorization') !== `Bearer ${c.env.ADMIN_TOKEN}`) {
    return problem(c, 404, 'Not Found', 'No such route.');
  }
  return c.json(
    { messages: consumeCapturedEmailSignInMessagesForTest() },
    200,
    { 'cache-control': 'no-store' },
  );
});

// ---------------------------------------------------------------------------
// Current user
// ---------------------------------------------------------------------------

/**
 * Ensures a settings row exists for a user (spec §F.1).
 *
 * Created lazily on first authenticated read rather than in the sign-up path,
 * so accounts created through any provider -- or restored from an export --
 * converge on the same defaults.
 */
async function ensureUserSettings(db: Database, userId: string, now: number) {
  const existing = await db
    .select({ userId: schema.userSettings.userId })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);

  if (existing.length > 0) return;

  await db.insert(schema.userSettings).values({
    userId,
    // Defaults for every other column live in the schema, so there is one
    // definition of "default" rather than two that can drift.
    createdAt: now,
    updatedAt: now,
  });
}

api.get('/me', async (c) => {
  const session = await c.get('auth').api.getSession({
    headers: c.req.raw.headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });

  if (!session?.user) {
    return c.json(
      {
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail: 'Sign in to access this resource.',
      },
      401,
      { 'content-type': 'application/problem+json' },
    );
  }

  const db = c.get('db');
  await ensureUserSettings(db, session.user.id, Date.now());

  const [settings] = await db
    .select()
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, session.user.id))
    .limit(1);

  return c.json({
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name ?? null,
    },
    settings: settings
      ? {
          defaultTimezone: settings.defaultTimezone,
          defaultNewItemStatus: settings.defaultNewItemStatus,
          // Parsed for the client, but note these are the ACCOUNT defaults.
          // A reminder's own `channels` is three-state and overrides them
          // (ADR-0007); it is never merged with these here.
          defaultReviewChannels: JSON.parse(settings.defaultReviewChannels) as string[],
          defaultPriceAlertChannels: JSON.parse(settings.defaultPriceAlertChannels) as string[],
          defaultPreReviewChannels: JSON.parse(settings.defaultPreReviewChannels) as string[],
          prefillEntryPriceFromLatestQuote: settings.prefillEntryPriceFromLatestQuote,
          lockScreenPrivacy: settings.lockScreenPrivacy,
          quietHours: {
            enabled: settings.quietHoursEnabled,
            startLocalTime: settings.quietHoursStart,
            endLocalTime: settings.quietHoursEnd,
            applyToEmail: settings.quietHoursApplyToEmail,
          },
          overdueDigestMode: settings.overdueDigestMode,
        }
      : null,
  });
});

// ---------------------------------------------------------------------------
// Instruments (§G.1) and the prefilled draft (§G.2)
// ---------------------------------------------------------------------------

api.route('/', instruments);
api.route('/', investmentItems);
api.route('/', reviews);
api.route('/push', push);
api.route('/', admin);

// ---------------------------------------------------------------------------
// Fallback
// ---------------------------------------------------------------------------

api.all('*', (c) =>
  c.json(
    { type: 'about:blank', title: 'Not Found', status: 404 },
    404,
    { 'content-type': 'application/problem+json' },
  ),
);
