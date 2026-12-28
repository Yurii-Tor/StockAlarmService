import { SELF, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DISPATCHER_INSTANCE_NAME } from '../../worker/src/adapters/durable-objects/dispatcher-client';
import syntheticAlpacaReplayFixture from '../fixtures/alpaca-synthetic-aapl-replay.json';
import {
  firstEligibleSession,
  nextTradingSessionAfter,
  priceCheckAt,
} from '../../worker/src/domain/price-events/us-equity-calendar';

type TestEnv = Cloudflare.Env & {
  DISPATCHER_TEST_MODE: string;
  EMAIL_TRANSPORT: string;
  EMAIL_FAKE_FAIL_ATTEMPTS: string;
};

const testEnv = env as TestEnv;

interface Result<T> {
  status: number;
  body: T;
}

async function request<T>(stub: DurableObjectStub, action: string, body: unknown = {}): Promise<Result<T>> {
  const response = await stub.fetch(new Request(`https://dispatcher.test/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as T };
}

async function fixture(verified = true, instanceName = `dispatcher-test-${crypto.randomUUID()}`) {
  const ownerId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const now = Date.now();
  await testEnv.DB.prepare(
    'INSERT INTO users(id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(ownerId, 'Test Owner', `${ownerId}@example.test`, verified ? 1 : 0, now, now).run();
  await testEnv.DB.prepare(
    'INSERT INTO user_settings(user_id, created_at, updated_at) VALUES (?, ?, ?)',
  ).bind(ownerId, now, now).run();
  await testEnv.DB.prepare(
    'INSERT INTO investment_items(id, user_id, symbol, display_name, asset_type, currency, status, timezone, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(itemId, ownerId, 'TST', 'Test Security', 'stock', 'USD', 'watching', 'Europe/Kyiv', now, now).run();

  const stub = testEnv.DISPATCHER.get(testEnv.DISPATCHER.idFromName(instanceName));
  return { ownerId, itemId, stub, now };
}

async function bindTestPushDevice(ownerId: string, platform: 'ios_web' | 'android_web' | 'desktop_web' = 'ios_web') {
  const now = Date.now();
  const subscriptionId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  await testEnv.DB.prepare(
    'INSERT INTO sessions(id, token, user_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(sessionId, crypto.randomUUID(), ownerId, now + 365 * 24 * 60 * 60_000, now, now).run();
  await testEnv.DB.prepare(
    'INSERT INTO push_device_bindings(id, user_id, provider, provider_subscription_id, session_id, installation_key_hash, platform, permission_state, ' +
      'is_active, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
  ).bind(crypto.randomUUID(), ownerId, 'onesignal', subscriptionId, sessionId, crypto.randomUUID(), platform, 'granted', now, now, now).run();
  return subscriptionId;
}

function reminderBody(ownerId: string, itemId: string, now: number, overrides: Record<string, unknown> = {}) {
  return {
    ownerId,
    itemId,
    symbol: 'TST',
    displayName: 'Test Security',
    versionId: 'version-1',
    versionNo: 1,
    strategySnapshot: 'Buy only while the thesis remains true.\nKeep this line exactly.',
    scheduledAt: now + 60_000,
    localDateTime: '2026-09-28T12:00',
    resolvedLocalDateTime: '2026-09-28T12:00',
    timezone: 'Europe/Kyiv',
    channels: ['in_app'],
    requestId: crypto.randomUUID(),
    now,
    ...overrides,
  };
}

const activationBeforeOpen = Date.parse('2026-09-20T12:00:00.000Z');
const publishedAfterBackfill = Date.parse('2026-10-02T20:00:00.000Z');

function futurePriceCheck(from = Date.now()) {
  const activationAt = from + 3 * 24 * 60 * 60_000;
  const firstSession = firstEligibleSession(activationAt);
  const laterSession = nextTradingSessionAfter(firstSession.sessionDate);
  return { activationAt, firstSession, laterSession, runAt: priceCheckAt(laterSession.sessionDate) + 1_000 };
}

function priceRuleBody(ownerId: string, itemId: string, now: number, overrides: Record<string, unknown> = {}) {
  return {
    ownerId,
    itemId,
    symbol: 'TST',
    displayName: 'Test Security',
    exchange: 'NASDAQ',
    mic: 'XNAS',
    currency: 'USD',
    savedSecurityIdentity: { type: 'FIGI', value: 'TEST-FIGI-0001', issuerName: 'Test Security' },
    direction: 'upper',
    threshold: '110',
    versionId: 'version-1',
    versionNo: 1,
    strategySnapshot: 'Original multiline strategy.\nKeep the original bytes.',
    channels: ['in_app'],
    requestId: crypto.randomUUID(),
    now,
    ...overrides,
  };
}

async function configurePriceProvider(stub: DurableObjectStub, options: Record<string, unknown>) {
  const configured = await request(stub, '__test/configure-price-provider', options);
  expect(configured.status).toBe(200);
}

async function runPriceWork(
  stub: DurableObjectStub,
  now: number,
  listingKey = JSON.stringify(['fake', 'XNAS', 'USD', 'TST']),
) {
  return request(stub, '__test/run-price-work', {
    listingKey,
    now,
  });
}

// Price tests advance the provider's clock explicitly. Make the resulting
// alert eligible for the ordinary alarm, which uses the actual runtime clock.
async function deliverSimulatedPriceAlert(stub: DurableObjectStub, simulatedNow: number) {
  await runInDurableObject(stub, (_instance, state) => {
    const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
    sql.exec('UPDATE price_monitor_incidents SET ready_at = ? WHERE ready_at <= ? AND handled_at IS NULL', Date.now() - 1, simulatedNow);
  });
  await request(stub, '__test/run-alarm');
}

function alphaListingKey(symbol = 'TST') {
  return JSON.stringify(['alpha-vantage', 'XNAS', 'USD', symbol]);
}

async function configureAlphaProvider(stub: DurableObjectStub, ownerId: string, fixture = 'hit', fixtureId = crypto.randomUUID()) {
  const configured = await request(stub, '__test/configure-alpha-vantage', { ownerId, fixture, fixtureId });
  expect(configured.status).toBe(200);
  return fixtureId;
}

async function configureAlphaAlpacaFallback(
  stub: DurableObjectStub,
  ownerId: string,
  alphaFixture: string,
  alpacaFixture: string,
  fixtureId: string = crypto.randomUUID(),
  options: { chainFixture?: string; alpacaReplayFixture?: unknown } = {},
) {
  const configured = await request(stub, '__test/configure-alpha-alpaca-fallback', {
    ownerId, alphaFixture, alpacaFixture, fixtureId, ...options,
  });
  expect(configured.status).toBe(200);
  return fixtureId;
}

async function createDueAaplAlarmRule(stub: DurableObjectStub, ownerId: string, itemId: string, threshold = '1') {
  const activatedAt = Date.parse('2026-10-01T13:00:00.000Z');
  const futureActivation = Date.now() + 48 * 60 * 60_000;
  await testEnv.DB.prepare(
    "UPDATE investment_items SET symbol = 'AAPL', display_name = 'Apple Inc.' WHERE id = ?",
  ).bind(itemId).run();
  const created = await request<{ result: { id: string; revision: number; state: string } }>(
    stub,
    'create-price-rule',
    priceRuleBody(ownerId, itemId, futureActivation, {
      symbol: 'AAPL',
      displayName: 'Apple Inc.',
      savedSecurityIdentity: { type: 'FIGI', value: 'TEST-AAPL-FIGI-2026', issuerName: 'Apple Inc.' },
      threshold,
      versionId: 'original-aapl-v2',
      versionNo: 2,
      strategySnapshot: 'Original AAPL V2 strategy.',
      channels: ['in_app', 'email'],
    }),
  );
  expect(created.status).toBe(200);
  expect(created.body.result).toMatchObject({ revision: 1, state: 'active' });

  const now = Date.now();
  const listingKey = alphaListingKey('AAPL');
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
    sql.exec(
      "UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?",
      activatedAt,
      created.body.result.id,
    );
    sql.exec(
      "UPDATE price_rule_revisions SET first_session_date = '2026-10-01' WHERE rule_id = ? AND revision = 1",
      created.body.result.id,
    );
    sql.exec(
      "UPDATE price_listing_work SET status = 'active', next_check_at = ?, claim_token = NULL, claim_until = NULL, updated_at = ? WHERE listing_key = ?",
      now - 1,
      now,
      listingKey,
    );
    await state.storage.setAlarm(now + 60_000);
  });
  return { ruleId: created.body.result.id, listingKey, activatedAt };
}

async function waitForDeferredAlphaQuota(stub: DurableObjectStub) {
  const result = await request(stub, '__test/wait-alpha-quota-request');
  expect(result.status).toBe(200);
}

async function releaseDeferredAlphaQuota(stub: DurableObjectStub) {
  const result = await request(stub, '__test/release-alpha-quota');
  expect(result.status).toBe(200);
}

async function inspect(stub: DurableObjectStub) {
  const result = await request<{
    reminders: Array<{ id: string; state: string; scheduled_at: number }>;
    occurrences: Array<{ id: string; state: string }>;
    deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
    inboxCount: number;
    notificationCount: number;
    alarm: number | null;
  }>(stub, '__test/inspect');
  expect(result.status).toBe(200);
  return result.body;
}

async function latestEmailDelivery(stub: DurableObjectStub) {
  return runInDurableObject(stub, (_instance, state) => {
    const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
    return sql.exec<{
      idempotency_key: string;
      payload_json: string;
      attempt_count: number;
      state: string;
      provider_message_id: string | null;
    }>(
      'SELECT idempotency_key, payload_json, attempt_count, state, provider_message_id ' +
        'FROM email_deliveries ORDER BY rowid DESC LIMIT 1',
    ).toArray()[0] ?? null;
  });
}

async function latestPushDelivery(stub: DurableObjectStub) {
  return runInDurableObject(stub, (_instance, state) => {
    const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
    return sql.exec<{
      id: string;
      idempotency_key: string;
      state: string;
      attempt_count: number;
      next_attempt_at: number | null;
      provider_message_id: string | null;
      deep_link: string;
    }>(
      'SELECT id, idempotency_key, state, attempt_count, next_attempt_at, provider_message_id, deep_link ' +
        'FROM push_deliveries ORDER BY rowid DESC LIMIT 1',
    ).toArray()[0] ?? null;
  });
}

async function retryFakeEmailToAcceptance(stub: DurableObjectStub, idempotencyKey: string) {
  const initial = await latestEmailDelivery(stub);
  expect(initial?.idempotency_key).toBe(idempotencyKey);
  expect(initial?.payload_json).toBeTruthy();
  expect(initial).toMatchObject({ state: 'pending', attempt_count: 0, provider_message_id: null });

  // The isolated fake mailer fails its first attempt. Exercise the real
  // outbox alarm, then make its bounded retry due in local SQLite.
  await request(stub, '__test/run-alarm');
  expect(await latestEmailDelivery(stub)).toMatchObject({
    state: 'pending', attempt_count: 1, provider_message_id: null,
  });

  await runInDurableObject(stub, async (_instance, state) => {
    const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
    sql.exec(
      'UPDATE email_deliveries SET next_attempt_at = ? WHERE idempotency_key = ?',
      Date.now() - 1,
      idempotencyKey,
    );
    await state.storage.setAlarm(Date.now() + 60_000);
  });
  await request(stub, '__test/run-alarm');
  const accepted = await latestEmailDelivery(stub);
  expect(accepted).toMatchObject({
    idempotency_key: idempotencyKey,
    state: 'accepted',
    attempt_count: 2,
    provider_message_id: `fake-${idempotencyKey}`,
  });
  return { initial, accepted };
}

describe('DispatcherDO review scheduling and delivery', () => {
  it('recalculates the single alarm and preserves plans across object eviction', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    const later = reminderBody(ownerId, itemId, now, { scheduledAt: now + 120_000 });
    const earliest = reminderBody(ownerId, itemId, now, { scheduledAt: now + 60_000 });
    const late = await request<{ result: { id: string } }>(stub, 'create-reminder', later);
    const early = await request<{ result: { id: string } }>(stub, 'create-reminder', earliest);

    expect(late.status).toBe(200);
    expect(early.status).toBe(200);
    expect((await inspect(stub)).alarm).toBe(now + 60_000);

    await request(stub, 'cancel-reminder', { ownerId, reminderId: early.body.result.id, now });
    expect((await inspect(stub)).alarm).toBe(now + 120_000);

    await evictDurableObject(stub);
    const restored = await request<{ result: { reminders: Array<{ id: string }> } }>(stub, 'list-item', { ownerId, itemId });
    expect(restored.body.result.reminders.map((row) => row.id)).toEqual([early.body.result.id, late.body.result.id]);
    expect((await inspect(stub)).alarm).toBe(now + 120_000);

    await request(stub, 'cancel-reminder', { ownerId, reminderId: late.body.result.id, now });
    expect((await inspect(stub)).alarm).toBeNull();
  });

  it('deduplicates concurrent create requests and repeated alarm execution', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    const input = reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      requestId: 'concurrent-request-key-123',
    });
    const [first, second] = await Promise.all([
      request<{ result: { id: string } }>(stub, 'create-reminder', input),
      request<{ result: { id: string } }>(stub, 'create-reminder', input),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.result.id).toBe(second.body.result.id);

    await Promise.all([runDurableObjectAlarm(stub), runDurableObjectAlarm(stub)]);
    await request(stub, '__test/run-alarm');
    const state = await inspect(stub);
    expect(state.reminders).toHaveLength(1);
    expect(state.occurrences).toHaveLength(1);
    expect(state.notificationCount).toBe(1);
    expect(state.inboxCount).toBe(1);
  });

  it('allows only one concurrent edit against a reminder revision', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    const created = await request<{ result: { id: string } }>(
      stub,
      'create-reminder',
      reminderBody(ownerId, itemId, now),
    );
    const [first, second] = await Promise.all([
      request<{ result?: { revision: number } }>(stub, 'update-reminder', {
        ownerId,
        reminderId: created.body.result.id,
        revision: 1,
        scheduledAt: now + 120_000,
        now,
      }),
      request<{ result?: { revision: number } }>(stub, 'update-reminder', {
        ownerId,
        reminderId: created.body.result.id,
        revision: 1,
        scheduledAt: now + 180_000,
        now,
      }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const state = await inspect(stub);
    expect(state.reminders).toHaveLength(1);
    expect(state.reminders[0]?.state).toBe('scheduled');
    expect([now + 120_000, now + 180_000]).toContain(state.alarm);
  });

  it('rolls back a schedule and its wake alarm together after an injected write failure', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, '__test/fail-next-write');
    const result = await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now));

    expect(result.status).toBe(500);
    const state = await inspect(stub);
    expect(state.reminders).toHaveLength(0);
    expect(state.alarm).toBeNull();
  });

  it('persists a recovery alarm before waiting for D1 and clears it after finishing due work', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: [],
    }));

    const observed = await runInDurableObject(stub, async (instance, state) => {
      const dispatcher = instance as unknown as { env: TestEnv; alarm(): Promise<void> };
      const originalEnv = dispatcher.env;
      let notifyStarted!: () => void;
      let releaseQuery!: () => void;
      const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
      const released = new Promise<void>((resolve) => { releaseQuery = resolve; });
      dispatcher.env = {
        ...originalEnv,
        DB: {
          prepare(sql: string) {
            return {
              bind(...bindings: unknown[]) {
                const statement = originalEnv.DB.prepare(sql).bind(...bindings);
                return {
                  async all() {
                    notifyStarted();
                    await released;
                    return statement.all();
                  },
                };
              },
            };
          },
        } as unknown as D1Database,
      };

      // Model the consumed alarm before invoking the real handler. The D1
      // operation remains unresolved while inspecting real DO storage.
      await state.storage.deleteAlarm();
      const before = Date.now();
      const running = dispatcher.alarm();
      let recoveryAt: number | null;
      let observedAt: number;
      try {
        await started;
        recoveryAt = await state.storage.getAlarm();
        observedAt = Date.now();
      } finally {
        releaseQuery();
        try {
          await running;
        } finally {
          dispatcher.env = originalEnv;
        }
      }
      return { recoveryAt, before, observedAt };
    });

    expect(observed.recoveryAt).not.toBeNull();
    expect(observed.recoveryAt!).toBeGreaterThanOrEqual(observed.before + 60_000);
    expect(observed.recoveryAt!).toBeLessThanOrEqual(observed.observedAt + 60_000);
    const state = await inspect(stub);
    expect(state.occurrences).toHaveLength(1);
    expect(state.alarm).toBeNull();
  });

  it.each([null, undefined, ''])('accepts an optional empty completion note (%s) through the authenticated API', async (note) => {
    const { ownerId, itemId, stub, now } = await fixture(true, DISPATCHER_INSTANCE_NAME);
    const origin = 'http://localhost:8787';
    await SELF.fetch(`${origin}/api/v1/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${ownerId}@example.test`, callbackURL: '/' }),
    });
    const token = await testEnv.DB.prepare(
      'SELECT identifier FROM verifications ORDER BY created_at DESC LIMIT 1',
    ).first<{ identifier: string }>();
    if (!token) throw new Error('Expected a local magic-link verification.');
    const verified = await SELF.fetch(
      `${origin}/api/v1/auth/magic-link/verify?token=${encodeURIComponent(token.identifier)}&callbackURL=/`,
      { redirect: 'manual' },
    );
    const cookie = verified.headers.getSetCookie()
      .find((value) => value.includes('session_token'))?.split(';')[0];
    if (!cookie) throw new Error('Expected a local authenticated session.');

    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: [],
    }));
    await runDurableObjectAlarm(stub);
    const item = await request<{ result: { events: Array<{ id: string }> } }>(stub, 'list-item', { ownerId, itemId });
    const occurrence = item.body.result.events[0];
    if (!occurrence) throw new Error('Expected a due review occurrence.');

    const response = await SELF.fetch(`${origin}/api/v1/review-events/${occurrence.id}/review`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ note }),
    });
    expect(response.status).toBe(200);
    const event = await request<{ result: { state: string; note: string | null } }>(stub, 'get-event', {
      ownerId,
      occurrenceId: occurrence.id,
    });
    expect(event.body.result).toMatchObject({ state: 'reviewed', note: note ?? null });
  });

  it('materializes one due occurrence and in-app inbox row, retries email persistently, and keeps silent plans silent', async () => {
    expect(testEnv.EMAIL_TRANSPORT).toBe('fake');
    const { ownerId, itemId, stub, now } = await fixture();
    const silent = reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: [],
      requestId: crypto.randomUUID(),
    });
    const notified = reminderBody(ownerId, itemId, now, {
      itemId: crypto.randomUUID(),
      scheduledAt: now - 30_000,
      channels: ['in_app', 'email'],
      requestId: crypto.randomUUID(),
    });

    await testEnv.DB.prepare(
      'INSERT INTO investment_items(id, user_id, symbol, display_name, asset_type, currency, status, timezone, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(notified.itemId, ownerId, 'TST', 'Test Security', 'stock', 'USD', 'watching', 'Europe/Kyiv', now, now).run();
    await request(stub, 'create-reminder', silent);
    await request(stub, 'create-reminder', notified);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    let state = await inspect(stub);
    expect(state.occurrences).toHaveLength(2);
    expect(state.inboxCount).toBe(1);
    expect(state.notificationCount).toBe(1);
    expect(state.deliveries).toHaveLength(1);
    expect(state.deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 1 });
    const firstAttempt = await latestEmailDelivery(stub);
    expect(firstAttempt?.state).toBe('pending');
    expect(firstAttempt?.attempt_count).toBe(1);
    const payload = JSON.parse(firstAttempt!.payload_json) as { text: string };
    expect(payload.text).toContain('/reviews/');
    expect(payload.text).not.toContain('Buy only while the thesis remains true.');

    await runInDurableObject(stub, (_instance, storage) => {
      (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        'UPDATE email_deliveries SET next_attempt_at = ?', Date.now() - 1,
      );
    });
    await request(stub, '__test/run-alarm');
    state = await inspect(stub);
    expect(state.inboxCount).toBe(1);
    expect(state.deliveries[0]).toMatchObject({ state: 'accepted', attempt_count: 2 });
    const retry = await latestEmailDelivery(stub);
    expect(retry).toMatchObject({
      idempotency_key: firstAttempt?.idempotency_key,
      payload_json: firstAttempt?.payload_json,
      attempt_count: 2,
      state: 'accepted',
    });

    // Model the crash window after provider acceptance but before the Worker
    // records it: the durable claim and recovery time survive object eviction.
    await runInDurableObject(stub, (_instance, storage) => {
      (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        "UPDATE email_deliveries SET state = 'sending', recovery_at = ?", Date.now() - 1,
      );
    });
    await evictDurableObject(stub);
    await request(stub, '__test/run-alarm');
    const recovered = await latestEmailDelivery(stub);
    expect(recovered).toMatchObject({
      idempotency_key: firstAttempt?.idempotency_key,
      payload_json: firstAttempt?.payload_json,
      attempt_count: 3,
      state: 'accepted',
      provider_message_id: `fake-${firstAttempt?.idempotency_key}`,
    });
  });

  it('cancels queued email after the item tombstone and prevents a later retry', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app', 'email'],
    }));
    await runDurableObjectAlarm(stub);
    expect((await inspect(stub)).deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 1 });

    const deleted = await request<{ result: { deleted: boolean; inFlight: number } }>(stub, 'delete-item', {
      ownerId,
      itemId,
      now: Date.now(),
    });
    expect(deleted.body.result).toEqual({ deleted: true, inFlight: 0 });
    let state = await inspect(stub);
    expect(state.deliveries[0]?.state).toBe('skipped');
    expect(state.alarm).toBeNull();

    await request(stub, '__test/run-alarm');
    state = await inspect(stub);
    expect(state.deliveries[0]).toMatchObject({ state: 'skipped', attempt_count: 1 });
    const rejected = await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      requestId: 'post-tombstone-request-123',
    }));
    expect(rejected.status).toBe(404);
  });

  it('stops automatic retries after the provider window and records a separate manual delivery', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['email'],
    }));
    await runDurableObjectAlarm(stub);

    const item = await request<{ result: { events: Array<{ id: string }> } }>(stub, 'list-item', { ownerId, itemId });
    const occurrence = item.body.result.events[0];
    if (!occurrence) throw new Error('Expected a due review occurrence.');
    await runInDurableObject(stub, (_instance, state) => {
      (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        "UPDATE email_deliveries SET state = 'sending', first_attempt_at = ?, recovery_at = ?",
        Date.now() - 25 * 60 * 60 * 1000,
        Date.now() - 1,
      );
    });
    await request(stub, '__test/run-alarm');
    expect((await inspect(stub)).deliveries[0]?.state).toBe('manual_retry_required');

    const retry = await request<{ result: { deliveryId: string } }>(stub, 'retry-email', {
      ownerId,
      occurrenceId: occurrence.id,
      now: Date.now(),
    });
    expect(retry.status).toBe(200);
    await request(stub, '__test/run-alarm');
    const state = await inspect(stub);
    expect(state.deliveries).toHaveLength(2);
    expect(state.deliveries.map((delivery) => delivery.state).sort()).toEqual(['manual_retry_required', 'pending']);
  });

  it('uses owner-scoped idempotency, survives restart, and returns the same follow-up on repeated completion', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    const input = reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: [],
      requestId: 'same-request-key-123',
    });
    const first = await request<{ result: { id: string } }>(stub, 'create-reminder', input);
    const second = await request<{ result: { id: string } }>(stub, 'create-reminder', input);
    expect(first.body.result.id).toBe(second.body.result.id);

    const foreign = await request(stub, 'get-reminder', { ownerId: crypto.randomUUID(), reminderId: first.body.result.id });
    expect(foreign.status).toBe(404);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const item = await request<{ result: { events: Array<{ id: string; strategySnapshot: string }> } }>(stub, 'list-item', { ownerId, itemId });
    const occurrence = item.body.result.events[0];
    if (!occurrence) throw new Error('Expected a due review occurrence.');
    expect(occurrence.strategySnapshot).toBe(input.strategySnapshot);

    const followUp = {
      ...reminderBody(ownerId, itemId, now, { scheduledAt: now + 600_000 }),
      requestId: 'follow-up-request-123',
    };
    const firstReview = await request<{ result: { reminderId: string; alreadyReviewed: boolean } }>(stub, 'review-event', {
      ownerId,
      occurrenceId: occurrence.id,
      note: 'Still valid.\nThe snapshot remains exact.',
      nextReminder: followUp,
      now,
    });
    const repeated = await request<{ result: { reminderId: string; alreadyReviewed: boolean } }>(stub, 'review-event', {
      ownerId,
      occurrenceId: occurrence.id,
      note: 'retry after response loss',
      nextReminder: { ...followUp, strategySnapshot: 'should not replace the first snapshot' },
      now: now + 1,
    });
    expect(firstReview.body.result.alreadyReviewed).toBe(false);
    expect(repeated.body.result).toMatchObject({
      reminderId: firstReview.body.result.reminderId,
      alreadyReviewed: true,
    });

    await evictDurableObject(stub);
    const restored = await request<{ result: { reminders: Array<{ strategySnapshot?: string; versionNo: number }> } }>(stub, 'list-item', { ownerId, itemId });
    expect(restored.body.result.reminders).toHaveLength(2);
  });

  it('does not send to an unverified address and leaves the in-app event available', async () => {
    const { ownerId, itemId, stub, now } = await fixture(false);
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app', 'email'],
    }));
    await runDurableObjectAlarm(stub);
    const state = await inspect(stub);
    expect(state.inboxCount).toBe(1);
    expect(state.deliveries).toHaveLength(1);
    expect(state.deliveries[0]?.state).toBe('skipped');
  });

  it('tombstones an item, cancels pending sends, and rejects new reminders', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app', 'email'],
    }));
    await runDurableObjectAlarm(stub);
    expect((await inspect(stub)).deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 1 });

    const deleted = await request<{ result: { deleted: boolean; inFlight: number } }>(stub, 'delete-item', {
      ownerId,
      itemId,
      now: Date.now(),
    });
    expect(deleted.body.result).toEqual({ deleted: true, inFlight: 0 });
    let state = await inspect(stub);
    expect(state.deliveries[0]?.state).toBe('skipped');
    expect(state.alarm).toBeNull();

    await request(stub, '__test/run-alarm');
    state = await inspect(stub);
    expect(state.deliveries[0]).toMatchObject({ state: 'skipped', attempt_count: 1 });
    const rejected = await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      requestId: 'post-tombstone-request-123',
    }));
    expect(rejected.status).toBe(404);
  });

  it('leaves a permanent email rejection visible without scheduling a retry', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app', 'email'],
    }));
    await request(stub, '__test/fail-next-email-permanently');
    await runDurableObjectAlarm(stub);

    const state = await inspect(stub);
    expect(state.inboxCount).toBe(1);
    expect(state.deliveries[0]).toMatchObject({ state: 'failed', attempt_count: 1, next_attempt_at: null });
    expect(state.alarm).toBeNull();
  });

  it('reports a claimed send at deletion and blocks any later provider start', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['email'],
    }));
    await runDurableObjectAlarm(stub);
    expect((await inspect(stub)).deliveries[0]?.state).toBe('pending');

    await runInDurableObject(stub, (_instance, state) => {
      (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        "UPDATE email_deliveries SET state = 'sending', attempt_count = 2, recovery_at = ?",
        Date.now() + 60_000,
      );
    });
    const deleted = await request<{ result: { deleted: boolean; inFlight: number } }>(stub, 'delete-item', {
      ownerId,
      itemId,
      now: Date.now(),
    });
    expect(deleted.body.result).toEqual({ deleted: true, inFlight: 1 });
    expect((await inspect(stub)).deliveries[0]?.state).toBe('sending');

    await runInDurableObject(stub, (_instance, state) => {
      (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        'UPDATE email_deliveries SET recovery_at = ?', Date.now() - 1,
      );
    });
    await request(stub, '__test/run-alarm');
    expect((await inspect(stub)).deliveries[0]).toMatchObject({ state: 'skipped', attempt_count: 2 });
  });
});

describe('DispatcherDO push outbox and inbox', () => {
  it('creates one transactional review push delivery and keeps it idempotent across repeated alarms', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await bindTestPushDevice(ownerId);
    const scheduled = await request<{ result: { id: string } }>(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['push', 'in_app'],
    }));
    expect(scheduled.status).toBe(200);

    await request(stub, '__test/run-alarm');
    const first = await latestPushDelivery(stub);
    expect(first).toMatchObject({
      state: 'captured_local',
      attempt_count: 1,
      provider_message_id: expect.stringMatching(/^synthetic-/),
      deep_link: expect.stringMatching(/^\/reviews\//),
    });
    expect(first?.idempotency_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    const notificationList = await request<{
      result: { items: Array<{ id: string; deepLink: string; readAt: number | null; pushState: string }>; unreadCount: number };
    }>(stub, 'list-inbox', { ownerId, limit: 50 });
    expect(notificationList.body.result).toMatchObject({ unreadCount: 1, items: [{ readAt: null, pushState: 'captured_local' }] });
    expect(notificationList.body.result.items[0]?.deepLink).toBe(first?.deep_link);

    const foreignOwner = crypto.randomUUID();
    const foreignList = await request<{ result: { items: unknown[]; unreadCount: number; nextCursor: null } }>(stub, 'list-inbox', {
      ownerId: foreignOwner,
      limit: 50,
    });
    expect(foreignList.body.result).toEqual({ items: [], unreadCount: 0, nextCursor: null });
    const notificationId = notificationList.body.result.items[0]!.id;
    expect((await request(stub, 'mark-inbox-read', { ownerId: foreignOwner, id: notificationId, now })).status).toBe(404);
    await request(stub, 'mark-inbox-read', { ownerId, id: notificationId, now });
    await request(stub, 'mark-inbox-read', { ownerId, id: notificationId, now: now + 1 });
    const readAgain = await request<{ result: { items: Array<{ readAt: number | null }>; unreadCount: number } }>(stub, 'list-inbox', { ownerId, limit: 50 });
    expect(readAgain.body.result).toMatchObject({ unreadCount: 0, items: [{ readAt: now }] });

    await request(stub, '__test/run-alarm');
    expect(await latestPushDelivery(stub)).toEqual(first);
    const state = await inspect(stub);
    expect(state.notificationCount).toBe(1);
    const event = await request<{ result: { id: string; state: string; strategySnapshot: string; note: string | null } }>(
      stub, 'get-event', { ownerId, occurrenceId: state.occurrences[0]!.id },
    );
    expect(event.body.result).toMatchObject({ state: 'due', note: null });
    expect(event.body.result.strategySnapshot).toContain('Keep this line exactly.');
  });

  it('records a selected push channel as skipped without a registered device and keeps explicit legacy channels untouched', async () => {
    const { ownerId, itemId, stub, now } = await fixture();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['push', 'in_app'],
    }));
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['email'],
      requestId: crypto.randomUUID(),
    }));
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app'],
      requestId: crypto.randomUUID(),
    }));
    await request(stub, '__test/run-alarm');
    const state = await request<{
      pushDeliveries: Array<{ state: string; error_code: string | null }>;
      notificationCount: number;
      inboxCount: number;
    }>(stub, '__test/inspect');
    expect(state.body.pushDeliveries).toHaveLength(1);
    expect(state.body.pushDeliveries[0]).toMatchObject({ state: 'skipped', error_code: 'no_push_subscription' });
    expect(state.body.notificationCount).toBe(3);
    expect(state.body.inboxCount).toBe(2);
    const firstPage = await request<{
      result: { items: Array<{ id: string; createdAt: number }>; nextCursor: { createdAt: number; id: string } | null };
    }>(stub, 'list-inbox', { ownerId, limit: 1 });
    expect(firstPage.body.result.items).toHaveLength(1);
    expect(firstPage.body.result.nextCursor).not.toBeNull();
    const nextPage = await request<{
      result: { items: Array<{ id: string }>; nextCursor: { createdAt: number; id: string } | null };
    }>(stub, 'list-inbox', {
      ownerId,
      limit: 1,
      beforeCreatedAt: firstPage.body.result.nextCursor!.createdAt,
      beforeId: firstPage.body.result.nextCursor!.id,
    });
    expect(nextPage.body.result.items).toHaveLength(1);
    expect(nextPage.body.result.items[0]?.id).not.toBe(firstPage.body.result.items[0]?.id);
    expect(nextPage.body.result.nextCursor).toBeNull();
  });
});

describe('DispatcherDO daily price events', () => {
  it('F008 keeps Alpha primary when it succeeds and makes no Alpaca request', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-primary-success-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'hit', 'hit');
    await createDueAaplAlarmRule(stub, ownerId, itemId);

    await runDurableObjectAlarm(stub);
    const state = await request<{
      priceEvents: Array<Record<string, unknown> & { data_provider: string }>;
      providerRequestsReservedByProvider: Record<string, number>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaProviderRequests: number;
    }>(stub, '__test/inspect');

    expect(state.body.syntheticAlphaHttpRequests).toBe(3);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(0);
    expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 3, alpaca: 0, twelvedata: 0, finnhub: 0 });
    expect(state.body.priceEvents).toHaveLength(1);
    expect(state.body.priceEvents[0]?.data_provider).toBe('alpha-vantage');
  }, 15_000);

  it('F008 falls back once after Alpha quota and delivers exactly one original AAPL V2 event and email', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-fallback-hit-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'quota', 'hit');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);

    await runDurableObjectAlarm(stub);
    const first = await request<{
      priceEvents: Array<Record<string, unknown> & {
        id: string; rule_id: string; rule_revision: number; session_date: string;
        threshold: string; version_id: string; version_no: number; strategy_snapshot: string;
      }>;
      providerRequestsReserved: number;
      providerRequestsReservedByProvider: Record<string, number>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaProviderRequests: number;
      syntheticAlpacaHttpRequests: number;
      syntheticAlpacaEvaluations: number;
      providerCooldownUntil: number;
      inboxCount: number;
      notificationCount: number;
      deliveries: Array<{ state: string; attempt_count: number }>;
    }>(stub, '__test/inspect');
    const event = first.body.priceEvents[0]!;

    expect(first.body.syntheticAlphaHttpRequests).toBe(1);
    expect(first.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(first.body.syntheticAlpacaHttpRequests).toBe(0);
    expect(first.body.syntheticAlpacaEvaluations).toBe(1);
    expect(first.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 3, alpaca: 7, twelvedata: 0, finnhub: 0 });
    expect(first.body.providerRequestsReserved).toBe(10);
    expect(first.body.providerCooldownUntil).toBeGreaterThan(Date.now());
    expect(first.body.priceEvents).toHaveLength(1);
    expect(event).toMatchObject({
      rule_id: original.ruleId,
      rule_revision: 1,
      session_date: '2026-10-01',
      threshold: '1',
      version_id: 'original-aapl-v2',
      version_no: 2,
      strategy_snapshot: 'Original AAPL V2 strategy.',
      data_provider: 'alpaca',
      provider_feed: 'sip',
      price_basis: 'raw',
      provider_identity_scheme: 'ALPACA_ASSET_ID',
      provider_identity_value: '00000000-0000-4000-8000-000000000001',
      simulation: 0,
    });
    expect(first.body.inboxCount).toBe(1);
    expect(first.body.notificationCount).toBe(1);
    expect(first.body.deliveries).toEqual([expect.objectContaining({ state: 'pending', attempt_count: 0 })]);

    const accepted = await retryFakeEmailToAcceptance(stub, `price-${event.id}`);
    const payload = JSON.parse(accepted.initial!.payload_json) as { subject: string; text: string };
    expect(payload.subject).toBe('AAPL: daily price condition observed');
    expect(payload.text).toContain('Strategy version: V2.');
    expect(payload.text).toContain('Original strategy:\nOriginal AAPL V2 strategy.');
    expect(payload.text).toContain(`/price-events/${event.id}`);
    expect(await latestEmailDelivery(stub)).toMatchObject({
      idempotency_key: `price-${event.id}`, state: 'accepted', attempt_count: 2,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(stub);
    const repeated = await request<{
      priceEvents: unknown[]; syntheticAlphaHttpRequests: number; syntheticAlpacaProviderRequests: number;
      inboxCount: number; notificationCount: number; deliveries: unknown[];
    }>(stub, '__test/inspect');
    expect(repeated.body.priceEvents).toHaveLength(1);
    expect(repeated.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(repeated.body.inboxCount).toBe(1);
    expect(repeated.body.notificationCount).toBe(1);
    expect(repeated.body.deliveries).toHaveLength(1);
    expect(repeated.body.syntheticAlphaHttpRequests).toBe(1);

    await evictDurableObject(stub);
    await configureAlphaAlpacaFallback(stub, ownerId, 'hit', 'hit');
    await runPriceWork(stub, Date.parse('2026-10-07T15:00:00.000Z'), original.listingKey);
    const afterEviction = await request<{
      priceEvents: unknown[]; syntheticAlphaHttpRequests: number; syntheticAlpacaProviderRequests: number;
      inboxCount: number; notificationCount: number; deliveries: unknown[];
    }>(stub, '__test/inspect');
    expect(afterEviction.body.priceEvents).toHaveLength(1);
    expect(afterEviction.body.syntheticAlphaHttpRequests).toBe(0);
    expect(afterEviction.body.syntheticAlpacaProviderRequests).toBe(0);
    expect(afterEviction.body.inboxCount).toBe(1);
    expect(afterEviction.body.notificationCount).toBe(1);
    expect(afterEviction.body.deliveries).toHaveLength(1);
  }, 15_000);

  it('falls back on the exact Alpha SPLITS HTTP 200 rejection through the production Alpaca adapter', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-response-rejected-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'response-rejected', 'production-http');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const futureActivation = Date.now() + 48 * 60 * 60_000;
    const sibling = await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, {
      symbol: 'AAPL', displayName: 'Apple Inc.',
      savedSecurityIdentity: { type: 'FIGI', value: 'TEST-AAPL-FIGI-2026', issuerName: 'Apple Inc.' },
      threshold: '500', versionId: 'future-aapl-v3', versionNo: 3,
      strategySnapshot: 'Future AAPL strategy.', channels: [],
    }));
    expect(sibling.status).toBe(200);

    await runDurableObjectAlarm(stub);
    const state = await request<{
      priceEvents: Array<Record<string, unknown> & {
        rule_id: string; rule_revision: number; session_date: string; version_no: number; strategy_snapshot: string;
      }>;
      providerRequestsReservedByProvider: Record<string, number>;
      syntheticAlphaHttpRequests: number;
      deferredAlphaProviderRequests: number;
      syntheticAlpacaProviderRequests: number;
      syntheticAlpacaHttpRequests: number;
      syntheticAlpacaEvaluations: number;
      priceWork: Array<{ data_provider: string; status: string }>;
      inboxCount: number;
      notificationCount: number;
      deliveries: Array<{ state: string; attempt_count: number }>;
    }>(stub, '__test/inspect');
    expect(state.body.syntheticAlphaHttpRequests).toBe(1);
    expect(state.body.deferredAlphaProviderRequests).toBe(1);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(state.body.syntheticAlpacaHttpRequests).toBe(3);
    expect(state.body.syntheticAlpacaEvaluations).toBe(1);
    expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 3, alpaca: 7, twelvedata: 0, finnhub: 0 });
    expect(state.body.priceEvents).toEqual([expect.objectContaining({
      rule_id: original.ruleId, rule_revision: 1, session_date: '2026-10-01', version_no: 2,
      strategy_snapshot: 'Original AAPL V2 strategy.', data_provider: 'alpaca', provider_feed: 'sip',
      price_basis: 'raw', provider_identity_scheme: 'ALPACA_ASSET_ID',
    })]);
    expect(state.body.priceWork).toEqual([expect.objectContaining({ data_provider: 'alpha-vantage', status: 'active' })]);
    expect(state.body.inboxCount).toBe(1);
    expect(state.body.notificationCount).toBe(1);
    expect(state.body.deliveries).toEqual([expect.objectContaining({ state: 'pending', attempt_count: 0 })]);

    const t006RollbackView = await runInDurableObject(stub, (_instance, storage) => {
      const sql = (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      const legacyReservations = sql.exec<{ value: string }>(
        "SELECT value FROM dispatcher_meta WHERE key = 'price_request_reservations'",
      ).toArray()[0]?.value;
      return {
        primaryRows: sql.exec<{ listing_key: string }>(
          "SELECT listing_key FROM price_listing_work WHERE status = 'active' AND data_provider = 'alpha-vantage'",
        ).toArray(),
        alphaReservedCalls: legacyReservations
          ? JSON.parse(legacyReservations).reduce((sum: number, entry: { count: number }) => sum + entry.count, 0)
          : 0,
      };
    });
    expect(t006RollbackView).toEqual({ primaryRows: [{ listing_key: original.listingKey }], alphaReservedCalls: 3 });
  }, 15_000);

  it('runs an eligible Alpaca fallback with no Alpha key and makes zero Alpha requests', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-no-primary-key-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'no-primary-key', 'production-http');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);

    await runDurableObjectAlarm(stub);
    const state = await request<{
      priceEvents: Array<Record<string, unknown> & { rule_id: string; data_provider: string; session_date: string; version_no: number }>;
      providerRequestsReservedByProvider: Record<string, number>;
      syntheticAlphaHttpRequests: number;
      deferredAlphaProviderRequests: number;
      syntheticAlpacaProviderRequests: number;
      syntheticAlpacaHttpRequests: number;
      syntheticAlpacaEvaluations: number;
    }>(stub, '__test/inspect');
    expect(state.body.syntheticAlphaHttpRequests).toBe(0);
    expect(state.body.deferredAlphaProviderRequests).toBe(0);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(state.body.syntheticAlpacaHttpRequests).toBe(3);
    expect(state.body.syntheticAlpacaEvaluations).toBe(1);
    expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 0, alpaca: 7, twelvedata: 0, finnhub: 0 });
    expect(state.body.priceEvents).toEqual([expect.objectContaining({
      rule_id: original.ruleId, data_provider: 'alpaca', session_date: '2026-10-01', version_no: 2,
    })]);
  }, 15_000);

  it('replays synthetic Alpaca responses through the production adapter and price scheduler offline', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `alpaca-synthetic-replay-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(
      stub, ownerId, 'response-rejected', 'captured-public', crypto.randomUUID(),
      { alpacaReplayFixture: syntheticAlpacaReplayFixture },
    );
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const sibling = await request<{ result: { id: string } }>(
      stub,
      'create-price-rule',
      priceRuleBody(ownerId, itemId, Date.now() + 48 * 60 * 60_000, {
        symbol: 'AAPL', displayName: 'Apple Inc.',
        savedSecurityIdentity: { type: 'FIGI', value: 'TEST-AAPL-FIGI-2026', issuerName: 'Apple Inc.' },
        threshold: '500', versionId: 'future-aapl-v3', versionNo: 3,
        strategySnapshot: 'Future AAPL strategy.', channels: [],
      }),
    );
    expect(sibling.status).toBe(200);
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?",
        Date.parse('2026-10-01T13:00:00.000Z'), sibling.body.result.id,
      );
    });

    await runPriceWork(stub, Date.parse('2026-10-05T15:00:00.000Z'), original.listingKey);
    const state = await request<{
      priceEvents: Array<Record<string, unknown> & {
        rule_id: string; data_provider: string; session_date: string; observed_open: string;
        observed_high: string; observed_low: string; observed_close: string;
        provider_identity_value: string; provider_feed: string; price_basis: string;
      }>;
      priceObservations: Array<{ session_date: string; split_events_json: string }>;
      providerIdentities: Array<{ data_provider: string; identity_scheme: string; identity_value: string; issuer_name: string }>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
      providerCallOrder: string[];
    }>(stub, '__test/inspect');

    expect(state.body.syntheticAlphaHttpRequests).toBe(1);
    expect(state.body.syntheticAlpacaHttpRequests).toBe(3);
    expect(state.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
    expect(state.body.priceEvents).toEqual([expect.objectContaining({
      rule_id: original.ruleId, data_provider: 'alpaca', session_date: '2026-10-01',
      observed_open: '100', observed_high: '104.1256', observed_low: '98.75', observed_close: '103.25',
      provider_identity_value: '00000000-0000-4000-8000-0000000000a1',
      provider_feed: 'sip', price_basis: 'raw', version_no: 2,
    })]);
    expect(state.body.priceObservations.map((row) => row.session_date)).toEqual(['2026-10-01', '2026-10-02']);
    expect(state.body.priceObservations.every((row) => row.split_events_json.includes('2024-03-06'))).toBe(true);
    expect(state.body.providerIdentities).toEqual([expect.objectContaining({
      data_provider: 'alpaca', identity_scheme: 'ALPACA_ASSET_ID',
      identity_value: '00000000-0000-4000-8000-0000000000a1',
      issuer_name: 'Apple Inc. Common Stock',
    })]);
  }, 15_000);

  it('blocks the Alpaca replay when its persisted asset ID changed', async () => {
    const { ownerId, itemId, stub, now } = await fixture(true, `alpaca-asset-id-drift-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(
      stub, ownerId, 'response-rejected', 'captured-public', crypto.randomUUID(),
      { alpacaReplayFixture: syntheticAlpacaReplayFixture },
    );
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        'INSERT INTO price_provider_identities(listing_key, data_provider, identity_scheme, identity_value, issuer_name, ' +
          'symbol, exchange, mic, currency, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        original.listingKey, 'alpaca', 'ALPACA_ASSET_ID', '00000000-0000-4000-8000-000000000002',
        'Apple Inc. Common Stock', 'AAPL', 'NASDAQ', 'XNAS', 'USD', now,
      );
    });

    await runPriceWork(stub, Date.parse('2026-10-05T15:00:00.000Z'), original.listingKey);
    const state = await request<{
      priceEvents: unknown[];
      priceWork: Array<{ status: string; error_code: string | null }>;
      syntheticAlpacaHttpRequests: number;
    }>(stub, '__test/inspect');
    expect(state.body.syntheticAlpacaHttpRequests).toBe(3);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', error_code: 'provider_data_invalid' });
  }, 15_000);

  it.each([
    { chainFixture: 'third-success', finalProvider: 'twelvedata', denied: ['alpaca'] },
    { chainFixture: 'fourth-success', finalProvider: 'finnhub', denied: ['alpaca', 'twelvedata'] },
  ] as const)(
    'continues the ordered provider chain through $finalProvider and persists prior provider denials',
    async ({ chainFixture, finalProvider, denied }) => {
      const { ownerId, itemId, stub } = await fixture(true, `price-chain-${chainFixture}-${crypto.randomUUID()}`);
      await configureAlphaAlpacaFallback(stub, ownerId, 'response-rejected', 'hit', crypto.randomUUID(), { chainFixture });
      const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
      const sibling = await request<{ result: { id: string } }>(
        stub,
        'create-price-rule',
        priceRuleBody(ownerId, itemId, Date.now() + 48 * 60 * 60_000, {
          symbol: 'AAPL', displayName: 'Apple Inc.',
          savedSecurityIdentity: { type: 'FIGI', value: 'TEST-AAPL-FIGI-2026', issuerName: 'Apple Inc.' },
          threshold: '500', versionId: 'future-aapl-v3', versionNo: 3,
          strategySnapshot: 'Future AAPL strategy.', channels: [],
        }),
      );
      expect(sibling.status).toBe(200);
      await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec(
          "UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?",
          Date.parse('2026-10-01T13:00:00.000Z'), sibling.body.result.id,
        );
      });

      await runPriceWork(stub, Date.parse('2026-10-05T15:00:00.000Z'), original.listingKey);
      let state = await request<{
        priceEvents: Array<{ data_provider: string; rule_id: string }>;
        priceWork: Array<{ status: string; error_code: string | null; error_summary: string | null }>;
        priceRules: Array<{ state: string; blocked_reason: string | null }>;
        providerIdentities: Array<{ data_provider: string; identity_scheme: string; identity_value: string }>;
        providerCallOrder: string[];
        persistentlyUnavailableProviders: string[];
        syntheticAlpacaProviderRequests: number;
        syntheticTwelveDataProviderRequests: number;
        syntheticFinnhubProviderRequests: number;
      }>(stub, '__test/inspect');
      expect(state.body.priceEvents, JSON.stringify({
        work: state.body.priceWork,
        rules: state.body.priceRules,
        identities: state.body.providerIdentities,
        callOrder: state.body.providerCallOrder,
        denied: state.body.persistentlyUnavailableProviders,
        twelvedataRequests: state.body.syntheticTwelveDataProviderRequests,
      })).toEqual([expect.objectContaining({
        data_provider: finalProvider, rule_id: original.ruleId,
      })]);
      expect(state.body.persistentlyUnavailableProviders).toEqual(expect.arrayContaining([...denied]));
      expect(state.body.persistentlyUnavailableProviders).toHaveLength(denied.length);
      expect(state.body.providerCallOrder).toEqual(
        finalProvider === 'twelvedata'
          ? ['alpha-vantage', 'alpaca', 'twelvedata']
          : ['alpha-vantage', 'alpaca', 'twelvedata', 'finnhub'],
      );

      await runPriceWork(stub, Date.parse('2026-10-06T20:15:00.000Z'), original.listingKey);
      state = await request(stub, '__test/inspect') as typeof state;
      expect(state.body.priceEvents).toHaveLength(1);
      expect(state.body.providerCallOrder.slice(finalProvider === 'twelvedata' ? 3 : 4)).toEqual(
        finalProvider === 'twelvedata' ? ['alpha-vantage', 'twelvedata'] : ['alpha-vantage', 'finnhub'],
      );
      expect(state.body.syntheticAlpacaProviderRequests).toBe(1);
      expect(state.body.syntheticTwelveDataProviderRequests).toBe(finalProvider === 'twelvedata' ? 4 : 1);
      expect(state.body.syntheticFinnhubProviderRequests).toBe(finalProvider === 'finnhub' ? 4 : 0);
    },
  );

  it('keeps an earlier Alpha transient deadline after Alpaca records a persistent denial', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-chain-retry-deadline-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'transient', 'credential-denied');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const now = Date.now();

    await runPriceWork(stub, now, original.listingKey);
    const state = await request<{
      priceEvents: unknown[];
      priceWork: Array<{ status: string; error_code: string | null; error_summary: string | null; next_check_at: number }>;
      providerCallOrder: string[];
      persistentlyUnavailableProviders: string[];
      providerCooldownUntil: number | null;
      alarm: number | null;
      inboxCount: number;
      notificationCount: number;
      deliveries: unknown[];
    }>(stub, '__test/inspect');

    expect(state.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
    expect(state.body.persistentlyUnavailableProviders).toEqual(['alpaca']);
    expect(state.body.providerCooldownUntil).toBeGreaterThan(now);
    expect(state.body.priceWork[0]).toMatchObject({ status: 'active', error_code: 'provider_credentials_rejected' });
    expect(state.body.priceWork[0]?.next_check_at).toBe(state.body.providerCooldownUntil);
    expect(state.body.alarm).toBe(state.body.providerCooldownUntil);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.inboxCount).toBe(0);
    expect(state.body.notificationCount).toBe(0);
    expect(state.body.deliveries).toHaveLength(0);
  }, 15_000);

  it('keeps the Alpha recovery deadline after Alpaca rejects its response, then emits the original event once', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-response-reject-chain-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'transient', 'response-rejected');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const now = Date.now();

    await runPriceWork(stub, now, original.listingKey);
    const first = await request<{
      priceEvents: unknown[];
      priceWork: Array<{ status: string; next_check_at: number; error_code: string | null }>;
      providerCallOrder: string[];
      alarm: number | null;
      inboxCount: number;
      notificationCount: number;
      deliveries: unknown[];
    }>(stub, '__test/inspect');
    const alphaDeadline = await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return Number(sql.exec<{ value: string }>(
        "SELECT value FROM dispatcher_meta WHERE key = 'alpha_vantage_next_permitted_at'",
      ).toArray()[0]?.value);
    });

    expect(first.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
    expect(first.body.priceEvents).toHaveLength(0);
    expect(first.body.priceWork[0]).toMatchObject({ status: 'active', error_code: 'provider_response_rejected' });
    expect(first.body.priceWork[0]?.next_check_at).toBe(alphaDeadline);
    expect(first.body.alarm).toBe(alphaDeadline);
    expect(alphaDeadline).toBeGreaterThanOrEqual(now + 5 * 60_000);
    expect(first.body.inboxCount).toBe(0);
    expect(first.body.notificationCount).toBe(0);
    expect(first.body.deliveries).toHaveLength(0);

    await configureAlphaAlpacaFallback(stub, ownerId, 'hit', 'response-rejected');
    await runPriceWork(stub, alphaDeadline + 1_000, original.listingKey);
    let recovered = await request<{
      priceEvents: Array<Record<string, unknown> & {
        id: string; rule_id: string; rule_revision: number; session_date: string;
        threshold: string; version_no: number; strategy_snapshot: string; data_provider: string;
      }>;
      providerCallOrder: string[];
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
      inboxCount: number;
      notificationCount: number;
      deliveries: Array<{ state: string }>;
    }>(stub, '__test/inspect');
    const event = recovered.body.priceEvents[0]!;
    expect(recovered.body.providerCallOrder).toEqual(['alpha-vantage']);
    expect(recovered.body.syntheticAlphaHttpRequests).toBe(3);
    expect(recovered.body.syntheticAlpacaHttpRequests).toBe(0);
    expect(event).toMatchObject({
      rule_id: original.ruleId, rule_revision: 1, session_date: '2026-10-01',
      threshold: '1', version_no: 2, strategy_snapshot: 'Original AAPL V2 strategy.',
      data_provider: 'alpha-vantage',
    });
    expect(recovered.body.inboxCount).toBe(1);
    expect(recovered.body.notificationCount).toBe(1);
    expect(recovered.body.deliveries).toEqual([expect.objectContaining({ state: 'pending' })]);
    await runInDurableObject(stub, async (_instance, storage) => {
      const sql = (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec('UPDATE email_deliveries SET next_attempt_at = ? WHERE idempotency_key = ?',
        Date.now() - 1, `price-${event.id}`);
      await storage.storage.setAlarm(Date.now() - 1);
    });
    await retryFakeEmailToAcceptance(stub, `price-${event.id}`);
    expect(await latestEmailDelivery(stub)).toMatchObject({
      state: 'accepted', idempotency_key: `price-${event.id}`,
    });
    await runPriceWork(stub, alphaDeadline + 60_000, original.listingKey);
    recovered = await request(stub, '__test/inspect') as typeof recovered;
    expect(recovered.body.priceEvents).toHaveLength(1);
    expect(recovered.body.inboxCount).toBe(1);
    expect(recovered.body.notificationCount).toBe(1);
    expect(recovered.body.deliveries).toEqual([expect.objectContaining({ state: 'accepted' })]);
  }, 20_000);

  it.each([
    { alpacaFixture: 'transport', retryMs: 10 * 60_000 },
    { alpacaFixture: 'unreadable-json', retryMs: 5 * 60_000 },
  ] as const)(
    'keeps Alpaca $alpacaFixture active until its exact retry and capacity deadlines, then recovers once',
    async ({ alpacaFixture, retryMs }) => {
      const { ownerId, itemId, stub } = await fixture(true, `f010-nonglobal-retry-${alpacaFixture}-${crypto.randomUUID()}`);
      await configureAlphaAlpacaFallback(stub, ownerId, 'response-rejected', alpacaFixture);
      const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
      const now = Date.now();
      const priorReservationAt = now - 23 * 60 * 60_000;
      const capacityReadyAt = priorReservationAt + 24 * 60 * 60_000 + 1_000;

      await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec(
          "INSERT INTO dispatcher_meta(key, value) VALUES ('price_request_reservations_alpaca', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          JSON.stringify([{ at: priorReservationAt, count: 7 }]),
        );
      });

      await runPriceWork(stub, now, original.listingKey);
      const first = await request<{
        priceEvents: unknown[];
        priceWork: Array<{ status: string; error_code: string | null; next_check_at: number }>;
        providerCallOrder: string[];
        providerRequestsReservedByProvider: Record<string, number>;
        providerCooldownUntil: number | null;
        alpacaCooldownUntil: number | null;
        alarm: number | null;
        inboxCount: number;
        notificationCount: number;
        deliveries: unknown[];
      }>(stub, '__test/inspect');
      const alpacaRetry = await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        const key = `daily_provider_retry_v1:alpaca:${encodeURIComponent(original.listingKey)}`;
        return JSON.parse(sql.exec<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', key,
        ).toArray()[0]!.value) as { attempts: number; exhausted: boolean; nextAllowedAt: number | null };
      });

      expect(first.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
      expect(first.body.priceWork).toEqual([expect.objectContaining({
        status: 'active', error_code: 'request_budget', next_check_at: capacityReadyAt,
      })]);
      expect(capacityReadyAt).toBeGreaterThan(now + retryMs);
      expect(first.body.alarm).toBe(capacityReadyAt);
      expect(first.body.providerCooldownUntil).toBeNull();
      expect(first.body.alpacaCooldownUntil).toBeNull();
      expect(first.body.providerRequestsReservedByProvider).toEqual({
        'alpha-vantage': 3, alpaca: 14, twelvedata: 0, finnhub: 0,
      });
      expect(alpacaRetry).toMatchObject({ attempts: 1, exhausted: false, nextAllowedAt: now + retryMs });
      expect(first.body.priceEvents).toHaveLength(0);
      expect(first.body.inboxCount).toBe(0);
      expect(first.body.notificationCount).toBe(0);
      expect(first.body.deliveries).toHaveLength(0);

      await configureAlphaAlpacaFallback(stub, ownerId, 'response-rejected', 'hit');
      await runPriceWork(stub, capacityReadyAt + 1, original.listingKey);
      const recovered = await request<{
        priceEvents: Array<Record<string, unknown> & {
          id: string; rule_id: string; rule_revision: number; session_date: string;
          threshold: string; version_no: number; strategy_snapshot: string; data_provider: string;
        }>;
        providerCallOrder: string[];
        inboxCount: number;
        notificationCount: number;
        deliveries: Array<{ state: string }>;
      }>(stub, '__test/inspect');
      const event = recovered.body.priceEvents[0]!;
      expect(recovered.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
      expect(event).toMatchObject({
        rule_id: original.ruleId, rule_revision: 1, session_date: '2026-10-01',
        threshold: '1', version_no: 2, strategy_snapshot: 'Original AAPL V2 strategy.',
        data_provider: 'alpaca',
      });
      expect(recovered.body.priceEvents).toHaveLength(1);
      expect(recovered.body.inboxCount).toBe(1);
      expect(recovered.body.notificationCount).toBe(1);
      expect(recovered.body.deliveries).toEqual([expect.objectContaining({ state: 'pending' })]);
      await runInDurableObject(stub, async (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec('UPDATE email_deliveries SET next_attempt_at = ? WHERE idempotency_key = ?',
          Date.now() - 1, `price-${event.id}`);
        await state.storage.setAlarm(Date.now() - 1);
      });
      await retryFakeEmailToAcceptance(stub, `price-${event.id}`);
      await runDurableObjectAlarm(stub);

      const repeated = await request<typeof recovered.body>(stub, '__test/inspect');
      expect(repeated.body.priceEvents).toHaveLength(1);
      expect(repeated.body.inboxCount).toBe(1);
      expect(repeated.body.notificationCount).toBe(1);
      expect(repeated.body.deliveries).toEqual([expect.objectContaining({ state: 'accepted' })]);
    }, 20_000,
  );

  it('chooses an earlier Alpha recovery deadline over a longer Alpaca retry-after', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-earlier-alpha-deadline-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'transient', 'quota');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const now = Date.now();

    await runPriceWork(stub, now, original.listingKey);
    const state = await request<{
      priceEvents: unknown[];
      priceWork: Array<{ status: string; next_check_at: number }>;
      providerCallOrder: string[];
      alarm: number | null;
    }>(stub, '__test/inspect');
    const deadlines = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      const values = sql.exec<{ key: string; value: string }>(
        "SELECT key, value FROM dispatcher_meta WHERE key IN ('alpha_vantage_next_permitted_at', 'alpaca_next_permitted_at')",
      ).toArray();
      return Object.fromEntries(values.map((row) => [row.key, Number(row.value)]));
    });
    const alphaDeadline = deadlines.alpha_vantage_next_permitted_at as number;
    const alpacaDeadline = deadlines.alpaca_next_permitted_at as number;

    expect(state.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
    expect(alphaDeadline).toBeGreaterThanOrEqual(now + 5 * 60_000);
    expect(alpacaDeadline).toBeGreaterThan(alphaDeadline);
    expect(state.body.priceWork[0]).toMatchObject({ status: 'active', next_check_at: alphaDeadline });
    expect(state.body.alarm).toBe(alphaDeadline);
    expect(state.body.priceEvents).toHaveLength(0);
  }, 15_000);

  it('keeps an unexhausted Alpha opportunity after Alpaca exhausts its per-listing retries', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-provider-retry-exhaustion-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'transient', 'transport');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const baseNow = Date.now();
    await runPriceWork(stub, baseNow, original.listingKey);
    const alphaRecoveryAt = baseNow + 10 * 60 * 60_000;

    for (let attempt = 2; attempt <= 3; attempt += 1) {
      const retryNow = await runInDurableObject(stub, (_instance, durableState) => {
        const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        const key = `daily_provider_retry_v1:alpaca:${encodeURIComponent(original.listingKey)}`;
        const stored = sql.exec<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', key,
        ).toArray()[0]?.value;
        if (!stored) return baseNow + attempt * 61_000;
        const prior = JSON.parse(stored) as { nextAllowedAt?: number | null };
        return Math.max(baseNow + attempt * 61_000, (prior.nextAllowedAt ?? baseNow) + 1_000);
      });
      await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec(
          "UPDATE dispatcher_meta SET value = ? WHERE key = 'alpha_vantage_next_permitted_at'",
          String(alphaRecoveryAt),
        );
        sql.exec(
          "INSERT INTO dispatcher_meta(key, value) VALUES ('alpaca_next_permitted_at', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value', String(retryNow - 1),
        );
        const retryKey = `daily_provider_retry_v1:alpaca:${encodeURIComponent(original.listingKey)}`;
        const storedRetry = sql.exec<{ value: string }>(
          'SELECT value FROM dispatcher_meta WHERE key = ?', retryKey,
        ).toArray()[0]?.value;
        if (storedRetry) {
          const retry = JSON.parse(storedRetry) as Record<string, unknown>;
          retry.nextAllowedAt = retryNow - 1;
          sql.exec('UPDATE dispatcher_meta SET value = ? WHERE key = ?', JSON.stringify(retry), retryKey);
        }
        sql.exec('DELETE FROM dispatcher_meta WHERE key = ?', 'price_request_reservations_alpaca');
        sql.exec(
          'UPDATE price_listing_work SET next_check_at = ?, claim_token = NULL, claim_until = NULL WHERE listing_key = ?',
          retryNow, original.listingKey,
        );
      });
      await runPriceWork(stub, retryNow, original.listingKey);
    }

    const state = await request<{
      priceEvents: unknown[];
      priceWork: Array<{ status: string; next_check_at: number }>;
      priceRules: Array<{ state: string; revision: number }>;
      providerCallOrder: string[];
      alarm: number | null;
      inboxCount: number;
      notificationCount: number;
      deliveries: unknown[];
    }>(stub, '__test/inspect');
    const retryState = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      const key = `daily_provider_retry_v1:alpaca:${encodeURIComponent(original.listingKey)}`;
      return JSON.parse(sql.exec<{ value: string }>(
        'SELECT value FROM dispatcher_meta WHERE key = ?', key,
      ).toArray()[0]!.value) as { attempts: number; exhausted: boolean };
    });

    expect(retryState).toMatchObject({ version: 1, attempts: 3, exhausted: true });
    expect(state.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca', 'alpaca', 'alpaca']);
    expect(state.body.priceWork[0]).toMatchObject({ status: 'active', next_check_at: alphaRecoveryAt });
    expect(state.body.alarm).toBeLessThan(alphaRecoveryAt);
    expect(state.body.priceRules).toEqual([expect.objectContaining({ state: 'active', revision: 1 })]);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.inboxCount).toBe(0);
    expect(state.body.notificationCount).toBe(0);
    expect(state.body.deliveries).toHaveLength(0);
    await deliverSimulatedPriceAlert(stub, alphaRecoveryAt - 1);
    await request(stub, '__test/run-alarm');
    const inbox = await request<{ result: { items: { title: string; deepLink: string }[] } }>(stub, 'list-inbox', { ownerId });
    expect(inbox.body.result.items).toEqual([expect.objectContaining({ title: 'Price checks are delayed', deepLink: '/items/' + itemId })]);
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec("UPDATE price_rules SET state='blocked', updated_at=? WHERE item_id=?", Date.now() - 1, itemId);
    });
    await request(stub, '__test/run-alarm');
    await request(stub, '__test/run-alarm');
    const escalated = await request<{ result: { items: { title: string }[] } }>(stub, 'list-inbox', { ownerId });
    expect(escalated.body.result.items.map(item => item.title).sort()).toEqual([
      'Price checks are delayed', 'Price monitoring is blocked',
    ]);
  }, 20_000);

  it('uses the earliest deadline across Alpha, Alpaca, and a capacity-limited Twelve Data source', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-third-provider-capacity-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'transient-long', 'quota', crypto.randomUUID(), {
      chainFixture: 'third-capacity',
    });
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const now = Date.now();
    const capacityReservationAt = now - 22 * 60 * 60_000;
    const twelveDataDeadline = capacityReservationAt + 24 * 60 * 60_000 + 1_000;
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'price_request_reservations_twelvedata', JSON.stringify([{ at: capacityReservationAt, count: 17 }]),
      );
    });

    await runPriceWork(stub, now, original.listingKey);
    const state = await request<{
      priceEvents: unknown[];
      priceWork: Array<{ status: string; next_check_at: number; error_code: string | null }>;
      providerCallOrder: string[];
      syntheticTwelveDataProviderRequests: number;
      alarm: number | null;
      inboxCount: number;
      notificationCount: number;
      deliveries: unknown[];
    }>(stub, '__test/inspect');
    const deadlines = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return Object.fromEntries(sql.exec<{ key: string; value: string }>(
        "SELECT key, value FROM dispatcher_meta WHERE key IN ('alpha_vantage_next_permitted_at', 'alpaca_next_permitted_at')",
      ).toArray().map((row) => [row.key, Number(row.value)]));
    });

    expect(state.body.providerCallOrder).toEqual(['alpha-vantage', 'alpaca']);
    expect(state.body.syntheticTwelveDataProviderRequests).toBe(0);
    expect(deadlines.alpha_vantage_next_permitted_at).toBeGreaterThan(twelveDataDeadline);
    expect(deadlines.alpaca_next_permitted_at).toBeGreaterThan(twelveDataDeadline);
    expect(state.body.priceWork[0]).toMatchObject({ status: 'active', next_check_at: twelveDataDeadline });
    expect(state.body.priceWork[0]?.error_code).toBe('request_budget');
    expect(state.body.alarm).toBe(twelveDataDeadline);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.inboxCount).toBe(0);
    expect(state.body.notificationCount).toBe(0);
    expect(state.body.deliveries).toHaveLength(0);
  }, 15_000);

  it('revalidates a corrected Alpaca denial without a provider call, then resumes one normal check', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-provider-revalidation-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'response-rejected', 'credential-denied-once');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    await runPriceWork(stub, Date.now(), original.listingKey);

    let state = await request<{
      priceEvents: Array<Record<string, unknown> & { id: string; session_date: string; data_provider: string; version_no: number }>;
      priceWork: Array<{ status: string; error_code: string | null; error_summary: string | null; next_check_at: number | null }>;
      priceRules: Array<{ id: string; state: string; revision: number }>;
      persistentlyUnavailableProviders: string[];
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
      inboxCount: number;
      notificationCount: number;
      deliveries: Array<{ state: string; attempt_count: number }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', error_code: 'provider_credentials_rejected' });
    expect(state.body.persistentlyUnavailableProviders).toEqual(['alpaca']);
    expect(state.body.priceEvents).toHaveLength(0);

    const savedCause = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      const rule = sql.exec<{
        id: string; revision: number; state: string; owner_id: string; simulation: number; data_provider: string;
        security_identity_type: string; security_identity_value: string; expected_issuer_name: string;
      }>(
        'SELECT id, revision, state, owner_id, simulation, data_provider, security_identity_type, ' +
          'security_identity_value, expected_issuer_name FROM price_rules WHERE id = ?', original.ruleId,
      ).toArray()[0]!;
      const work = sql.exec<{
        error_code: string; error_summary: string; data_provider: string; security_identity_type: string;
        security_identity_value: string; expected_issuer_name: string;
      }>(
        'SELECT error_code, error_summary, data_provider, security_identity_type, security_identity_value, ' +
          'expected_issuer_name FROM price_listing_work WHERE listing_key = ?', original.listingKey,
      ).toArray()[0]!;
      const item = sql.exec<{ owner_id: string; state: string }>(
        'SELECT owner_id, state FROM scheduler_items WHERE item_id = ?',
        sql.exec<{ item_id: string }>('SELECT item_id FROM price_rules WHERE id = ?', original.ruleId).toArray()[0]!.item_id,
      ).toArray()[0]!;
      const value = sql.exec<{ value: string }>(
        'SELECT value FROM dispatcher_meta WHERE key = ?',
        `daily_rule_block_cause_v1:${encodeURIComponent(rule.id)}:${rule.revision}`,
      ).toArray()[0]?.value;
      return { rule, work, item, cause: value ? JSON.parse(value) as Record<string, unknown> : null };
    });
    expect(savedCause.rule).toMatchObject({
      state: 'blocked', owner_id: ownerId, simulation: 0, data_provider: 'alpha-vantage', security_identity_type: 'FIGI',
      security_identity_value: 'TEST-AAPL-FIGI-2026', expected_issuer_name: 'Apple Inc.',
    });
    expect(savedCause.work).toMatchObject({
      data_provider: 'alpha-vantage', security_identity_type: 'FIGI',
      security_identity_value: 'TEST-AAPL-FIGI-2026', expected_issuer_name: 'Apple Inc.',
    });
    expect(savedCause.item).toEqual({ owner_id: ownerId, state: 'active' });
    expect(savedCause.work).toMatchObject({ error_code: 'provider_credentials_rejected' });
    expect(savedCause.cause).toMatchObject({
      version: 1, provider: 'alpaca', category: 'provider_credentials_rejected',
      diagnosticSummary: savedCause.work.error_summary, revision: 1,
    });

    const unconfirmed = await request(stub, 'revalidate-daily-provider-denial', {
      provider: 'alpaca', confirmCorrectedConfiguration: false, now: Date.now(),
    });
    expect(unconfirmed.status).toBe(422);

    const beforeRevalidationCounts = [state.body.syntheticAlphaHttpRequests, state.body.syntheticAlpacaHttpRequests];
    const revalidationNow = Date.now();
    const cleared = await request<{ result: {
      cleared: boolean; provider: string; category: string; requeuedListingCount: number; requeuedRuleCount: number;
      skippedBlockedRuleCount: number;
    } }>(stub, 'revalidate-daily-provider-denial', {
      provider: 'alpaca', confirmCorrectedConfiguration: true, now: revalidationNow,
    });
    expect(cleared.status).toBe(200);
    const ruleAfterRevalidation = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{ state: string; revision: number }>(
        'SELECT state, revision FROM price_rules WHERE id = ?', original.ruleId,
      ).toArray()[0];
    });
    expect(ruleAfterRevalidation).toMatchObject({ state: 'active', revision: 1 });
    expect(cleared.body.result).toMatchObject({
      cleared: true, provider: 'alpaca', category: 'provider_credentials_rejected',
      requeuedListingCount: 1, requeuedRuleCount: 1, skippedBlockedRuleCount: 0,
    });
    state = await request(stub, '__test/inspect') as typeof state;
    expect(state.body.persistentlyUnavailableProviders).toEqual([]);
    expect(state.body.priceWork[0]).toMatchObject({ status: 'active', error_code: 'provider_revalidated' });
    expect(state.body.priceWork[0]?.next_check_at).toBeGreaterThan(revalidationNow);
    expect([state.body.syntheticAlphaHttpRequests, state.body.syntheticAlpacaHttpRequests]).toEqual(beforeRevalidationCounts);
    expect(state.body.priceRules[0]).toMatchObject({ id: original.ruleId, state: 'active', revision: 1 });

    for (let attempt = 0; attempt < 4 && state.body.priceEvents.length === 0; attempt += 1) {
      const work = state.body.priceWork[0];
      if (!work || work.status !== 'active' || work.next_check_at === null) break;
      await runPriceWork(stub, Math.max(work.next_check_at, Date.now() + 1), original.listingKey);
      state = await request(stub, '__test/inspect') as typeof state;
    }
    expect(state.body.priceEvents).toHaveLength(1);
    expect(state.body.priceEvents[0]).toMatchObject({
      session_date: '2026-10-01', data_provider: 'alpaca', version_no: 2,
    });
    expect(state.body.inboxCount).toBe(1);
    expect(state.body.notificationCount).toBe(1);
    expect(state.body.deliveries).toHaveLength(1);
    await runInDurableObject(stub, async (_instance, storage) => {
      const sql = (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec('UPDATE email_deliveries SET next_attempt_at = ? WHERE idempotency_key = ?', Date.now() - 1,
        `price-${state.body.priceEvents[0]!.id}`);
      await storage.storage.setAlarm(Date.now() - 1);
    });
    await retryFakeEmailToAcceptance(stub, `price-${state.body.priceEvents[0]!.id}`);
    await runPriceWork(stub, Date.now() + 60_000, original.listingKey);
    const repeated = await request(stub, '__test/inspect') as typeof state;
    expect(repeated.body.priceEvents).toHaveLength(1);
    expect(repeated.body.inboxCount).toBe(1);
    expect(repeated.body.notificationCount).toBe(1);
    expect(repeated.body.deliveries).toHaveLength(1);
  }, 20_000);

  it('revalidates only the rule with the exact provider cause and revision', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-matching-provider-revalidation-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'response-rejected', 'credential-denied-once');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const futureActivation = Date.now() + 48 * 60 * 60_000;
    const createSiblingRule = async (targetItemId: string, versionNo: number, strategy: string) => {
      const created = await request<{ result: { id: string; state: string; revision: number } }>(
        stub, 'create-price-rule', priceRuleBody(ownerId, targetItemId, futureActivation, {
          symbol: 'AAPL', displayName: 'Apple Inc.',
          savedSecurityIdentity: { type: 'FIGI', value: 'TEST-AAPL-FIGI-2026', issuerName: 'Apple Inc.' },
          threshold: String(100 + versionNo), versionId: `aapl-v${versionNo}`, versionNo,
          strategySnapshot: strategy, channels: [],
        }),
      );
      expect(created.status).toBe(200);
      return created.body.result.id;
    };
    const unrelatedId = await createSiblingRule(itemId, 3, 'Unrelated cause strategy.');
    const pausedId = await createSiblingRule(itemId, 4, 'Paused strategy.');
    const disabledId = await createSiblingRule(itemId, 5, 'Disabled strategy.');
    const triggeredId = await createSiblingRule(itemId, 6, 'Triggered strategy.');

    const deletedItemId = crypto.randomUUID();
    const now = Date.now();
    await testEnv.DB.prepare(
      'INSERT INTO investment_items(id, user_id, symbol, display_name, asset_type, currency, status, timezone, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(deletedItemId, ownerId, 'AAPL', 'Apple Inc.', 'stock', 'USD', 'watching', 'Europe/Kyiv', now, now).run();
    const deletedItemRuleId = await createSiblingRule(deletedItemId, 7, 'Deleted item strategy.');

    await runPriceWork(stub, now, original.listingKey);
    await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      const causeKey = (ruleId: string) => `daily_rule_block_cause_v1:${encodeURIComponent(ruleId)}:1`;
      sql.exec('UPDATE price_rules SET blocked_reason = ? WHERE id = ?', 'Preserve unrelated cause reason.', unrelatedId);
      sql.exec(
        'UPDATE dispatcher_meta SET value = ? WHERE key = ?',
        JSON.stringify({
          version: 1, provider: 'alpha-vantage', category: 'provider_access_forbidden',
          diagnosticSummary: 'Daily price source failure: provider=alpha-vantage; category=provider_access_forbidden;',
          revision: 1,
        }), causeKey(unrelatedId),
      );
      for (const [ruleId, state, reason] of [
        [pausedId, 'paused', 'Preserve paused rule.'],
        [disabledId, 'disabled', 'Preserve disabled rule.'],
        [triggeredId, 'triggered', 'Preserve triggered rule.'],
      ] as const) {
        sql.exec('UPDATE price_rules SET state = ?, blocked_reason = ? WHERE id = ?', state, reason, ruleId);
      }
      sql.exec('UPDATE price_rules SET blocked_reason = ? WHERE id = ?', 'Preserve deleted-item rule.', deletedItemRuleId);
      sql.exec("UPDATE scheduler_items SET state = 'deleted' WHERE item_id = ?", deletedItemId);
    });

    const before = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{
        id: string; state: string; revision: number; blocked_reason: string | null; first_session_date: string;
        version_id: string; strategy_snapshot: string; processed_through_session_date: string | null;
      }>(
        'SELECT id, state, revision, blocked_reason, first_session_date, version_id, strategy_snapshot, ' +
          'processed_through_session_date FROM price_rules WHERE id IN (?, ?, ?, ?, ?, ?) ORDER BY id',
        original.ruleId, unrelatedId, pausedId, disabledId, triggeredId, deletedItemRuleId,
      ).toArray();
    });
    const beforeState = await request<{
      syntheticAlphaHttpRequests: number; syntheticAlpacaHttpRequests: number; priceEvents: unknown[];
      inboxCount: number; notificationCount: number; deliveries: unknown[];
    }>(stub, '__test/inspect');

    const revalidationNow = Date.now();
    const revalidated = await request<{ result: {
      cleared: boolean; requeuedListingCount: number; requeuedRuleCount: number; skippedBlockedRuleCount: number;
    } }>(stub, 'revalidate-daily-provider-denial', {
      provider: 'alpaca', confirmCorrectedConfiguration: true, now: revalidationNow,
    });
    expect(revalidated.status).toBe(200);
    expect(revalidated.body.result).toMatchObject({
      cleared: true, requeuedListingCount: 1, requeuedRuleCount: 1, skippedBlockedRuleCount: 2,
    });

    const after = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{
        id: string; state: string; revision: number; blocked_reason: string | null; first_session_date: string;
        version_id: string; strategy_snapshot: string; processed_through_session_date: string | null;
      }>(
        'SELECT id, state, revision, blocked_reason, first_session_date, version_id, strategy_snapshot, ' +
          'processed_through_session_date FROM price_rules WHERE id IN (?, ?, ?, ?, ?, ?) ORDER BY id',
        original.ruleId, unrelatedId, pausedId, disabledId, triggeredId, deletedItemRuleId,
      ).toArray();
    });
    const afterState = await request<typeof beforeState.body>(stub, '__test/inspect');
    const beforeUnrelated = before.filter((rule) => rule.id !== original.ruleId);
    const afterUnrelated = after.filter((rule) => rule.id !== original.ruleId);

    expect(afterUnrelated).toEqual(beforeUnrelated);
    expect(after.find((rule) => rule.id === original.ruleId)).toMatchObject({ state: 'active', revision: 1 });
    expect(afterState.body.syntheticAlphaHttpRequests).toBe(beforeState.body.syntheticAlphaHttpRequests);
    expect(afterState.body.syntheticAlpacaHttpRequests).toBe(beforeState.body.syntheticAlpacaHttpRequests);
    expect(afterState.body.priceEvents).toHaveLength(0);
    expect(afterState.body.inboxCount).toBe(0);
    expect(afterState.body.notificationCount).toBe(0);
    expect(afterState.body.deliveries).toHaveLength(0);
  }, 20_000);

  it.each(['issuer-mismatch', 'empty-bars'] as const)(
    'does not use Alpaca to hide Alpha %s identity or data-safety failures', async (alphaFixture) => {
      const { ownerId, itemId, stub } = await fixture(true, `f010-no-conceal-${alphaFixture}-${crypto.randomUUID()}`);
      await configureAlphaAlpacaFallback(stub, ownerId, alphaFixture, 'production-http');
      await createDueAaplAlarmRule(stub, ownerId, itemId);

      await runDurableObjectAlarm(stub);
      const state = await request<{
        priceEvents: unknown[];
        syntheticAlphaHttpRequests: number;
        syntheticAlpacaProviderRequests: number;
        syntheticAlpacaHttpRequests: number;
        syntheticAlpacaEvaluations: number;
        priceWork: Array<{ status: string; error_code: string | null }>;
      }>(stub, '__test/inspect');
      expect(state.body.syntheticAlphaHttpRequests).toBe(alphaFixture === 'issuer-mismatch' ? 2 : 3);
      expect(state.body.syntheticAlpacaProviderRequests).toBe(0);
      expect(state.body.syntheticAlpacaHttpRequests).toBe(0);
      expect(state.body.syntheticAlpacaEvaluations).toBe(0);
      expect(state.body.priceEvents).toHaveLength(0);
      expect(state.body.priceWork).toEqual([expect.objectContaining(
        alphaFixture === 'issuer-mismatch'
          ? { status: 'blocked', error_code: 'provider_data_invalid' }
          : { status: 'active', error_code: 'coverage_gap' },
      )]);
    }, 15_000,
  );

  it('F008 resumes the primary after its persisted cooldown while keeping the same active listing work', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-provider-return-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'nonhit', 'hit');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId, '500');
    const cooldownUntil = Date.now() + 30 * 60_000;
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'alpha_vantage_next_permitted_at', String(cooldownUntil),
      );
      sql.exec('UPDATE price_listing_work SET next_check_at = ? WHERE listing_key = ?', Date.now() - 1, original.listingKey);
      await state.storage.setAlarm(Date.now() + 1_000);
    });

    await runDurableObjectAlarm(stub);
    let state = await request<{
      priceWork: Array<{ data_provider: string; status: string }>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaProviderRequests: number;
      providerRequestsReservedByProvider: Record<string, number>;
      priceEvents: unknown[];
    }>(stub, '__test/inspect');
    expect(state.body.priceWork).toEqual([expect.objectContaining({ data_provider: 'alpha-vantage', status: 'active' })]);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(state.body.syntheticAlphaHttpRequests).toBe(0);
    expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 0, alpaca: 7, twelvedata: 0, finnhub: 0 });
    expect(state.body.priceEvents).toHaveLength(0);

    const resumeAt = futurePriceCheck().runAt;
    await runInDurableObject(stub, async (_instance, storage) => {
      const sql = (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec('UPDATE dispatcher_meta SET value = ? WHERE key = ?', String(resumeAt - 1), 'alpha_vantage_next_permitted_at');
      sql.exec(
        'UPDATE price_listing_work SET next_check_at = ?, claim_token = NULL, claim_until = NULL WHERE listing_key = ?',
        resumeAt - 1, original.listingKey,
      );
      await storage.storage.setAlarm(resumeAt - 1);
    });
    await runPriceWork(stub, resumeAt + 1_000, original.listingKey);
    state = await request<{
      priceWork: Array<{ data_provider: string; status: string }>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaProviderRequests: number;
      providerRequestsReservedByProvider: Record<string, number>;
      priceEvents: unknown[];
      providerCallOrder: string[];
    }>(stub, '__test/inspect');
    expect(state.body.priceWork).toEqual([expect.objectContaining({ data_provider: 'alpha-vantage', status: 'active' })]);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(state.body.syntheticAlphaHttpRequests, JSON.stringify(state.body)).toBe(3);
    expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 3, alpaca: 7, twelvedata: 0, finnhub: 0 });
    expect(state.body.priceEvents).toHaveLength(0);
  }, 15_000);

  it.each(['quota', 'transport', 'invalid-feed', 'adjusted-bars', 'wrong-session', 'wrong-issuer', 'malformed-splits', 'duplicate-session'] as const)(
    'F008 records Alpaca %s without creating an event or retry loop', async (alpacaFixture) => {
      const { ownerId, itemId, stub } = await fixture(true, `f008-fallback-${alpacaFixture}-${crypto.randomUUID()}`);
      await configureAlphaAlpacaFallback(stub, ownerId, 'quota', alpacaFixture);
      const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
      const now = Date.now();
      await runPriceWork(stub, now, original.listingKey);
      const state = await request<{
        priceWork: Array<{ data_provider: string; status: string; next_check_at: number | null; retry_count: number; error_code: string | null; error_summary: string | null }>;
        priceEvents: unknown[]; deliveries: unknown[]; inboxCount: number; notificationCount: number;
        providerRequestsReservedByProvider: Record<string, number>;
        providerCooldownUntil: number | null; alpacaCooldownUntil: number | null;
        alarm: number | null;
        syntheticAlphaHttpRequests: number;
        syntheticAlpacaProviderRequests: number;
      }>(stub, '__test/inspect');
      const expectedAlpacaCalls = alpacaFixture === 'malformed-splits' || alpacaFixture === 'quota' || alpacaFixture === 'transport' ? 1 : 2;
      expect(state.body.syntheticAlphaHttpRequests).toBe(1);
      expect(state.body.syntheticAlpacaProviderRequests).toBe(expectedAlpacaCalls);
      expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 3, alpaca: 7, twelvedata: 0, finnhub: 0 });
      expect(state.body.priceEvents).toHaveLength(0);
      expect(state.body.deliveries).toHaveLength(0);
      expect(state.body.inboxCount).toBe(0);
      expect(state.body.notificationCount).toBe(0);
      expect(state.body.providerCooldownUntil).toBeGreaterThan(Date.now());
      expect(state.body.priceWork).toHaveLength(1);
      expect(state.body.priceWork[0]?.data_provider).toBe('alpha-vantage');
      expect(state.body.priceWork[0]?.error_summary).not.toContain('synthetic-alpaca');
      if (alpacaFixture === 'quota') {
        expect(state.body.priceWork[0]).toMatchObject({ status: 'active', error_code: 'provider_burst_limit' });
        expect(state.body.alpacaCooldownUntil).toBeGreaterThan(Date.now());
        expect(state.body.priceWork[0]!.next_check_at).toBeLessThanOrEqual(state.body.alpacaCooldownUntil!);
      } else if (alpacaFixture === 'transport') {
        expect(state.body.priceWork[0]).toMatchObject({
          status: 'active', error_code: 'provider_transport_failure', next_check_at: now + 10 * 60_000,
        });
        expect(state.body.priceWork[0]!.next_check_at).toBeLessThan(state.body.providerCooldownUntil!);
        expect(state.body.alarm).toBe(state.body.priceWork[0]!.next_check_at);
        expect(state.body.alpacaCooldownUntil).toBeNull();
        const alpacaRetry = await runInDurableObject(stub, (_instance, storage) => {
          const sql = (storage.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
          const key = `daily_provider_retry_v1:alpaca:${encodeURIComponent(original.listingKey)}`;
          return JSON.parse(sql.exec<{ value: string }>('SELECT value FROM dispatcher_meta WHERE key = ?', key)
            .toArray()[0]!.value) as { attempts: number; exhausted: boolean; nextAllowedAt: number | null };
        });
        expect(alpacaRetry).toMatchObject({ attempts: 1, exhausted: false, nextAllowedAt: now + 10 * 60_000 });
        expect(state.body.providerRequestsReservedByProvider).toEqual({ 'alpha-vantage': 3, alpaca: 7, twelvedata: 0, finnhub: 0 });
      } else {
        expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', error_code: 'provider_data_invalid', next_check_at: null });
      }
    }, 15_000,
  );

  it('F008 discards a delayed Alpaca result after a concurrent disable', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-fallback-disable-race-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'quota', 'delayed-hit');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const runAt = Date.parse('2026-10-06T15:00:00.000Z');
    const running = runPriceWork(stub, runAt, original.listingKey);
    let fallbackStarted = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const state = await request<{ syntheticAlpacaProviderRequests: number }>(stub, '__test/inspect');
      if (state.body.syntheticAlpacaProviderRequests === 2) {
        fallbackStarted = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(fallbackStarted).toBe(true);

    const disabled = await request<{ result: { disabled: boolean; revision: number } }>(stub, 'disable-price-rule', {
      ownerId, ruleId: original.ruleId, revision: 1, now: runAt + 1_000,
    });
    expect(disabled.body.result).toEqual({ disabled: true, revision: 2 });
    await running;

    const state = await request<{
      priceEvents: unknown[]; priceRules: Array<{ id: string; state: string; revision: number }>;
      priceWork: unknown[]; deliveries: unknown[]; inboxCount: number; notificationCount: number;
      syntheticAlpacaProviderRequests: number;
    }>(stub, '__test/inspect');
    expect(state.body.priceRules).toEqual([expect.objectContaining({ id: original.ruleId, state: 'disabled', revision: 2 })]);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceWork).toHaveLength(0);
    expect(state.body.deliveries).toHaveLength(0);
    expect(state.body.inboxCount).toBe(0);
    expect(state.body.notificationCount).toBe(0);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
  }, 15_000);

  it('F008 does not apply a delayed Alpaca hit to a concurrently edited rule revision', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-fallback-edit-race-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'quota', 'delayed-hit');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const runAt = Date.parse('2026-10-06T15:00:00.000Z');
    const running = runPriceWork(stub, runAt, original.listingKey);
    let fallbackStarted = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const state = await request<{ syntheticAlpacaProviderRequests: number }>(stub, '__test/inspect');
      if (state.body.syntheticAlpacaProviderRequests === 2) {
        fallbackStarted = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(fallbackStarted).toBe(true);

    const edited = await request<{ result: { id: string; revision: number; threshold: string; versionNo: number } }>(
      stub,
      'update-price-rule',
      priceRuleBody(ownerId, itemId, runAt + 1_000, {
        ruleId: original.ruleId,
        revision: 1,
        symbol: 'AAPL',
        displayName: 'Apple Inc.',
        savedSecurityIdentity: { type: 'FIGI', value: 'TEST-AAPL-FIGI-2026', issuerName: 'Apple Inc.' },
        threshold: '9999',
        versionId: 'edited-aapl-v3',
        versionNo: 3,
        strategySnapshot: 'Edited AAPL V3 strategy.',
        channels: ['in_app'],
      }),
    );
    expect(edited.status).toBe(200);
    expect(edited.body.result).toMatchObject({
      id: original.ruleId, revision: 2, threshold: '9999', versionNo: 3,
    });
    await running;

    const state = await request<{
      priceEvents: unknown[];
      priceRules: Array<{ id: string; state: string; revision: number }>;
      deliveries: unknown[];
      inboxCount: number;
      notificationCount: number;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaProviderRequests: number;
    }>(stub, '__test/inspect');
    expect(state.body.priceRules).toEqual([expect.objectContaining({
      id: original.ruleId, state: 'active', revision: 2,
    })]);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.deliveries).toHaveLength(0);
    expect(state.body.inboxCount).toBe(0);
    expect(state.body.notificationCount).toBe(0);
    expect(state.body.syntheticAlphaHttpRequests).toBe(1);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
  }, 15_000);

  it('F008 does not hide a permanent Alpha listing/issuer mismatch with Alpaca data', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-primary-mismatch-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'issuer-mismatch', 'hit');
    await createDueAaplAlarmRule(stub, ownerId, itemId);

    await runDurableObjectAlarm(stub);
    const state = await request<{
      priceWork: Array<{ status: string; error_code: string | null }>;
      priceEvents: unknown[]; syntheticAlphaHttpRequests: number; syntheticAlpacaProviderRequests: number;
    }>(stub, '__test/inspect');
    expect(state.body.syntheticAlphaHttpRequests).toBe(2);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(0);
    expect(state.body.priceWork).toEqual([expect.objectContaining({ status: 'blocked', error_code: 'provider_data_invalid' })]);
    expect(state.body.priceEvents).toHaveLength(0);
  }, 15_000);

  it('F008 records missing Alpaca session coverage and waits without emitting a partial event', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f008-fallback-gap-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'quota', 'missing-bar');
    await createDueAaplAlarmRule(stub, ownerId, itemId);
    await runDurableObjectAlarm(stub);
    const state = await request<{
      priceGaps: Array<{ session_date: string; state: string; attempt_count: number }>;
      priceEvents: unknown[]; deliveries: unknown[]; syntheticAlphaHttpRequests: number; syntheticAlpacaProviderRequests: number;
      priceWork: Array<{ data_provider: string; status: string; next_check_at: number | null; error_code: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.syntheticAlphaHttpRequests).toBe(1);
    expect(state.body.syntheticAlpacaProviderRequests).toBe(2);
    expect(state.body.priceGaps).toEqual([expect.objectContaining({ session_date: '2026-10-01', state: 'retrying', attempt_count: 1 })]);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.deliveries).toHaveLength(0);
    expect(state.body.priceWork).toEqual([expect.objectContaining({
      data_provider: 'alpha-vantage', status: 'active', error_code: 'coverage_gap',
    })]);
  }, 15_000);

  it('F007 alarm creates one original AAPL V2 event, inbox item, and captured email payload, then deduplicates', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f007-alarm-success-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'hit', 'f0070000-0000-0000-0000-000000000001');
    const { ruleId } = await createDueAaplAlarmRule(stub, ownerId, itemId);

    await runDurableObjectAlarm(stub);
    const first = await request<{
      priceEvents: Array<Record<string, unknown> & {
        id: string; rule_id: string; rule_revision: number; session_date: string;
        threshold: string; version_id: string; version_no: number; strategy_snapshot: string;
        data_provider: string; provider_symbol: string;
      }>;
      priceRules: Array<{ id: string; state: string; revision: number }>;
      providerRequestsReserved: number;
      deliveries: Array<{ state: string; attempt_count: number }>;
      inboxCount: number;
      notificationCount: number;
    }>(stub, '__test/inspect');
    expect(first.body.providerRequestsReserved).toBe(3);
    expect(first.body.priceEvents).toHaveLength(1);
    const event = first.body.priceEvents[0]!;
    expect(event).toMatchObject({
      rule_id: ruleId,
      rule_revision: 1,
      session_date: '2026-10-01',
      threshold: '1',
      version_id: 'original-aapl-v2',
      version_no: 2,
      strategy_snapshot: 'Original AAPL V2 strategy.',
      data_provider: 'alpha-vantage',
      provider_symbol: 'AAPL',
      simulation: 0,
    });
    expect(first.body.priceRules).toContainEqual(expect.objectContaining({ id: ruleId, state: 'triggered', revision: 1 }));
    expect(first.body.inboxCount).toBe(1);
    expect(first.body.notificationCount).toBe(1);
    expect(first.body.deliveries).toHaveLength(1);
    expect(first.body.deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 0 });

    const captured = await retryFakeEmailToAcceptance(stub, `price-${event.id}`);
    const payload = JSON.parse(captured.initial!.payload_json) as { to: string; subject: string; text: string };
    expect(payload.subject).toBe('AAPL: daily price condition observed');
    expect(payload.text).toContain('Session: 2026-10-01');
    expect(payload.text).toContain('High: 102 USD; threshold: 1 USD.');
    expect(payload.text).toContain(`/price-events/${event.id}`);

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(stub);
    const repeated = await request<{
      priceEvents: Array<Record<string, unknown> & {
        id: string; rule_id: string; rule_revision: number; session_date: string; threshold: string; version_no: number;
      }>;
      providerRequestsReserved: number;
      deliveries: Array<{ idempotency_key: string; state: string }>;
      inboxCount: number;
      notificationCount: number;
    }>(stub, '__test/inspect');
    expect(repeated.body.priceEvents).toHaveLength(1);
    expect(repeated.body.priceEvents[0]).toMatchObject({
      id: event.id,
      rule_id: ruleId,
      rule_revision: 1,
      session_date: '2026-10-01',
      threshold: '1',
      version_no: 2,
    });
    expect(repeated.body.providerRequestsReserved).toBe(3);
    expect(repeated.body.deliveries).toHaveLength(1);
    expect(repeated.body.inboxCount).toBe(1);
    expect(repeated.body.notificationCount).toBe(1);
    expect(await latestEmailDelivery(stub)).toMatchObject({
      idempotency_key: `price-${event.id}`,
      state: 'accepted',
      attempt_count: 2,
    });
  }, 15_000);

  it('F007 alarm classifies an HTTP 200 Alpha limit message, cools down, and skips an early alarm', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f007-alarm-quota-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'quota', 'f0070000-0000-0000-0000-000000000200');
    await createDueAaplAlarmRule(stub, ownerId, itemId);
    const startedAt = Date.now();

    await runDurableObjectAlarm(stub);
    const failed = await request<{
      providerCooldownUntil: number;
      providerRequestsReserved: number;
      priceEvents: unknown[];
      priceWork: Array<{ status: string; next_check_at: number | null; error_code: string | null; error_summary: string | null }>;
      deliveries: unknown[];
      inboxCount: number;
      notificationCount: number;
      fakeProviderCalls: unknown;
    }>(stub, '__test/inspect');
    expect(failed.body.providerRequestsReserved).toBe(3);
    expect(failed.body.providerCooldownUntil).toBeGreaterThanOrEqual(startedAt + 24 * 60 * 60_000);
    expect(failed.body.providerCooldownUntil).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60_000);
    expect(failed.body.priceWork).toEqual([expect.objectContaining({
      status: 'active',
      next_check_at: failed.body.providerCooldownUntil,
      error_code: 'provider_quota',
      error_summary: 'Daily price source failure: provider=alpha-vantage; category=provider_daily_quota; function=SPLITS; http_status=200.',
    })]);
    expect(failed.body.priceEvents).toHaveLength(0);
    expect(failed.body.deliveries).toHaveLength(0);
    expect(failed.body.inboxCount).toBe(0);
    expect(failed.body.notificationCount).toBe(0);
    expect(failed.body.fakeProviderCalls).toBeNull();

    await runDurableObjectAlarm(stub);
    const beforeDeadline = await request<{
      providerCooldownUntil: number;
      providerRequestsReserved: number;
      priceEvents: unknown[];
      priceWork: Array<{ next_check_at: number | null; error_summary: string | null }>;
      deliveries: unknown[];
      inboxCount: number;
      notificationCount: number;
    }>(stub, '__test/inspect');
    expect(beforeDeadline.body.providerCooldownUntil).toBe(failed.body.providerCooldownUntil);
    expect(beforeDeadline.body.providerRequestsReserved).toBe(3);
    expect(beforeDeadline.body.priceWork[0]).toMatchObject({ next_check_at: failed.body.providerCooldownUntil });
    expect(beforeDeadline.body.priceEvents).toHaveLength(0);
    expect(beforeDeadline.body.deliveries).toHaveLength(0);
    expect(beforeDeadline.body.inboxCount).toBe(0);
    expect(beforeDeadline.body.notificationCount).toBe(0);
  }, 15_000);

  it('F007 alarm automatically resumes the original AAPL V2 rule after a synthetic cooldown expires', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f007-alarm-recovery-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'hit', 'f0070000-0000-0000-0000-000000000003');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const cooldownUntil = Date.now() + 60_000;

    await runInDurableObject(stub, async (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('alpha_vantage_next_permitted_at', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        String(cooldownUntil),
      );
      sql.exec(
        'UPDATE price_listing_work SET next_check_at = ?, claim_token = NULL, claim_until = NULL WHERE listing_key = ?',
        cooldownUntil,
        original.listingKey,
      );
      await state.storage.setAlarm(Date.now() + 1_000);
    });
    await runDurableObjectAlarm(stub);
    const cooling = await request<{
      providerRequestsReserved: number;
      priceEvents: unknown[];
      priceRules: Array<{ id: string; state: string; revision: number }>;
    }>(stub, '__test/inspect');
    expect(cooling.body.providerRequestsReserved).toBe(0);
    expect(cooling.body.priceEvents).toHaveLength(0);
    expect(cooling.body.priceRules).toContainEqual(expect.objectContaining({ id: original.ruleId, state: 'active', revision: 1 }));

    const expiredAt = Date.now() - 1;
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "UPDATE dispatcher_meta SET value = ? WHERE key = 'alpha_vantage_next_permitted_at'",
        String(expiredAt),
      );
      sql.exec(
        'UPDATE price_listing_work SET next_check_at = ?, claim_token = NULL, claim_until = NULL WHERE listing_key = ?',
        expiredAt,
        original.listingKey,
      );
      await state.storage.setAlarm(Date.now() + 1_000);
    });
    await runDurableObjectAlarm(stub);
    const resumed = await request<{
      providerRequestsReserved: number;
      providerCooldownUntil: number;
      priceEvents: Array<Record<string, unknown> & { id: string; rule_id: string; rule_revision: number; session_date: string; version_no: number; threshold: string }>;
      priceRules: Array<{ id: string; state: string; revision: number }>;
      inboxCount: number;
      notificationCount: number;
      deliveries: Array<{ state: string; attempt_count: number }>;
    }>(stub, '__test/inspect');
    expect(resumed.body.providerRequestsReserved).toBe(3);
    expect(resumed.body.providerCooldownUntil).toBe(expiredAt);
    expect(resumed.body.priceEvents).toHaveLength(1);
    expect(resumed.body.priceEvents[0]).toMatchObject({
      rule_id: original.ruleId,
      rule_revision: 1,
      session_date: '2026-10-01',
      version_no: 2,
      threshold: '1',
      strategy_snapshot: 'Original AAPL V2 strategy.',
    });
    expect(resumed.body.priceRules).toContainEqual(expect.objectContaining({ id: original.ruleId, state: 'triggered', revision: 1 }));
    expect(resumed.body.inboxCount).toBe(1);
    expect(resumed.body.notificationCount).toBe(1);
    expect(resumed.body.deliveries).toHaveLength(1);
    const acceptedEmail = await retryFakeEmailToAcceptance(stub, `price-${resumed.body.priceEvents[0]!.id}`);
    expect(acceptedEmail.initial?.payload_json).toContain('Session: 2026-10-01');
    expect(acceptedEmail.initial?.payload_json).toContain('High: 102 USD; threshold: 1 USD.');

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(stub);
    const repeated = await request<{
      priceEvents: Array<Record<string, unknown> & {
        id: string; rule_id: string; rule_revision: number; session_date: string; threshold: string; version_no: number;
      }>;
      providerRequestsReserved: number;
      deliveries: unknown[];
      inboxCount: number;
      notificationCount: number;
    }>(stub, '__test/inspect');
    expect(repeated.body.priceEvents).toHaveLength(1);
    expect(repeated.body.priceEvents[0]).toMatchObject({
      id: resumed.body.priceEvents[0]!.id,
      rule_id: original.ruleId,
      rule_revision: 1,
      session_date: '2026-10-01',
      threshold: '1',
      version_no: 2,
    });
    expect(repeated.body.providerRequestsReserved).toBe(3);
    expect(repeated.body.deliveries).toHaveLength(1);
    expect(repeated.body.inboxCount).toBe(1);
    expect(repeated.body.notificationCount).toBe(1);
    expect(await latestEmailDelivery(stub)).toMatchObject({
      idempotency_key: `price-${resumed.body.priceEvents[0]!.id}`,
      state: 'accepted',
      attempt_count: 2,
    });
  }, 15_000);

  it('replays the selected Alpha adapter through the event, inbox, and fake email path with the exact strategy version', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-replay-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'hit');
    const strategyV1 = 'Version 1: buy only while the thesis remains true.\nKeep this exact text.';
    const created = await request<{ result: { id: string; state: string; simulation: boolean } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, {
        threshold: '110', strategySnapshot: strategyV1, channels: ['in_app', 'email'],
      }),
    );
    expect(created.status).toBe(200);
    expect(created.body.result).toMatchObject({ state: 'active', simulation: false });

    await runPriceWork(stub, Date.parse('2026-10-05T15:00:00.000Z'), alphaListingKey());
    const state = await request<{
      priceEvents: Array<Record<string, unknown> & {
        id: string; session_date: string; data_provider: string; provider_symbol: string;
        security_identity_type: string; security_identity_value: string; provider_identity_value: string;
        strategy_snapshot: string; simulation: number;
      }>;
      priceRules: Array<{ state: string }>;
      providerRequestsReserved: number;
      deliveries: Array<{ state: string }>;
    }>(stub, '__test/inspect');
    expect(state.body.providerRequestsReserved).toBe(3);
    expect(state.body.priceEvents).toHaveLength(1);
    const event = state.body.priceEvents[0]!;
    expect(event).toMatchObject({
      session_date: '2026-10-02', data_provider: 'alpha-vantage', provider_symbol: 'TST',
      security_identity_type: 'FIGI', security_identity_value: 'TEST-FIGI-0001',
      provider_identity_value: '0000000001', strategy_snapshot: strategyV1, simulation: 0,
    });
    expect(state.body.priceRules[0]?.state).toBe('triggered');
    expect(state.body.deliveries[0]?.state).toBe('pending');

    const inboxLink = await runInDurableObject(stub, (_instance, durableState) => {
      const sql = (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{ deep_link: string }>(
        'SELECT deep_link FROM inbox_items WHERE occurrence_id = ?', event.id,
      ).toArray()[0]?.deep_link;
    });
    expect(inboxLink).toBe(`/price-events/${event.id}`);
    const email = await latestEmailDelivery(stub);
    expect(email?.payload_json).toContain(`/price-events/${event.id}`);
    expect(email?.payload_json).not.toContain(strategyV1);

    const publicEvent = await request<{ result: { strategySnapshot: string; providerIdentityValue: string } }>(
      stub, 'get-price-event', { ownerId, eventId: event.id },
    );
    expect(publicEvent.body.result).toMatchObject({ strategySnapshot: strategyV1, providerIdentityValue: '0000000001' });

    // A live-owner change after the fetch prevents both result access and a
    // previously queued price email from escaping the owner gate.
    await configureAlphaProvider(stub, crypto.randomUUID(), 'hit');
    expect((await request(stub, 'get-price-event', { ownerId, eventId: event.id })).status).toBe(404);
    expect((await request(stub, 'retry-price-email', { ownerId, eventId: event.id, now: Date.now() })).status).toBe(404);
    await runInDurableObject(stub, (_instance, durableState) => {
      (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        "UPDATE email_deliveries SET next_attempt_at = ? WHERE occurrence_id = ? AND idempotency_key LIKE 'price-%'",
        Date.now() - 1, event.id,
      );
    });
    await request(stub, '__test/run-alarm');
    const afterOwnerChange = await request<{ deliveries: Array<{ state: string }> }>(stub, '__test/inspect');
    expect(afterOwnerChange.body.deliveries[0]?.state).toBe('skipped');
  });

  it('records a verified Alpha non-hit as covered data without triggering the rule', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-nonhit-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'nonhit');
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, { threshold: '110' }));
    await runPriceWork(stub, Date.parse('2026-10-05T15:00:00.000Z'), alphaListingKey());
    const state = await request<{
      priceEvents: unknown[];
      priceRules: Array<{ state: string; processed_through_session_date: string | null }>;
      priceObservations: unknown[];
      providerRequestsReserved: number;
      priceWork: Array<{ provider_identity_value: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceObservations.length).toBeGreaterThan(0);
    expect(state.body.priceRules[0]).toMatchObject({ state: 'active', processed_through_session_date: '2026-10-02' });
    expect(state.body.priceWork[0]?.provider_identity_value).toBe('0000000001');
    expect(state.body.providerRequestsReserved).toBe(3);
  });

  it('fetches one Alpha listing for several rules and evaluates each rule against the shared bars', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-shared-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'hit');
    await runPriceWork(stub, Date.now(), alphaListingKey());
    // Keep the scheduler alarm in the future relative to the test process's
    // real clock; this case drives provider work explicitly with its own date.
    const sharedActivation = Date.parse('2026-10-02T13:00:00.000Z');
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, sharedActivation, {
      direction: 'upper', threshold: '110', strategySnapshot: 'Upper condition V1.',
    }));
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, sharedActivation, {
      direction: 'lower', threshold: '99', versionId: 'version-2', versionNo: 2,
      strategySnapshot: 'Lower condition V2.', channels: [],
    }));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      const checkAt = Date.now() + 60_000;
      sql.exec('UPDATE price_listing_work SET next_check_at = ? WHERE listing_key = ?', checkAt, alphaListingKey());
      await state.storage.setAlarm(checkAt);
    });

    await runPriceWork(stub, Date.parse('2026-10-05T15:00:00.000Z'), alphaListingKey());
    const state = await request<{
      providerRequestsReserved: number;
      priceEvents: Array<{ session_date: string; direction: string; strategy_snapshot: string }>;
      priceObservations: Array<{ session_date: string }>;
      priceRules: Array<{ state: string; blocked_reason: string | null; processed_through_session_date: string | null }>;
      priceWork: Array<{ status: string; error_code: string | null; error_summary: string | null; provider_identity_value: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.providerRequestsReserved).toBe(3);
    expect(state.body.priceObservations, JSON.stringify(state.body)).toHaveLength(1);
    expect(state.body.priceEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ session_date: '2026-10-02', direction: 'lower', strategy_snapshot: 'Lower condition V2.' }),
      expect.objectContaining({ session_date: '2026-10-02', direction: 'upper', strategy_snapshot: 'Upper condition V1.' }),
    ]));
  });

  it('shares an Alpha quota cooldown across symbols and keeps it through edits, disable, rearm, and eviction', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-cooldown-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'quota');
    const scheduledCheck = futurePriceCheck();
    const sharedActivation = scheduledCheck.activationAt;
    const first = await request<{ result: { id: string } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, sharedActivation, {
      symbol: 'ALPHA', threshold: '110',
    }));
    const second = await request<{ result: { id: string } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, sharedActivation, {
      symbol: 'BETA', threshold: '110',
    }));
    const alphaKey = JSON.stringify(['alpha-vantage', 'XNAS', 'USD', 'ALPHA']);
    const betaKey = JSON.stringify(['alpha-vantage', 'XNAS', 'USD', 'BETA']);
    const now = scheduledCheck.runAt;

    await runPriceWork(stub, now, alphaKey);
    const cooldown = now + 24 * 60 * 60_000;
    type CooldownState = {
      providerCooldownUntil: number;
      providerRequestsReserved: number;
      priceWork: Array<{ listing_key: string; status: string; next_check_at: number | null; error_code: string | null; error_summary: string | null }>;
      priceRules: Array<{ id: string; state: string; processed_through_session_date: string | null; blocked_reason: string | null }>;
      alarm: number | null;
      occurrences: Array<{ state: string }>;
      deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
    };
    const readState = () => request<CooldownState>(stub, '__test/inspect');
    let state = await readState();
    expect(state.body.providerRequestsReserved).toBe(3);
    expect(state.body.providerCooldownUntil, JSON.stringify(state.body)).toBe(cooldown);
    expect(state.body.priceWork).toHaveLength(2);
    expect(state.body.priceWork.every((work) => work.next_check_at! >= cooldown && work.error_code === 'provider_quota')).toBe(true);
    const quotaRule = state.body.priceRules.find((rule) => rule.id === first.body.result.id)!;
    expect(quotaRule.blocked_reason).toBe('Daily price checks are paused until the provider cooldown expires.');
    expect(quotaRule.blocked_reason).not.toContain('category=');
    const alphaWork = state.body.priceWork.find((work) => work.listing_key === alphaKey)!;
    expect(alphaWork.error_summary).toBe('Daily price source failure: provider=alpha-vantage; category=provider_daily_quota; function=SPLITS; http_status=429.');

    const reminderNow = Date.now();
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, reminderNow, {
      scheduledAt: reminderNow - 60_000, channels: ['in_app', 'email'],
    }));
    await request(stub, '__test/run-alarm');
    let timeState = await request<{
      occurrences: Array<{ state: string }>;
      deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
      alarm: number | null;
    }>(stub, '__test/inspect');
    expect(timeState.body.occurrences).toHaveLength(1);
    expect(timeState.body.deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 1 });
    expect(timeState.body.alarm).not.toBeNull();
    expect(timeState.body.alarm!).toBeLessThan(cooldown);
    await runInDurableObject(stub, (_instance, durableState) => {
      (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        "UPDATE email_deliveries SET next_attempt_at = ? WHERE idempotency_key NOT LIKE 'price-%'",
        Date.now() - 1,
      );
    });
    await request(stub, '__test/run-alarm');
    timeState = await request<{
      occurrences: Array<{ state: string }>;
      deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
      alarm: number | null;
    }>(stub, '__test/inspect');
    expect(timeState.body.deliveries[0]).toMatchObject({ state: 'accepted', attempt_count: 2 });

    await runPriceWork(stub, now + 10_000, betaKey);
    state = await readState();
    expect(state.body.providerRequestsReserved).toBe(3);

    const alphaRule = (await request<{ priceRules: Array<{ id: string; revision: number }> }>(stub, '__test/inspect'))
      .body.priceRules.find((rule) => rule.id === first.body.result.id)!;
    await request(stub, 'update-price-rule', priceRuleBody(ownerId, itemId, now + 15_000, {
      ruleId: first.body.result.id, revision: alphaRule.revision, symbol: 'ALPHA', threshold: '111',
    }));

    const betaRule = (await request<{ priceRules: Array<{ id: string; revision: number }> }>(stub, '__test/inspect'))
      .body.priceRules.find((rule) => rule.id === second.body.result.id)!;
    const disabled = await request<{ result: { revision: number } }>(stub, 'disable-price-rule', {
      ownerId, ruleId: second.body.result.id, revision: betaRule.revision, now: now + 20_000,
    });
    await request(stub, 'rearm-price-rule', priceRuleBody(ownerId, itemId, now + 25_000, {
      ruleId: second.body.result.id, revision: disabled.body.result.revision, symbol: 'BETA', threshold: '110',
    }));
    state = await readState();
    expect(state.body.providerCooldownUntil).toBe(cooldown);
    expect(state.body.priceWork.every((work) => work.next_check_at! >= cooldown)).toBe(true);

    await evictDurableObject(stub);
    await configureAlphaProvider(stub, ownerId, 'hit');
    await runPriceWork(stub, cooldown - 1_000, alphaKey);
    state = await readState();
    expect(state.body.providerCooldownUntil).toBe(cooldown);
    expect(state.body.providerRequestsReserved).toBe(3);

    const resumeAt = futurePriceCheck(cooldown).runAt;
    await runPriceWork(stub, resumeAt, alphaKey);
    state = await readState();
    expect(state.body.providerRequestsReserved).toBe(3);
    await runPriceWork(stub, resumeAt, betaKey);
    state = await readState();
    expect(state.body.providerRequestsReserved).toBe(3);
    await runPriceWork(stub, resumeAt + 61_001, betaKey);
    state = await readState();
    expect(state.body.providerRequestsReserved, JSON.stringify(state.body)).toBe(6);
    expect(state.body.providerCooldownUntil).toBe(cooldown);
  }, 15_000);

  it('persists a deferred Alpha quota response after an edit makes its listing claim stale', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-quota-stale-edit-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'deferred-quota');
    const scheduledCheck = futurePriceCheck();
    const now = scheduledCheck.runAt;
    const futureActivation = scheduledCheck.activationAt;
    const edited = await request<{ result: { id: string; revision: number } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, { symbol: 'ALPHA' }),
    );
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, { symbol: 'BETA' }));
    const alphaKey = alphaListingKey('ALPHA');
    const betaKey = alphaListingKey('BETA');

    const inFlight = runPriceWork(stub, now, alphaKey);
    await waitForDeferredAlphaQuota(stub);
    await request(stub, 'update-price-rule', priceRuleBody(ownerId, itemId, now + 1_000, {
      ruleId: edited.body.result.id,
      revision: edited.body.result.revision,
      symbol: 'ALPHA',
      threshold: '111',
    }));
    const priorLongerCooldown = now + 4 * 60 * 60_000;
    await runInDurableObject(stub, (_instance, durableState) => {
      (durableState.storage as DurableObjectStorage & { sql: SqlStorage }).sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('alpha_vantage_next_permitted_at', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        String(priorLongerCooldown),
      );
    });
    await releaseDeferredAlphaQuota(stub);
    await inFlight;

    const cooldown = priorLongerCooldown;
    let state = await request<{
      providerCooldownUntil: number;
      providerRequestsReserved: number;
      deferredAlphaProviderRequests: number;
      priceEvents: unknown[];
      priceWork: Array<{ listing_key: string; next_check_at: number | null; error_code: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.providerCooldownUntil).toBe(cooldown);
    expect(state.body.providerRequestsReserved).toBe(3);
    expect(state.body.deferredAlphaProviderRequests).toBe(1);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceWork.find((work) => work.listing_key === alphaKey), JSON.stringify(state.body))
      .toMatchObject({ error_code: 'provider_quota' });
    expect(state.body.priceWork.every((work) => work.next_check_at! >= cooldown)).toBe(true);

    await runPriceWork(stub, now + 61_001, betaKey);
    state = await request(stub, '__test/inspect') as typeof state;
    expect(state.body.providerCooldownUntil).toBe(cooldown);
    expect(state.body.providerRequestsReserved).toBe(3);
    expect(state.body.deferredAlphaProviderRequests).toBe(1);
  }, 15_000);

  it('keeps a deferred Alpha quota after the last rule is disabled without resurrecting idle work', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-quota-disabled-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'deferred-quota');
    const scheduledCheck = futurePriceCheck();
    const now = scheduledCheck.runAt;
    const futureActivation = scheduledCheck.activationAt;
    const created = await request<{ result: { id: string; revision: number } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation),
    );
    const listingKey = alphaListingKey();

    const inFlight = runPriceWork(stub, now, listingKey);
    await waitForDeferredAlphaQuota(stub);
    await request(stub, 'disable-price-rule', {
      ownerId, ruleId: created.body.result.id, revision: created.body.result.revision, now: now + 1_000,
    });
    await releaseDeferredAlphaQuota(stub);
    await inFlight;

    const cooldown = now + 2 * 60 * 60_000;
    let state = await request<{
      providerCooldownUntil: number;
      providerRequestsReserved: number;
      deferredAlphaProviderRequests: number;
      priceRules: Array<{ state: string }>;
      priceWork: Array<{ next_check_at: number | null }>;
      priceEvents: unknown[];
      deliveries: unknown[];
      alarm: number | null;
    }>(stub, '__test/inspect');
    expect(state.body.providerCooldownUntil).toBe(cooldown);
    expect(state.body.deferredAlphaProviderRequests).toBe(1);
    expect(state.body.priceRules).toMatchObject([{ state: 'disabled' }]);
    expect(state.body.priceWork).toHaveLength(0);
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.deliveries).toHaveLength(0);
    expect(state.body.alarm).toBeNull();

    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation));
    await runPriceWork(stub, now + 3_000, listingKey);
    state = await request(stub, '__test/inspect') as typeof state;
    expect(state.body.providerCooldownUntil).toBe(cooldown);
    expect(state.body.providerRequestsReserved).toBe(3);
    expect(state.body.deferredAlphaProviderRequests).toBe(1);
    expect(state.body.priceWork).toHaveLength(1);
    expect(state.body.priceWork[0]?.next_check_at).toBeGreaterThanOrEqual(cooldown);
    expect(state.body.alarm).toBe(state.body.priceWork[0]?.next_check_at);
  }, 15_000);

  it('blocks a stale Alpha rule owned by another account after Durable Object eviction before reserving provider work', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-owner-restart-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'hit');
    const created = await request<{ result: { id: string } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));
    const otherOwner = crypto.randomUUID();
    await evictDurableObject(stub);
    await configureAlphaProvider(stub, otherOwner, 'hit');

    await runPriceWork(stub, publishedAfterBackfill, alphaListingKey());
    const state = await request<{
      priceEvents: unknown[];
      priceRules: Array<{ id: string; state: string; blocked_reason: string | null }>;
      priceWork: unknown[];
      providerRequestsReserved: number;
    }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceRules[0]).toMatchObject({
      id: created.body.result.id, state: 'blocked', blocked_reason: expect.stringContaining('not owned by the configured account'),
    });
    expect(state.body.priceWork).toHaveLength(0);
    expect(state.body.providerRequestsReserved).toBe(0);
  });

  it('blocks when Alpha issuer metadata conflicts with the saved issuer name', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-identity-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'issuer-mismatch');
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));
    await runPriceWork(stub, publishedAfterBackfill, alphaListingKey());
    const state = await request<{
      priceEvents: unknown[];
      priceRules: Array<{ state: string; blocked_reason: string | null }>;
      priceWork: Array<{ status: string; provider_identity_value: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceRules[0]?.state).toBe('blocked');
    expect(state.body.priceRules[0]?.blocked_reason).toContain('issuer name did not match');
    expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', provider_identity_value: null });
  });

  it('blocks CIK drift after the first identity mapping instead of evaluating later bars', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-cik-drift-${crypto.randomUUID()}`);
    await configureAlphaProvider(stub, ownerId, 'cik-drift');
    const futureActivation = Date.now() + 48 * 60 * 60_000;
    const created = await request<{ result: { id: string } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation),
    );
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?",
        Date.parse('2026-10-01T13:00:00.000Z'), created.body.result.id,
      );
      sql.exec(
        "UPDATE price_rule_revisions SET first_session_date = '2026-10-01' WHERE rule_id = ? AND revision = 1",
        created.body.result.id,
      );
    });
    const firstCheck = Date.parse('2026-10-02T20:00:00.000Z');
    const driftCheck = Date.parse('2026-10-05T20:00:00.000Z');
    await runPriceWork(stub, firstCheck, alphaListingKey());
    const first = await request<{ priceWork: Array<{ provider_identity_value: string | null }> }>(stub, '__test/inspect');
    expect(first.body.priceWork[0]?.provider_identity_value).toBe('0000000001');

    await runPriceWork(stub, driftCheck, alphaListingKey());
    const state = await request<{
      priceEvents: unknown[];
      priceRules: Array<{ state: string; blocked_reason: string | null }>;
      priceWork: Array<{ status: string; provider_identity_value: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceRules[0]?.state).toBe('blocked');
    expect(state.body.priceRules[0]?.blocked_reason).toContain('CIK changed');
    expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', provider_identity_value: '0000000001' });
  });

  it('shares one listing fetch and creates independent equality events with immutable strategy evidence', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-shared-${crypto.randomUUID()}`);
    const future = futurePriceCheck();
    await configurePriceProvider(stub, { barValues: { open: '100', high: '110', low: '90', close: '100' } });
    const upper = await request<{ result: { id: string; state: string; simulation: boolean } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, future.activationAt),
    );
    const lower = await request<{ result: { id: string } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, future.activationAt, {
        direction: 'lower', threshold: '90', versionId: 'version-2', versionNo: 2,
        strategySnapshot: 'Second exact strategy version.', channels: [],
      }),
    );
    expect(upper.status).toBe(200);
    expect(upper.body.result).toMatchObject({ state: 'active', simulation: true });
    expect(lower.status).toBe(200);

    await runPriceWork(stub, future.runAt);
    const state = await request<{
      priceEvents: Array<Record<string, unknown> & { session_date: string; observed_high: string; observed_low: string; observed_close: string; strategy_snapshot: string; gap_before: number; simulation: number }>;
      priceRules: Array<{ id: string; state: string; last_checked_session_date: string | null }>;
      priceObservations: Array<{ session_date: string }>;
      notificationCount: number;
      inboxCount: number;
      priceWork: Array<unknown>;
      fakeProviderCalls: { bars: number; splits: number };
    }>(stub, '__test/inspect');
    expect(state.body.fakeProviderCalls).toEqual({ bars: 1, splits: 1 });
    expect(state.body.priceEvents).toHaveLength(2);
    expect(state.body.priceEvents.map((event) => event.session_date)).toEqual([future.firstSession.sessionDate, future.firstSession.sessionDate]);
    expect(state.body.priceEvents[0]).toMatchObject({ observed_high: '110', observed_low: '90', observed_close: '100', simulation: 1 });
    expect(state.body.priceEvents.map((event) => event.strategy_snapshot)).toContain('Original multiline strategy.\nKeep the original bytes.');
    expect(state.body.priceEvents.map((event) => event.strategy_snapshot)).toContain('Second exact strategy version.');
    expect(state.body.priceRules.every((rule) => rule.state === 'triggered')).toBe(true);
    expect(state.body.priceObservations).toHaveLength(1);
    expect(state.body.notificationCount).toBe(1);
    expect(state.body.inboxCount).toBe(1);
    expect(state.body.priceWork).toHaveLength(0);

    const event = await request<{ result: { strategySnapshot: string; provider: string; adjustmentMode: string; sessionDate: string; simulation: boolean } }>(
      stub, 'get-price-event', { ownerId, eventId: String(state.body.priceEvents[0]?.id) },
    );
    expect(event.body.result).toMatchObject({
      strategySnapshot: expect.any(String), provider: 'fake', adjustmentMode: 'none', sessionDate: future.firstSession.sessionDate, simulation: true,
    });
    const foreign = await request(stub, 'get-price-event', { ownerId: crypto.randomUUID(), eventId: String(state.body.priceEvents[0]?.id) });
    expect(foreign.status).toBe(404);

    await runPriceWork(stub, future.runAt + 60_000);
    expect((await request<{ fakeProviderCalls: { bars: number; splits: number } }>(stub, '__test/inspect')).body.fakeProviderCalls).toEqual({ bars: 1, splits: 1 });
    expect((await request<{ priceEvents: unknown[] }>(stub, '__test/inspect')).body.priceEvents).toHaveLength(2);
    await evictDurableObject(stub);
    expect((await request<{ priceEvents: unknown[] }>(stub, '__test/inspect')).body.priceEvents).toHaveLength(2);
  });

  it('keeps due time review completion independent from simultaneous upper and lower price events', async () => {
    const { ownerId, itemId, stub, now } = await fixture(true, `price-and-time-${crypto.randomUUID()}`);
    await configurePriceProvider(stub, { barValues: { open: '100', high: '110', low: '90', close: '100' } });
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: [],
    }));
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, { threshold: '110' }));
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, {
      direction: 'lower',
      threshold: '90',
      channels: [],
      versionId: 'version-2',
      versionNo: 2,
      strategySnapshot: 'A separate version for the lower condition.',
    }));
    await runPriceWork(stub, publishedAfterBackfill);
    await runDurableObjectAlarm(stub);

    const beforeReview = await request<{
      priceEvents: Array<{ direction: string; session_date: string }>;
      priceRules: Array<{ state: string }>;
      events: unknown[];
    }>(stub, '__test/inspect');
    expect(beforeReview.body.priceEvents.map((event) => event.direction).sort()).toEqual(['lower', 'upper']);
    expect(beforeReview.body.priceEvents.map((event) => event.session_date)).toEqual(['2026-09-21', '2026-09-21']);
    expect(beforeReview.body.priceRules.every((rule) => rule.state === 'triggered')).toBe(true);

    const item = await request<{ result: { events: Array<{ id: string }> } }>(stub, 'list-item', { ownerId, itemId });
    const occurrence = item.body.result.events[0];
    if (!occurrence) throw new Error('Expected the independent due review event.');
    await request(stub, 'review-event', { ownerId, occurrenceId: occurrence.id, note: null, nextReminder: null, now });
    const afterReview = await request<{ priceEvents: unknown[]; priceRules: Array<{ state: string }> }>(stub, '__test/inspect');
    expect(afterReview.body.priceEvents).toHaveLength(2);
    expect(afterReview.body.priceRules.every((rule) => rule.state === 'triggered')).toBe(true);
  });

  it.each([false, true])('retains an unrecoverable backfill gap and labels the earliest later proven hit (prior delay %s)', async (priorDelay) => {
    const { ownerId, itemId, stub } = await fixture(true, `price-gap-${crypto.randomUUID()}`);
    const future = futurePriceCheck();
    await configurePriceProvider(stub, { missingDates: [future.firstSession.sessionDate] });
    const rule = await request<{ result: { id: string } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, future.activationAt, { threshold: '101' }),
    );
    const at = [future.runAt, future.runAt + 5 * 60_000,
      future.runAt + 35 * 60_000, future.runAt + 155 * 60_000];
    for (const now of at.slice(0, -1)) await runPriceWork(stub, now);
    await deliverSimulatedPriceAlert(stub, at[2]!);
    const firstInbox = await request<{ result: { items: unknown[] } }>(stub, 'list-inbox', { ownerId });
    expect(firstInbox.body.result.items).toHaveLength(0);
    if (priorDelay) {
      await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec("INSERT INTO price_monitor_incidents(rule_id, revision, kind, failures, ready_at) VALUES (?, 1, 'outage', 2, ?)",
          rule.body.result.id, Date.now() - 1);
      });
      await request(stub, '__test/run-alarm');
    }
    await runPriceWork(stub, at[3]!);

    const state = await request<{
      priceEvents: Array<{ session_date: string; gap_before: number }>;
      priceGaps: Array<{ session_date: string; attempt_count: number; state: string }>;
      priceRules: Array<{ id: string; state: string; gap_from: string | null; last_checked_session_date: string | null }>;
      fakeProviderCalls: { bars: number; splits: number };
    }>(stub, '__test/inspect');
    expect(state.body.fakeProviderCalls.bars).toBe(4);
    expect(state.body.priceGaps).toContainEqual(expect.objectContaining({ session_date: future.firstSession.sessionDate, attempt_count: 4, state: 'unrecoverable' }));
    expect(state.body.priceRules[0]).toMatchObject({
      id: rule.body.result.id, state: 'triggered', gap_from: future.firstSession.sessionDate,
      last_checked_session_date: future.laterSession.sessionDate,
    });
    expect(state.body.priceEvents).toContainEqual(expect.objectContaining({ session_date: future.laterSession.sessionDate, gap_before: 1 }));
    await deliverSimulatedPriceAlert(stub, at[3]!);
    const inbox = await request<{ result: { items: { title: string; deepLink: string }[] } }>(stub, 'list-inbox', { ownerId });
    expect(inbox.body.result.items).toHaveLength(priorDelay ? 3 : 2);
    expect(inbox.body.result.items.filter(item => item.title === 'Price checks are delayed')).toHaveLength(priorDelay ? 1 : 0);
    expect(inbox.body.result.items).toContainEqual(expect.objectContaining({
      title: 'Price monitoring missed a session', deepLink: '/items/' + itemId,
    }));
  });

  it('ignores a delayed provider response after a rule is disabled', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-race-${crypto.randomUUID()}`);
    await configurePriceProvider(stub, { barDelayMs: 500 });
    const created = await request<{ result: { id: string; revision: number } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen),
    );
    const running = runPriceWork(stub, publishedAfterBackfill);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const disabled = await request<{ result: { disabled: boolean; revision: number } }>(stub, 'disable-price-rule', {
      ownerId, ruleId: created.body.result.id, revision: created.body.result.revision, now: publishedAfterBackfill,
    });
    expect(disabled.body.result.disabled).toBe(true);
    await running;

    const state = await request<{ priceEvents: unknown[]; priceRules: Array<{ state: string }> }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceRules[0]?.state).toBe('disabled');
  });

  it('pauses at a verified split and blocks malformed provider bars without a false non-hit', async () => {
    const splitFixture = await fixture(true, `price-split-${crypto.randomUUID()}`);
    await configurePriceProvider(splitFixture.stub, { splitEvents: [{ effectiveDate: '2026-09-21', description: '2 for 1', ratio: '2' }] });
    await request(splitFixture.stub, 'create-price-rule', priceRuleBody(splitFixture.ownerId, splitFixture.itemId, activationBeforeOpen));
    await runPriceWork(splitFixture.stub, publishedAfterBackfill);
    const splitState = await request<{ priceEvents: unknown[]; priceRules: Array<{ state: string; revision: number; blocked_reason: string | null }> }>(splitFixture.stub, '__test/inspect');
    expect(splitState.body.priceEvents).toHaveLength(0);
    expect(splitState.body.priceRules[0]).toMatchObject({ state: 'paused', revision: 2 });
    expect(splitState.body.priceRules[0]?.blocked_reason).toContain('split effective 2026-09-21');

    const malformedFixture = await fixture(true, `price-malformed-${crypto.randomUUID()}`);
    await configurePriceProvider(malformedFixture.stub, { barValues: { open: '100', high: 'not-a-price', low: '98', close: '100' } });
    await request(malformedFixture.stub, 'create-price-rule', priceRuleBody(malformedFixture.ownerId, malformedFixture.itemId, activationBeforeOpen));
    await runPriceWork(malformedFixture.stub, publishedAfterBackfill);
    const malformedState = await request<{ priceEvents: unknown[]; priceRules: Array<{ state: string; blocked_reason: string | null }>; priceWork: Array<{ status: string; next_check_at: number | null }> }>(malformedFixture.stub, '__test/inspect');
    expect(malformedState.body.priceEvents).toHaveLength(0);
    expect(malformedState.body.priceRules[0]).toMatchObject({ state: 'blocked' });
    expect(malformedState.body.priceRules[0]?.blocked_reason).toContain('malformed OHLC');
    expect(malformedState.body.priceWork[0]).toMatchObject({ status: 'blocked', next_check_at: null });
  });

  it.each([
    ['wrong MIC', { mic: 'XNYS' }],
    ['wrong currency', { currency: 'EUR' }],
    ['adjusted price basis', { adjustmentMode: 'split' }],
  ])('blocks daily history with %s metadata before recording a non-hit', async (_label, metadataOverride) => {
    const { ownerId, itemId, stub } = await fixture(true, `price-metadata-${crypto.randomUUID()}`);
    await configurePriceProvider(stub, { metadataOverride });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));
    await runPriceWork(stub, publishedAfterBackfill);

    const state = await request<{
      priceEvents: unknown[];
      priceObservations: unknown[];
      priceRules: Array<{ state: string; blocked_reason: string | null }>;
      priceWork: Array<{ status: string; next_check_at: number | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceObservations).toHaveLength(0);
    expect(state.body.priceRules[0]?.state).toBe('blocked');
    expect(state.body.priceRules[0]?.blocked_reason).toContain('metadata did not match');
    expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', next_check_at: null });
  });

  it('rejects a current-session or otherwise unexpected provider date instead of treating it as complete coverage', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-wrong-date-${crypto.randomUUID()}`);
    await configurePriceProvider(stub, { barSessionDateOverrides: { '2026-09-21': '2026-09-22' } });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));
    await runPriceWork(stub, Date.parse('2026-09-22T20:00:00.000Z'));

    const state = await request<{
      priceEvents: unknown[];
      priceObservations: unknown[];
      priceRules: Array<{ state: string; blocked_reason: string | null }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceObservations).toHaveLength(0);
    expect(state.body.priceRules[0]).toMatchObject({ state: 'blocked' });
    expect(state.body.priceRules[0]?.blocked_reason).toContain('stale, duplicate, or unexpected session date');
  });

  it('keeps the earliest shared alarm for time reminders and removes only price work when the last rule is disabled', async () => {
    const { ownerId, itemId, stub, now } = await fixture(true, `price-alarm-${crypto.randomUUID()}`);
    const reminder = await request<{ result: { id: string } }>(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now + 7 * 24 * 60 * 60_000,
      channels: [],
    }));
    await configurePriceProvider(stub, {});
    const rule = await request<{ result: { id: string; revision: number } }>(
      stub, 'create-price-rule', priceRuleBody(ownerId, itemId, now),
    );
    const scheduled = await inspect(stub);
    expect(scheduled.alarm).not.toBeNull();
    expect(scheduled.alarm!).toBeLessThan(now + 7 * 24 * 60 * 60_000);

    await request(stub, 'disable-price-rule', {
      ownerId, ruleId: rule.body.result.id, revision: rule.body.result.revision, now,
    });
    expect((await inspect(stub)).alarm).toBe(now + 7 * 24 * 60 * 60_000);
    await runPriceWork(stub, publishedAfterBackfill);
    const noActiveRule = await request<{ priceRules: Array<{ state: string }>; priceWork: unknown[]; fakeProviderCalls: { bars: number; splits: number } }>(stub, '__test/inspect');
    expect(noActiveRule.body.priceRules[0]?.state).toBe('disabled');
    expect(noActiveRule.body.priceWork).toHaveLength(0);
    expect(noActiveRule.body.fakeProviderCalls).toEqual({ bars: 0, splits: 0 });

    await request(stub, 'cancel-reminder', { ownerId, reminderId: reminder.body.result.id, now });
    expect((await inspect(stub)).alarm).toBeNull();
  });

  it('rolls back the price rule, revision, listing work, and combined alarm when creation fails', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-rollback-${crypto.randomUUID()}`);
    await configurePriceProvider(stub, {});
    await request(stub, '__test/fail-next-write');
    const result = await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));
    expect(result.status).toBe(500);
    const state = await request<{ priceRules: unknown[]; priceWork: unknown[]; alarm: number | null }>(stub, '__test/inspect');
    expect(state.body.priceRules).toHaveLength(0);
    expect(state.body.priceWork).toHaveLength(0);
    expect(state.body.alarm).toBeNull();
  });

  it('materializes due T001 review and email retry work before waiting on a slow price fetch', async () => {
    const { ownerId, itemId, stub, now } = await fixture(true, `price-does-not-starve-${crypto.randomUUID()}`);
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app', 'email'],
    }));
    await configurePriceProvider(stub, { barDelayMs: 1000 });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));

    const running = runDurableObjectAlarm(stub);
    type InFlightState = {
      occurrences: Array<{ state: string }>;
      deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
      fakeProviderCalls: { bars: number; splits: number };
    };
    let inFlight: InFlightState | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const state = await request<InFlightState>(stub, '__test/inspect');
      if (state.body.fakeProviderCalls?.bars) {
        inFlight = state.body;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(inFlight).not.toBeNull();
    expect(inFlight!.occurrences).toHaveLength(1);
    expect(inFlight!.deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 1 });
    await running;
  });

  it('tombstones an item during a claimed daily fetch and ignores the late response', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-delete-race-${crypto.randomUUID()}`);
    const future = futurePriceCheck();
    await configurePriceProvider(stub, { barDelayMs: 500 });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, future.activationAt));

    const running = runPriceWork(stub, future.runAt);
    let requestStarted = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const state = await request<{ fakeProviderCalls: { bars: number; splits: number } }>(stub, '__test/inspect');
      if (state.body.fakeProviderCalls.bars === 1) {
        requestStarted = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(requestStarted).toBe(true);
    const deleted = await request<{ result: { deleted: boolean; inFlight: number } }>(stub, 'delete-item', { ownerId, itemId, now: future.runAt });
    expect(deleted.body.result.deleted).toBe(true);
    await running;

    const state = await request<{ priceRules: Array<{ state: string; blocked_reason: string | null }>; priceEvents: unknown[]; priceWork: unknown[] }>(stub, '__test/inspect');
    expect(state.body.priceRules[0]).toMatchObject({ state: 'disabled', blocked_reason: 'The saved item was deleted.' });
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceWork).toHaveLength(0);
  });

  it('keeps the in-app event while push is synthetically accepted and price email is retried', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-email-${crypto.randomUUID()}`);
    await bindTestPushDevice(ownerId);
    await configurePriceProvider(stub, { barValues: { open: '100', high: '110', low: '98', close: '105' } });
    await request(stub, 'set-email-preference', { ownerId, enabled: true, now: Date.now() });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, {
      threshold: '100',
      channels: ['push', 'in_app', 'email'],
    }));
    await runPriceWork(stub, Date.now());

    const beforeSend = await request<{
      priceEvents: Array<{ id: string; strategy_snapshot: string }>;
      notificationCount: number;
      inboxCount: number;
      deliveries: Array<{ state: string; attempt_count: number }>;
      pushDeliveries: Array<{ state: string; attempt_count: number; deep_link: string; provider_message_id: string | null }>;
      providerRequestsReserved: number;
    }>(stub, '__test/inspect');
    expect(beforeSend.body.priceEvents).toHaveLength(1);
    expect(beforeSend.body.notificationCount).toBe(1);
    expect(beforeSend.body.inboxCount).toBe(1);
    expect(beforeSend.body.deliveries[0]?.state).toBe('pending');
    expect(beforeSend.body.deliveries[0]?.attempt_count).toBeLessThanOrEqual(1);
    expect(beforeSend.body.pushDeliveries).toHaveLength(1);
    expect(beforeSend.body.pushDeliveries[0]).toMatchObject({
      state: 'captured_local', attempt_count: 1,
      deep_link: `/price-events/${beforeSend.body.priceEvents[0]!.id}`,
    });
    expect(beforeSend.body.providerRequestsReserved).toBe(3);
    const email = await latestEmailDelivery(stub);
    expect(email?.idempotency_key).toBe(`price-${beforeSend.body.priceEvents[0]!.id}`);
    expect(email?.payload_json).toContain(`/price-events/${beforeSend.body.priceEvents[0]!.id}`);
    const emailPayload = JSON.parse(email?.payload_json ?? '{}') as { text?: string };
    expect(emailPayload.text).toContain('Strategy version: V1.');
    expect(emailPayload.text).toContain('Original strategy:\nOriginal multiline strategy.');

    await runDurableObjectAlarm(stub);
    const afterFailure = await request<{
      deliveries: Array<{ state: string; attempt_count: number }>;
      pushDeliveries: Array<{ state: string; attempt_count: number; provider_message_id: string | null }>;
      inboxCount: number;
    }>(stub, '__test/inspect');
    expect(afterFailure.body.deliveries[0]).toMatchObject({ state: 'pending', attempt_count: 1 });
    expect(afterFailure.body.pushDeliveries[0]).toMatchObject({
      state: 'captured_local', attempt_count: 1, provider_message_id: expect.stringMatching(/^synthetic-/),
    });
    expect(afterFailure.body.inboxCount).toBe(1);
  });

  it('defers work at the app-owned Alpha Vantage minute and rolling-day request caps', async () => {
    const future = futurePriceCheck();
    for (const reservation of [
      { count: 3, at: future.runAt - 30_000, expectedRetryAt: future.runAt + 31_000 },
      { count: 18, at: future.runAt - 30_000, expectedRetryAt: future.runAt - 30_000 + 24 * 60 * 60_000 + 1_000 },
    ]) {
      const { ownerId, itemId, stub } = await fixture(true, `price-request-budget-${crypto.randomUUID()}`);
      await configurePriceProvider(stub, {});
      await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, future.activationAt));
      await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec(
          "INSERT INTO dispatcher_meta(key, value) VALUES ('price_request_reservations_alpha-vantage', ?)",
          JSON.stringify([{ at: reservation.at, count: reservation.count }]),
        );
      });

      await runPriceWork(stub, future.runAt);
      const state = await request<{
        priceWork: Array<{ error_code: string; next_check_at: number }>;
        fakeProviderCalls: { bars: number; splits: number };
      }>(stub, '__test/inspect');
      expect(state.body.priceWork[0]).toMatchObject({ error_code: 'request_budget', next_check_at: reservation.expectedRetryAt });
      expect(state.body.fakeProviderCalls).toEqual({ bars: 0, splits: 0 });
    }
  });

  it('wakes for the earlier ready Alpha provider when Alpaca is cooling down on budget', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-cross-provider-budget-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'hit', 'hit');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const now = Date.now();
    const alphaReadyAt = now + 60 * 60_000;
    const alpacaBudgetReadyAt = now + 20 * 60 * 60_000 + 1_000;
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('alpha_vantage_next_permitted_at', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value', String(alphaReadyAt),
      );
      sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('price_request_reservations_alpaca', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        JSON.stringify([{ at: now - 4 * 60 * 60_000, count: 18 }]),
      );
    });

    await runPriceWork(stub, now, original.listingKey);
    const deferred = await request<{
      priceWork: Array<{ error_code: string; next_check_at: number }>;
      alarm: number | null;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
    }>(stub, '__test/inspect');
    expect(deferred.body.priceWork[0]).toMatchObject({ error_code: 'provider_cooldown', next_check_at: alphaReadyAt });
    expect(deferred.body.alarm).toBe(alphaReadyAt);
    expect(deferred.body.syntheticAlphaHttpRequests).toBe(0);
    expect(deferred.body.syntheticAlpacaHttpRequests).toBe(0);

    await runPriceWork(stub, alphaReadyAt + 1_000, original.listingKey);
    const resumed = await request<{
      priceEvents: Array<{ data_provider: string }>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
    }>(stub, '__test/inspect');
    expect(resumed.body.syntheticAlphaHttpRequests).toBe(3);
    expect(resumed.body.syntheticAlpacaHttpRequests).toBe(0);
    expect(resumed.body.priceEvents[0]?.data_provider).toBe('alpha-vantage');
    expect(alpacaBudgetReadyAt).toBeGreaterThan(alphaReadyAt);
  });

  it('applies schema version 4 over T001 data without losing snapshots, pending email, tombstones, or alarms', async () => {
    const { ownerId, itemId, stub, now } = await fixture(true, `price-schema-upgrade-${crypto.randomUUID()}`);
    await request(stub, 'create-reminder', reminderBody(ownerId, itemId, now, {
      scheduledAt: now - 60_000,
      channels: ['in_app', 'email'],
    }));
    await runDurableObjectAlarm(stub);
    const due = await request<{ result: { events: Array<{ id: string; strategySnapshot: string }> } }>(stub, 'list-item', { ownerId, itemId });
    expect(due.body.result.events[0]).toMatchObject({
      strategySnapshot: 'Buy only while the thesis remains true.\nKeep this line exactly.',
    });
    const tombstonedItemId = crypto.randomUUID();
    await request(stub, 'delete-item', { ownerId, itemId: tombstonedItemId, now });

    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        'DROP TABLE price_events; DROP TABLE price_gaps; DROP TABLE price_observations; DROP TABLE price_listing_work; ' +
          'DROP TABLE price_rule_revisions; DROP TABLE price_rules; DELETE FROM dispatcher_schema_migrations WHERE version IN (3, 4)',
      );
    });
    await evictDurableObject(stub);

    const restored = await request<{ result: { events: Array<{ id: string; strategySnapshot: string }> } }>(stub, 'list-item', { ownerId, itemId });
    expect(restored.body.result.events[0]).toMatchObject({
      strategySnapshot: 'Buy only while the thesis remains true.\nKeep this line exactly.',
    });
    const preserved = await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return {
        migrations: sql.exec<{ version: number }>('SELECT version FROM dispatcher_schema_migrations').toArray().map((row) => row.version),
        email: sql.exec<{ state: string; attempt_count: number }>('SELECT state, attempt_count FROM email_deliveries').toArray()[0],
        tombstone: sql.exec<{ state: string }>('SELECT state FROM scheduler_items WHERE item_id = ?', tombstonedItemId).toArray()[0],
        alarm: sql.exec<{ at: number | null }>('SELECT MIN(next_attempt_at) AS at FROM email_deliveries WHERE state = \'pending\'').toArray()[0]?.at,
      };
    });
    expect(preserved.migrations).toEqual(expect.arrayContaining([1, 2, 3, 4]));
    expect(preserved.email).toMatchObject({ state: 'pending', attempt_count: 1 });
    expect(preserved.tombstone).toEqual({ state: 'deleted' });
    expect(preserved.alarm).not.toBeNull();
  });

  it('does not busy-loop on a terminal provider authorization failure', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-auth-${crypto.randomUUID()}`);
    await configurePriceProvider(stub, { splitFailure: 'The corporate-action provider rejected the configured key or plan.' });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen));
    await runPriceWork(stub, publishedAfterBackfill);
    const state = await request<{ priceEvents: unknown[]; priceRules: Array<{ state: string }> ; priceWork: Array<{ status: string; next_check_at: number | null; error_code: string }>; fakeProviderCalls: { bars: number; splits: number } }>(stub, '__test/inspect');
    expect(state.body.fakeProviderCalls).toEqual({ bars: 0, splits: 1 });
    expect(state.body.priceEvents).toHaveLength(0);
    expect(state.body.priceRules[0]?.state).toBe('blocked');
    expect(state.body.priceWork[0]).toMatchObject({ status: 'blocked', next_check_at: null, error_code: 'provider_unavailable' });
  });

  it('reports blocked price monitoring once across restarts using the selected delivery channels', async () => {
    const { ownerId, itemId, stub } = await fixture();
    await bindTestPushDevice(ownerId);
    await configurePriceProvider(stub, { splitFailure: 'The corporate-action provider rejected the configured key or plan.' });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, {
      channels: ['push', 'in_app', 'email'],
    }));
    await runPriceWork(stub, publishedAfterBackfill);
    await runDurableObjectAlarm(stub);
    await evictDurableObject(stub);
    await request(stub, '__test/run-alarm');
    const inbox = await request<{result: {items: { title: string; body: string; deepLink: string }[]}}>(
      stub, 'list-inbox', { ownerId },
    );
    expect(inbox.body.result.items).toHaveLength(1);
    expect(inbox.body.result.items[0]).toMatchObject({
      title: 'Price monitoring is blocked', deepLink: '/items/' + itemId,
    });
    const summary = await request<{
      priceEvents: unknown[]; notificationCount: number; deliveries: unknown[]; pushDeliveries: {state: string; deep_link: string}[];
    }>(stub, '__test/inspect');
    expect(summary.body.priceEvents).toHaveLength(0);
    expect(summary.body.notificationCount).toBe(1);
    expect(summary.body.deliveries).toHaveLength(1);
    expect(summary.body.pushDeliveries).toEqual([expect.objectContaining({
      state: 'captured_local', deep_link: '/items/' + itemId,
    })]);
    const email = await latestEmailDelivery(stub);
    expect(email?.payload_json).toContain('/items/' + itemId);
    expect(email?.payload_json).not.toContain('Original multiline strategy');
  });

  it.each([{ channels: [] }, { channels: ['email'] }, { channels: null }])('honors price monitoring channels $channels', async ({ channels }) => {
    const { ownerId, itemId, stub } = await fixture();
    await testEnv.DB.prepare("UPDATE user_settings SET default_price_alert_channels = ? WHERE user_id = ?")
      .bind('["in_app"]', ownerId).run();
    await configurePriceProvider(stub, { splitFailure: 'The corporate-action provider rejected the configured key or plan.' });
    await request(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, activationBeforeOpen, {
      channels,
    }));
    await runPriceWork(stub, publishedAfterBackfill);
    await request(stub, '__test/run-alarm');
    const summary = await request<{ inboxCount: number; deliveries: unknown[]; pushDeliveries: unknown[] }>(stub, '__test/inspect');
    expect(summary.body.inboxCount).toBe(channels === null ? 1 : 0);
    expect(summary.body.deliveries).toHaveLength(channels?.includes('email') ? 1 : 0);
    expect(summary.body.pushDeliveries).toHaveLength(0);
  });

  it('backfills a previously blocked price rule and reports a later outage after a successful check', async () => {
    const { ownerId, itemId, stub } = await fixture();
    const { body } = await request<{ result: { id: string } }>(stub, 'create-price-rule',
      priceRuleBody(ownerId, itemId, Date.now() + 3 * 86400_000));
    const ruleId = body.result.id;
    // Recreate the state of this DO before migration 7.
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec('DROP TRIGGER price_monitor_blocked; DROP TRIGGER price_monitor_recovery; DROP TABLE price_monitor_incidents; DELETE FROM dispatcher_schema_migrations WHERE version = 7');
      sql.exec("UPDATE price_rules SET state='blocked', updated_at=? WHERE id=?", Date.now() - 1000, ruleId);
      sql.exec("UPDATE price_listing_work SET status='blocked', next_check_at=NULL");
      await state.storage.deleteAlarm();
    });
    await evictDurableObject(stub);
    await request(stub, '__test/run-alarm');
    await request(stub, '__test/run-alarm');
    const list = () => request<{ result: { items: {id: string; title: string}[] } }>(stub, 'list-inbox', { ownerId });
    expect((await list()).body.result.items).toHaveLength(1);
    // A successful check closes the first incident. A subsequent block on
    // the same rule revision must create a new notification occurrence.
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec("UPDATE price_rules SET state='active', last_checked_session_date='2026-10-02' WHERE id=?", ruleId);
      sql.exec("UPDATE price_rules SET state='blocked', updated_at=? WHERE id=?", Date.now() - 1, ruleId);
    });
    await request(stub, '__test/run-alarm');
    const items = (await list()).body.result.items;
    expect(items.map((item) => item.title)).toEqual(['Price monitoring is blocked', 'Price monitoring is blocked']);
    expect(new Set(items.map((item) => item.id)).size).toBe(2);
  });

  it('recovers a blocked Alpha rule on the ready Alpaca provider during Alpha cooldown', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `f010-full-chain-owner-recovery-${crypto.randomUUID()}`);
    await configureAlphaAlpacaFallback(stub, ownerId, 'hit', 'hit');
    const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
    const now = Date.now();
    const alphaCooldownUntil = now + 60 * 60_000;
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "UPDATE price_rules SET state = 'blocked', blocked_reason = ? WHERE id = ?",
        'Alpha Vantage did not return the requested market data.', original.ruleId,
      );
      sql.exec(
        "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, error_code = 'provider_response_rejected', error_summary = ? WHERE listing_key = ?",
        'Daily price source failure: provider=alpha-vantage; category=provider_response_rejected; function=SPLITS; http_status=200.',
        original.listingKey,
      );
      sql.exec(
        "INSERT INTO dispatcher_meta(key, value) VALUES ('alpha_vantage_next_permitted_at', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value', String(alphaCooldownUntil),
      );
    });

    const recovered = await request<{ result: { recovered: boolean; nextCheckAt: number } }>(
      stub,
      'recover-blocked-price-rule',
      {
        ownerId, ruleId: original.ruleId, revision: 1,
        requestId: `recover-alpaca-ready-${crypto.randomUUID()}`,
        acknowledgeUnknownReadiness: true, now,
      },
    );
    expect(recovered.status).toBe(200);
    expect(recovered.body.result.recovered).toBe(true);
    expect(recovered.body.result.nextCheckAt).toBeLessThan(alphaCooldownUntil);
    const state = await request<{
      priceWork: Array<{ status: string; next_check_at: number }>;
      syntheticAlphaHttpRequests: number;
      syntheticAlpacaHttpRequests: number;
      priceRules: Array<{ state: string; revision: number }>;
    }>(stub, '__test/inspect');
    expect(state.body.priceWork[0]?.next_check_at).toBe(recovered.body.result.nextCheckAt);
    expect(state.body.priceWork[0]?.status).toBe('active');
    expect(state.body.syntheticAlphaHttpRequests).toBe(0);
    expect(state.body.syntheticAlpacaHttpRequests).toBe(0);
    expect(state.body.priceRules[0]).toMatchObject({ state: 'active', revision: 1 });
  });

  it('recovers the original eligible Alpha rule once, preserving its revision, channels, and terminal peers', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-recovery-${crypto.randomUUID()}`);
    const activation = Date.parse('2026-10-01T13:00:00.000Z');
    const futureActivation = Date.now() + 48 * 60 * 60_000;
    const failedCheck = Date.parse('2026-10-02T14:15:00.000Z');
    const recoveryNow = failedCheck + 60_000;
    await configureAlphaProvider(stub, ownerId, 'entitlement');
    const original = await request<{ result: { id: string; revision: number } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, {
      threshold: '1', versionId: 'version-2', versionNo: 2,
      strategySnapshot: 'The original V2 AAPL strategy.', channels: ['in_app', 'email'],
    }));
    const sibling = await request<{ result: { id: string } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, {
      direction: 'lower', threshold: '50', versionId: 'version-1', versionNo: 1,
      strategySnapshot: 'A separate shared-listing condition.', channels: [],
    }));
    const terminal = await request<{ result: { id: string; revision: number } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, {
      threshold: '999', versionId: 'version-3', versionNo: 3,
      strategySnapshot: 'A condition disabled before the provider failure.', channels: [],
    }));
    await request(stub, 'disable-price-rule', {
      ownerId, ruleId: terminal.body.result.id, revision: terminal.body.result.revision, now: futureActivation + 60_000,
    });

    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE listing_key = ? AND state = 'active'",
        activation, alphaListingKey(),
      );
      sql.exec(
        "UPDATE price_rule_revisions SET first_session_date = '2026-10-01' WHERE revision = 1 AND rule_id IN " +
          "(SELECT id FROM price_rules WHERE listing_key = ? AND state = 'active')",
        alphaListingKey(),
      );
    });
    await runPriceWork(stub, failedCheck, alphaListingKey());
    const blocked = await request<{
      priceRules: Array<{ id: string; state: string; blocked_reason: string | null; revision: number }>;
      priceWork: Array<{ status: string; error_code: string | null; error_summary: string | null }>;
      priceEvents: unknown[];
    }>(stub, '__test/inspect');
    expect(blocked.body.priceEvents).toHaveLength(0);
    expect(blocked.body.priceWork[0]).toMatchObject({
      status: 'blocked', error_code: 'provider_endpoint_entitlement',
      error_summary: 'Daily price source failure: provider=alpha-vantage; category=provider_endpoint_entitlement; function=SPLITS; http_status=403.',
    });
    expect(blocked.body.priceRules.find((rule) => rule.id === terminal.body.result.id)).toMatchObject({ state: 'disabled', revision: 2 });
    expect(blocked.body.priceRules.find((rule) => rule.id === original.body.result.id)).toMatchObject({
      state: 'blocked', revision: original.body.result.revision,
      blocked_reason: 'Alpha Vantage rejected the configured key or endpoint entitlement.',
    });
    await request(stub, '__test/run-alarm');
    const monitorInbox = await request<{ result: { items: {title: string}[] } }>(stub, 'list-inbox', { ownerId });
    expect(monitorInbox.body.result.items).toEqual([expect.objectContaining({title: 'Price monitoring is blocked'})]);

    await configureAlphaProvider(stub, ownerId, 'hit');
    const recoveryBody = {
      ownerId,
      ruleId: original.body.result.id,
      revision: original.body.result.revision,
      requestId: 'recover-original-aapl-20261002',
      acknowledgeUnknownReadiness: true,
      now: recoveryNow,
    };
    const wrongOwner = await request(stub, 'recover-blocked-price-rule', { ...recoveryBody, ownerId: crypto.randomUUID() });
    expect(wrongOwner.status).toBe(404);
    const unconfirmed = await request(stub, 'recover-blocked-price-rule', { ...recoveryBody, acknowledgeUnknownReadiness: false });
    expect(unconfirmed.status).toBe(422);

    const recovered = await request<{ result: Record<string, unknown> }>(stub, 'recover-blocked-price-rule', recoveryBody);
    expect(recovered.status).toBe(200);
    expect(recovered.body.result).toMatchObject({
      recovered: true, ruleId: original.body.result.id, revision: original.body.result.revision, affectedRuleCount: 2,
    });
    const preservedBeforeCheck = await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{
        state: string; revision: number; activated_at: number; first_session_date: string;
        last_checked_session_date: string | null; processed_through_session_date: string | null;
        threshold: string; version_no: number; strategy_snapshot: string; channels_json: string | null;
      }>(
        'SELECT state, revision, activated_at, first_session_date, last_checked_session_date, processed_through_session_date, ' +
          'threshold, version_no, strategy_snapshot, channels_json FROM price_rules WHERE id = ?', original.body.result.id,
      ).toArray()[0];
    });
    expect(preservedBeforeCheck).toMatchObject({
      state: 'active', revision: original.body.result.revision, activated_at: activation, first_session_date: '2026-10-01',
      last_checked_session_date: null, processed_through_session_date: null, threshold: '1', version_no: 2,
      strategy_snapshot: 'The original V2 AAPL strategy.', channels_json: '["in_app","email"]',
    });
    expect((await request<{ result: Record<string, unknown> }>(stub, 'recover-blocked-price-rule', recoveryBody)).body.result)
      .toEqual(recovered.body.result);

    await runPriceWork(stub, recoveryNow, alphaListingKey());
    await runPriceWork(stub, recoveryNow, alphaListingKey());
    const finalState = await request<{
      priceEvents: Array<Record<string, unknown> & { session_date: string; rule_id: string; rule_revision: number; version_no: number; strategy_snapshot: string }>;
      priceRules: Array<{ id: string; state: string; revision: number; processed_through_session_date: string | null }>;
      notificationCount: number;
      inboxCount: number;
      deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
    }>(stub, '__test/inspect');
    expect(finalState.body.priceEvents).toEqual([
      expect.objectContaining({
        session_date: '2026-10-01', rule_id: original.body.result.id, rule_revision: 1,
        version_no: 2, strategy_snapshot: 'The original V2 AAPL strategy.',
      }),
    ]);
    expect(finalState.body.priceRules.find((rule) => rule.id === original.body.result.id)).toMatchObject({ state: 'triggered', revision: 1 });
    expect(finalState.body.priceRules.find((rule) => rule.id === sibling.body.result.id)).toMatchObject({ state: 'active' });
    expect(finalState.body.priceRules.find((rule) => rule.id === terminal.body.result.id)).toMatchObject({ state: 'disabled', revision: 2 });
    expect(finalState.body.notificationCount).toBe(2);
    expect(finalState.body.inboxCount).toBe(2);
    expect(finalState.body.deliveries).toHaveLength(2);
    expect(finalState.body.deliveries).toContainEqual(expect.objectContaining({
      state: 'pending', attempt_count: expect.any(Number), next_attempt_at: expect.any(Number),
    }));

    const conflictingRetry = await request(stub, 'recover-blocked-price-rule', {
      ...recoveryBody, requestId: 'recover-original-aapl-second',
    });
    expect(conflictingRetry.status).toBe(409);
    const eventAndDeliveryCounts = await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return {
        events: sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM price_events WHERE rule_id = ?', original.body.result.id).toArray()[0]?.count,
        deliveries: sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM email_deliveries d JOIN price_events e ON e.id = d.occurrence_id WHERE e.rule_id = ?', original.body.result.id).toArray()[0]?.count,
      };
    });
    expect(eventAndDeliveryCounts).toEqual({ events: 1, deliveries: 1 });
  });

  it.each([
    ['Daily provider failure: category=provider_response_rejected; function=SPLITS; http_status=200.', 200],
    ['Daily price source failure: provider=alpha-vantage; category=provider_response_rejected; function=SPLITS; http_status=200.', 200],
    ['Daily price source failure: provider=alpha-vantage; category=provider_response_rejected; function=SPLITS; http_status=403.', 409],
    ['Daily price source failure: provider=other; category=provider_response_rejected; function=SPLITS; http_status=200.', 409],
    ['Daily price source failure: provider=alpha-vantage; category=provider_response_rejected; function=OVERVIEW; http_status=200.', 409],
    ['Daily price source failure: provider=alpha-vantage; category=provider_endpoint_entitlement; function=SPLITS; http_status=200.', 409],
  ] as const)(
    'recovers only the saved Alpha SPLITS HTTP 200 response rejection without changing the rule revision', async (summary, expectedStatus) => {
      const { ownerId, itemId, stub } = await fixture(true, `f007-response-recovery-${crypto.randomUUID()}`);
      await configureAlphaAlpacaFallback(stub, ownerId, 'hit', 'hit');
      const original = await createDueAaplAlarmRule(stub, ownerId, itemId);
      const blockedReason = 'Alpha Vantage did not return the requested market data.';
      await runInDurableObject(stub, (_instance, state) => {
        const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
        sql.exec(
          "UPDATE price_rules SET state = 'blocked', blocked_reason = ? WHERE id = ?",
          blockedReason, original.ruleId,
        );
        sql.exec(
          "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, error_code = 'provider_response_rejected', error_summary = ? WHERE listing_key = ?",
          summary, original.listingKey,
        );
      });

      const result = await request<{ result?: Record<string, unknown> }>(stub, 'recover-blocked-price-rule', {
        ownerId, ruleId: original.ruleId, revision: 1,
        requestId: `recover-response-${expectedStatus}-${crypto.randomUUID()}`,
        acknowledgeUnknownReadiness: true, now: Date.now(),
      });
      expect(result.status).toBe(expectedStatus);
      if (expectedStatus === 200) {
        expect(result.body.result).toMatchObject({ recovered: true, ruleId: original.ruleId, revision: 1 });
        const preserved = await runInDurableObject(stub, (_instance, state) => {
          const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
          return sql.exec<{
            state: string; revision: number; activated_at: number; first_session_date: string;
            threshold: string; version_no: number; strategy_snapshot: string;
          }>(
            'SELECT state, revision, activated_at, first_session_date, threshold, version_no, strategy_snapshot ' +
              'FROM price_rules WHERE id = ?', original.ruleId,
          ).toArray()[0];
        });
        expect(preserved).toMatchObject({
          state: 'active', revision: 1, activated_at: original.activatedAt, first_session_date: '2026-10-01',
          threshold: '1', version_no: 2, strategy_snapshot: 'Original AAPL V2 strategy.',
        });
      }
      const state = await request<{
        syntheticAlphaHttpRequests: number; syntheticAlpacaHttpRequests: number;
      }>(stub, '__test/inspect');
      expect(state.body.syntheticAlphaHttpRequests).toBe(0);
      expect(state.body.syntheticAlpacaHttpRequests).toBe(0);
    },
  );

  it('keeps evaluated sessions through recovery and does not invent an event for a missing bar', async () => {
    const { ownerId, itemId, stub } = await fixture(true, `price-alpha-recovery-gap-${crypto.randomUUID()}`);
    const activation = Date.parse('2026-10-01T13:00:00.000Z');
    const futureActivation = Date.now() + 48 * 60 * 60_000;
    await configureAlphaProvider(stub, ownerId, 'nonhit');
    const created = await request<{ result: { id: string; revision: number } }>(stub, 'create-price-rule', priceRuleBody(ownerId, itemId, futureActivation, {
      threshold: '105', versionId: 'version-2', versionNo: 2,
      strategySnapshot: 'The original V2 strategy.', channels: ['in_app'],
    }));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec(
        "UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?",
        activation, created.body.result.id,
      );
      sql.exec(
        "UPDATE price_rule_revisions SET first_session_date = '2026-10-01' WHERE rule_id = ? AND revision = 1",
        created.body.result.id,
      );
    });
    const firstCheck = Date.parse('2026-10-02T14:15:00.000Z');
    const failedCheck = Date.parse('2026-10-06T14:15:00.000Z');
    await runPriceWork(stub, firstCheck, alphaListingKey());
    await configureAlphaProvider(stub, ownerId, 'entitlement');
    await runPriceWork(stub, failedCheck, alphaListingKey());
    await configureAlphaProvider(stub, ownerId, 'empty-bars');

    const recoveryNow = failedCheck + 60_000;
    const recoveryBody = {
      ownerId, ruleId: created.body.result.id, revision: created.body.result.revision,
      requestId: 'recover-evaluated-aapl-20261005', acknowledgeUnknownReadiness: true, now: recoveryNow,
    };
    const recovered = await request<{ result: { recovered: boolean } }>(stub, 'recover-blocked-price-rule', recoveryBody);
    expect(recovered.status).toBe(200);
    expect(recovered.body.result.recovered).toBe(true);
    const beforeFetch = await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{ processed_through_session_date: string | null; state: string }>(
        'SELECT processed_through_session_date, state FROM price_rules WHERE id = ?', created.body.result.id,
      ).toArray()[0];
    });
    expect(beforeFetch).toEqual({ processed_through_session_date: '2026-10-01', state: 'active' });

    await runPriceWork(stub, recoveryNow, alphaListingKey());
    const afterMissingBar = await request<{
      priceEvents: unknown[];
      priceRules: Array<{ id: string; state: string; last_checked_session_date: string | null; processed_through_session_date: string | null }>;
      priceGaps: Array<{ session_date: string; attempt_count: number; state: string }>;
    }>(stub, '__test/inspect');
    expect(afterMissingBar.body.priceEvents).toHaveLength(0);
    expect(afterMissingBar.body.priceRules[0]).toMatchObject({
      id: created.body.result.id, state: 'active', last_checked_session_date: '2026-10-01',
      processed_through_session_date: '2026-10-01',
    });
    expect(afterMissingBar.body.priceGaps).toContainEqual(expect.objectContaining({
      session_date: '2026-10-02', attempt_count: 1, state: 'retrying',
    }));
    expect((await request<{ result: { recovered: boolean } }>(stub, 'recover-blocked-price-rule', recoveryBody)).body.result.recovered)
      .toBe(true);
    expect((await runInDurableObject(stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return sql.exec<{ processed_through_session_date: string | null }>(
        'SELECT processed_through_session_date FROM price_rules WHERE id = ?', created.body.result.id,
      ).toArray()[0]?.processed_through_session_date;
    }))).toBe('2026-10-01');
  });
});
