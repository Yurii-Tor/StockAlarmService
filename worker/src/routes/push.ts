import { Hono } from 'hono';
import { z } from 'zod';
import { callDispatcher, DispatcherClientError } from '../adapters/durable-objects/dispatcher-client';
import type { AppContext } from './context';
import { problem, requireSession } from './context';

export const push = new Hono<AppContext>();

const subscriptionSchema = z.object({
  subscriptionId: z.string().uuid(),
  sessionGeneration: z.number().int().nonnegative(),
  platform: z.enum(['ios_web', 'android_web', 'desktop_web']).nullable().optional(),
  label: z.string().trim().max(80).nullable().optional(),
}).strict();

const INSTALLATION_COOKIE = 'stockalarm-push-installation';

function privateResponse<T>(value: T, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('cache-control', 'no-store');
  return Response.json(value, { status, headers: responseHeaders });
}

function readInstallationCookie(c: Parameters<typeof problem>[0]): string | null {
  const cookies = c.req.header('cookie') ?? '';
  for (const part of cookies.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== INSTALLATION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    return /^[a-f0-9]{64}$/i.test(value) ? value : null;
  }
  return null;
}

function createInstallationCookie(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

async function installationHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function installationCookieHeader(c: Parameters<typeof problem>[0], value: string): string {
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  return `${INSTALLATION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`;
}

async function ensureSessionGeneration(
  c: Parameters<typeof problem>[0],
  session: { user: { id: string }; session: { id: string } },
): Promise<number | null> {
  const now = Date.now();
  await c.env.DB.prepare(
    'INSERT INTO push_session_states(session_id, user_id, generation, updated_at) ' +
      'SELECT ?, ?, 0, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ? AND expires_at > ?) ' +
      'ON CONFLICT(session_id) DO NOTHING',
  ).bind(session.session.id, session.user.id, now, session.session.id, session.user.id, now).run();
  const state = await c.env.DB.prepare(
    'SELECT generation FROM push_session_states WHERE session_id = ? AND user_id = ?',
  ).bind(session.session.id, session.user.id).first<{ generation: number }>();
  return state?.generation ?? null;
}

function dispatcherProblem(c: Parameters<typeof problem>[0], error: unknown, detail: string): Response {
  if (error instanceof DispatcherClientError) {
    return problem(c, error.status === 404 ? 404 : 500, 'Scheduler Error', error.message);
  }
  return problem(c, 500, 'Scheduler Error', detail);
}

push.get('/config', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to configure push notifications.');
  const testOnlyPush = c.env.DISPATCHER_TEST_MODE === 'true';
  const available = Boolean(c.env.ONESIGNAL_APP_ID && c.env.ONESIGNAL_REST_API_KEY) || testOnlyPush;
  if (!available) return privateResponse({ available: false, appId: null, sessionGeneration: null });

  const sessionGeneration = await ensureSessionGeneration(c, session);
  if (sessionGeneration === null) return problem(c, 401, 'Unauthorized', 'The sign-in session has ended.');
  const cookie = readInstallationCookie(c) ?? createInstallationCookie();
  const headers = readInstallationCookie(c) ? undefined : { 'set-cookie': installationCookieHeader(c, cookie) };
  return privateResponse({
    available,
    appId: c.env.ONESIGNAL_APP_ID ?? (testOnlyPush ? 'test-only-onesignal-app' : null),
    sessionGeneration,
  }, 200, headers);
});

push.get('/subscriptions', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view registered devices.');
  const result = await c.env.DB.prepare(
    'SELECT b.provider_subscription_id AS subscriptionId, b.platform, b.label, b.last_seen_at AS lastSeenAt, ' +
      'b.session_id = ? AS currentSession FROM push_device_bindings b ' +
      'JOIN sessions s ON s.id = b.session_id AND s.user_id = b.user_id AND s.expires_at > ? ' +
      'WHERE b.user_id = ? AND b.provider = ? AND b.is_active = 1 ORDER BY b.last_seen_at DESC',
  ).bind(session.session.id, Date.now(), session.user.id, 'onesignal').all<{
    subscriptionId: string;
    platform: string | null;
    label: string | null;
    lastSeenAt: number | null;
    currentSession: number;
  }>();
  return privateResponse({
    subscriptions: result.results.map((row) => ({ ...row, currentSession: Boolean(row.currentSession) })),
  });
});

push.post('/subscriptions', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to register this installation.');
  if ((!c.env.ONESIGNAL_APP_ID || !c.env.ONESIGNAL_REST_API_KEY) && c.env.DISPATCHER_TEST_MODE !== 'true') {
    return problem(c, 503, 'Push Unavailable', 'Push is not configured for this deployment.');
  }
  const parsed = subscriptionSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return problem(c, 422, 'Unprocessable Entity', 'A valid provider subscription ID and current push setup generation are required.');
  const installationCookie = readInstallationCookie(c);
  if (!installationCookie) return problem(c, 409, 'Push Setup Expired', 'Refresh push settings before registering this installation.');
  const now = Date.now();
  const subscription = parsed.data;
  const generation = await ensureSessionGeneration(c, session);
  if (generation === null) return problem(c, 401, 'Unauthorized', 'The sign-in session has ended.');
  if (generation !== subscription.sessionGeneration) {
    return problem(c, 409, 'Push Setup Expired', 'Refresh push settings before registering this installation.');
  }
  const keyHash = await installationHash(installationCookie);
  const result = await c.env.DB.prepare(
    'INSERT INTO push_device_bindings(id, user_id, provider, provider_subscription_id, platform, user_agent, label, ' +
      'permission_state, is_active, last_seen_at, revoked_at, session_id, installation_key_hash, created_at, updated_at) ' +
      'SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, ?, ? ' +
      'WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ? AND expires_at > ?) ' +
      'AND EXISTS (SELECT 1 FROM push_session_states WHERE session_id = ? AND user_id = ? AND generation = ?) ' +
      'ON CONFLICT(provider, provider_subscription_id) DO UPDATE SET session_id = excluded.session_id, ' +
      'installation_key_hash = excluded.installation_key_hash, user_id = excluded.user_id, ' +
      'platform = excluded.platform, user_agent = excluded.user_agent, label = excluded.label, ' +
      'permission_state = excluded.permission_state, is_active = 1, last_seen_at = excluded.last_seen_at, ' +
      'revoked_at = NULL, updated_at = excluded.updated_at ' +
      'WHERE (push_device_bindings.session_id = excluded.session_id AND push_device_bindings.user_id = excluded.user_id) ' +
      'OR (push_device_bindings.installation_key_hash = excluded.installation_key_hash AND NOT EXISTS (' +
        'SELECT 1 FROM sessions previous_session WHERE previous_session.id = push_device_bindings.session_id ' +
          'AND previous_session.user_id = push_device_bindings.user_id AND previous_session.expires_at > ?))',
  ).bind(
    crypto.randomUUID(), session.user.id, 'onesignal', subscription.subscriptionId,
    subscription.platform ?? null, (c.req.header('user-agent') ?? '').slice(0, 300) || null,
    subscription.label ?? null, 'granted', now, session.session.id, keyHash, now, now,
    session.session.id, session.user.id, now, session.session.id, session.user.id,
    subscription.sessionGeneration, now,
  ).run();
  if (result.meta.changes === 0) {
    return problem(c, 409, 'Subscription Already Bound', 'This provider subscription is bound to another active session or installation.');
  }
  return privateResponse({ registered: true });
});

async function detachSessionBindings(
  c: Parameters<typeof problem>[0],
  session: { user: { id: string }; session: { id: string } },
  subscriptionId?: string,
): Promise<number | null> {
  const generation = await ensureSessionGeneration(c, session);
  if (generation === null) return null;
  const now = Date.now();
  const idClause = subscriptionId === undefined ? '' : ' AND provider_subscription_id = ?';
  const ownedSubscriptionGuard = subscriptionId === undefined ? '' :
    ' AND EXISTS (SELECT 1 FROM push_device_bindings WHERE user_id = ? AND session_id = ? ' +
      'AND provider = ? AND provider_subscription_id = ? AND is_active = 1)';
  const statements = [
    c.env.DB.prepare(
      'UPDATE push_session_states SET generation = generation + 1, updated_at = ? WHERE session_id = ? AND user_id = ?' +
        ownedSubscriptionGuard,
    ).bind(...(subscriptionId === undefined
      ? [now, session.session.id, session.user.id]
      : [now, session.session.id, session.user.id, session.user.id, session.session.id, 'onesignal', subscriptionId])),
    c.env.DB.prepare(
      'UPDATE push_device_bindings SET is_active = 0, revoked_at = ?, updated_at = ? ' +
        'WHERE user_id = ? AND session_id = ? AND provider = ? AND is_active = 1' + idClause,
    ).bind(...(subscriptionId === undefined
      ? [now, now, session.user.id, session.session.id, 'onesignal']
      : [now, now, session.user.id, session.session.id, 'onesignal', subscriptionId])),
  ];
  await c.env.DB.batch(statements);
  const updated = await c.env.DB.prepare(
    'SELECT generation FROM push_session_states WHERE session_id = ? AND user_id = ?',
  ).bind(session.session.id, session.user.id).first<{ generation: number }>();
  return updated?.generation ?? null;
}

push.delete('/subscriptions/current', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to detach this installation.');
  const sessionGeneration = await detachSessionBindings(c, session);
  if (sessionGeneration === null) return problem(c, 401, 'Unauthorized', 'The sign-in session has ended.');
  return privateResponse({ detached: true, sessionGeneration });
});

push.delete('/subscriptions/:id', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to detach this installation.');
  const id = z.string().uuid().safeParse(c.req.param('id'));
  if (!id.success) return problem(c, 422, 'Unprocessable Entity', 'A valid provider subscription ID is required.');
  const sessionGeneration = await detachSessionBindings(c, session, id.data);
  if (sessionGeneration === null) return problem(c, 401, 'Unauthorized', 'The sign-in session has ended.');
  return privateResponse({ detached: true, sessionGeneration });
});

push.get('/notifications', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to view notifications.');
  const beforeAt = c.req.query('beforeCreatedAt');
  const beforeId = c.req.query('beforeId');
  if ((beforeAt === undefined) !== (beforeId === undefined) ||
      (beforeAt !== undefined && (!/^\d+$/.test(beforeAt) || !z.string().uuid().safeParse(beforeId).success))) {
    return problem(c, 422, 'Unprocessable Entity', 'The notification page cursor is invalid.');
  }
  try {
    const result = await callDispatcher<{ items: unknown[]; unreadCount: number; nextCursor: { createdAt: number; id: string } | null }>(c.env, 'list-inbox', {
      ownerId: session.user.id,
      limit: 50,
      ...(beforeAt === undefined ? {} : { beforeCreatedAt: Number(beforeAt), beforeId }),
    });
    return privateResponse(result);
  } catch (error) {
    return dispatcherProblem(c, error, 'Could not load notifications.');
  }
});

push.post('/notifications/:id/read', async (c) => {
  const session = await requireSession(c);
  if (!session) return problem(c, 401, 'Unauthorized', 'Sign in to update notifications.');
  const id = z.string().uuid().safeParse(c.req.param('id'));
  if (!id.success) return problem(c, 422, 'Unprocessable Entity', 'A valid notification ID is required.');
  try {
    const result = await callDispatcher<{ read: boolean }>(c.env, 'mark-inbox-read', {
      ownerId: session.user.id,
      id: id.data,
      now: Date.now(),
    });
    return privateResponse(result);
  } catch (error) {
    return dispatcherProblem(c, error, 'Could not update this notification.');
  }
});
