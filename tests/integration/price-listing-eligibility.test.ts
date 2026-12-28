import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { DISPATCHER_INSTANCE_NAME } from '../../worker/src/adapters/durable-objects/dispatcher-client';
import { KvInstrumentDirectory } from '../../worker/src/adapters/cache/kv-instrument-directory';
import { FakeMarketDataProvider } from '../../worker/src/adapters/marketdata/fake';
import { refreshInstrumentDirectory } from '../../worker/src/app/instruments/directory-refresh';
import { FixedClock } from '../../worker/src/domain/time/clock';
import { api } from '../../worker/src/routes/app';

const ORIGIN = 'http://localhost:8787';
const NOW = 1_788_600_000_000;
const OWNER_EMAIL = 'price-listing-eligibility@example.test';
const LEGACY_ALPHA_BLOCK = 'Alpha Vantage rejected the configured key or endpoint entitlement.';

async function resetAll() {
  for (const table of [
    'thesis_versions',
    'theses',
    'lots',
    'investment_items',
    'instruments',
    'sessions',
    'accounts',
    'verifications',
    'user_settings',
    'users',
  ]) {
    await env.DB.prepare(`delete from ${table}`).run();
  }
  const { keys } = await env.CACHE.list();
  await Promise.all(keys.map((key) => env.CACHE.delete(key.name)));
  await refreshInstrumentDirectory(
    new FakeMarketDataProvider(),
    new KvInstrumentDirectory(env.CACHE),
    new FixedClock(NOW),
    ['US', 'L'],
  );
  const dispatcher = env.DISPATCHER.get(env.DISPATCHER.idFromName(DISPATCHER_INSTANCE_NAME));
  const reset = await dispatcher.fetch(new Request('https://dispatcher.test/__test/reset', { method: 'POST' }));
  expect(reset.status).toBe(200);
}

async function signIn(email = OWNER_EMAIL): Promise<string> {
  await SELF.fetch(`${ORIGIN}/api/v1/auth/sign-in/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, callbackURL: '/' }),
  });
  const verification = await env.DB.prepare(
    'select identifier from verifications order by created_at desc limit 1',
  ).first<{ identifier: string }>();
  if (!verification) throw new Error('The local sign-in fixture did not create a verification token.');
  const response = await SELF.fetch(
    `${ORIGIN}/api/v1/auth/magic-link/verify?token=${encodeURIComponent(verification.identifier)}&callbackURL=/`,
    { redirect: 'manual' },
  );
  const cookie = response.headers.getSetCookie().find((value) => value.includes('session_token'))?.split(';')[0];
  if (!cookie) throw new Error('The local sign-in fixture did not issue a session cookie.');
  await SELF.fetch(`${ORIGIN}/api/v1/me`, { headers: { cookie } });
  return cookie;
}

function alphaEnv(ownerId: string): Cloudflare.Env {
  return {
    ...env,
    DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
    ALPHA_VANTAGE_API_KEY: 'synthetic-test-value-no-provider-call',
    PRICE_EVENTS_LIVE_ENABLED: 'true',
    PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
    PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
    PRICE_EVENTS_OWNER_USER_ID: ownerId,
  } as Cloudflare.Env;
}

function alphaAlpacaEnv(ownerId: string): Cloudflare.Env {
  return {
    ...alphaEnv(ownerId),
    PRICE_EVENTS_ALPACA_FALLBACK_ENABLED: 'true',
    ALPACA_API_KEY_ID: 'synthetic-test-key-id-no-provider-call',
    ALPACA_API_SECRET_KEY: 'synthetic-test-secret-no-provider-call',
    ALPACA_TRADING_ENV: 'paper',
    PRICE_EVENTS_ALPACA_SPLIT_COVERAGE_VERIFIED: 'true',
    PRICE_EVENTS_ALPACA_DISPLAY_RIGHTS_VERIFIED: 'true',
  } as Cloudflare.Env;
}

async function directPriceRequest<T>(
  method: string,
  path: string,
  cookie: string,
  selectedEnv: Cloudflare.Env,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers = new Headers({ cookie, ...extraHeaders });
  if (typeof body !== 'undefined') headers.set('content-type', 'application/json');
  const response = await api.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(typeof body === 'undefined' ? {} : { body: JSON.stringify(body) }),
  }), selectedEnv);
  return { status: response.status, body: await response.json().catch(() => null) as T };
}

let cookie: string;

beforeEach(async () => {
  await resetAll();
  cookie = await signIn();
});

async function createAaplThroughSearchAndSave() {
  const search = await SELF.fetch(`${ORIGIN}/api/v1/instruments/search?q=AAPL`, { headers: { cookie } });
  expect(search.status).toBe(200);
  const searchBody = await search.json() as { results: Array<Record<string, unknown>> };
  const result = searchBody.results.find((row) => row.symbol === 'AAPL');
  expect(result).toMatchObject({ symbol: 'AAPL', exchange: 'NASDAQ', mic: 'XNAS', currency: 'USD', figi: 'BBG000B9XRY4' });
  expect(result?.instrumentRef).toBe('fake:AAPL');

  const saved = await SELF.fetch(`${ORIGIN}/api/v1/investment-items`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      instrumentRef: result?.instrumentRef,
      intent: 'watching',
      thesis: { body: 'Catalog-backed saved strategy for the isolated price-route regression.' },
    }),
  });
  expect(saved.status).toBe(201);
  const item = await saved.json() as {
    id: string;
    symbol: string;
    exchange: string;
    currency: string;
    thesis: { currentVersionId: string };
  };
  expect(item).toMatchObject({ symbol: 'AAPL', exchange: 'NASDAQ', currency: 'USD' });
  const stored = await env.DB.prepare(
    'select instrument_id from investment_items where id = ?',
  ).bind(item.id).first<{ instrument_id: string }>();
  if (!stored) throw new Error('The saved listing fixture did not create its linked instrument.');
  return { item, instrumentId: stored.instrument_id };
}

async function ownerId(): Promise<string> {
  const user = await env.DB.prepare('select id from users where email = ?').bind(OWNER_EMAIL).first<{ id: string }>();
  if (!user) throw new Error('The local sign-in fixture did not create its user.');
  return user.id;
}

function dispatcherStub() {
  return env.DISPATCHER.get(env.DISPATCHER.idFromName(DISPATCHER_INSTANCE_NAME));
}

async function dispatcherAction<T>(stub: DurableObjectStub, action: string, body: unknown = {}) {
  const response = await stub.fetch(new Request(`https://dispatcher.test/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as T };
}

async function createLegacyBlockedAlphaRule() {
  const { item } = await createAaplThroughSearchAndSave();
  const userId = await ownerId();
  const priceEnv = alphaEnv(userId);
  const stub = dispatcherStub();
  expect((await dispatcherAction(stub, '__test/configure-alpha-vantage', { ownerId: userId, fixture: 'hit' })).status).toBe(200);

  const savedVersion = await directPriceRequest<{ versionId: string; versionNo: number }>(
    'PUT', `/investment-items/${item.id}/thesis`, cookie, priceEnv,
    { body: 'The original V2 AAPL strategy for the legacy recovery regression.' },
  );
  expect(savedVersion.status).toBe(201);
  expect(savedVersion.body.versionNo).toBe(2);

  const created = await directPriceRequest<{ id: string; revision: number; state: string }>(
    'POST', `/investment-items/${item.id}/price-rules`, cookie, priceEnv,
    { direction: 'upper', threshold: '1', currency: 'USD', versionId: savedVersion.body.versionId, channels: ['in_app', 'email'] },
    { 'Idempotency-Key': `f007-legacy-rule-${crypto.randomUUID()}` },
  );
  expect(created.status).toBe(201);

  const activation = Date.parse('2026-10-01T13:00:00.000Z');
  const notBefore = Date.now() + 60_000;
  const legacy = await runInDurableObject(stub, (_instance, state) => {
    const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
    const row = sql.exec<{ listing_key: string; revision: number }>(
      'SELECT listing_key, revision FROM price_rules WHERE id = ?', created.body.id,
    ).toArray()[0];
    if (!row) throw new Error('The recovery regression did not create its price rule.');
    sql.exec(
      "UPDATE price_rules SET state = 'blocked', blocked_reason = ?, activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?",
      LEGACY_ALPHA_BLOCK, activation, created.body.id,
    );
    sql.exec(
      "UPDATE price_rule_revisions SET first_session_date = '2026-10-01' WHERE rule_id = ? AND revision = ?",
      created.body.id, row.revision,
    );
    sql.exec(
      "UPDATE price_listing_work SET status = 'blocked', next_check_at = NULL, claim_token = NULL, claim_until = NULL, " +
        "retry_count = 0, error_code = 'provider_blocked', error_summary = ?, updated_at = ? WHERE listing_key = ?",
      LEGACY_ALPHA_BLOCK, Date.now(), row.listing_key,
    );
    sql.exec(
      'INSERT INTO dispatcher_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'alpha_vantage_next_permitted_at', String(notBefore),
    );
    return { listingKey: row.listing_key, revision: row.revision };
  });

  return { itemId: item.id, userId, priceEnv, stub, ruleId: created.body.id, revision: legacy.revision, activation, notBefore, listingKey: legacy.listingKey };
}

describe('saved price listing eligibility through search, save, and review routes', () => {
  it('recovers the original generic blocked provider row through the authenticated route exactly once', async () => {
    const legacy = await createLegacyBlockedAlphaRule();
    const recoveryPath = `/price-rules/${legacy.ruleId}/recover`;
    const requestId = 'f007-legacy-authenticated-retry-0001';
    const recoveryBody = { revision: legacy.revision, acknowledgeUnknownReadiness: true };

    const anonymous = await directPriceRequest('POST', recoveryPath, '', legacy.priceEnv, recoveryBody, {
      'Idempotency-Key': 'f007-legacy-anonymous-0001',
    });
    expect(anonymous.status).toBe(401);
    const staleRevision = await directPriceRequest('POST', recoveryPath, cookie, legacy.priceEnv, {
      ...recoveryBody, revision: legacy.revision + 1,
    }, { 'Idempotency-Key': 'f007-legacy-stale-revision-0001' });
    expect(staleRevision.status).toBe(409);
    const falseReadinessClaim = await directPriceRequest('POST', recoveryPath, cookie, legacy.priceEnv, {
      revision: legacy.revision, providerReady: true,
    }, { 'Idempotency-Key': 'f007-legacy-readiness-claim-0001' });
    expect(falseReadinessClaim.status).toBe(422);

    const otherOwner = await signIn(`f007-foreign-${crypto.randomUUID()}@example.test`);
    const foreign = await directPriceRequest('POST', recoveryPath, otherOwner, legacy.priceEnv, recoveryBody, {
      'Idempotency-Key': 'f007-legacy-foreign-owner-0001',
    });
    expect(foreign.status).toBe(403);

    const recovered = await directPriceRequest<{
      recovered: boolean; ruleId: string; revision: number; affectedRuleCount: number; nextCheckAt: number;
    }>('POST', recoveryPath, cookie, legacy.priceEnv, recoveryBody, { 'Idempotency-Key': requestId });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({ recovered: true, ruleId: legacy.ruleId, revision: legacy.revision, affectedRuleCount: 1 });
    const duplicate = await directPriceRequest('POST', recoveryPath, cookie, legacy.priceEnv, recoveryBody, {
      'Idempotency-Key': requestId,
    });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toEqual(recovered.body);

    const beforeProviderRetry = await runInDurableObject(legacy.stub, (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      return {
        rule: sql.exec<{
          state: string; revision: number; activated_at: number; first_session_date: string;
          last_checked_session_date: string | null; processed_through_session_date: string | null;
          threshold: string; version_no: number; strategy_snapshot: string; channels_json: string | null;
        }>(
          'SELECT state, revision, activated_at, first_session_date, last_checked_session_date, processed_through_session_date, ' +
            'threshold, version_no, strategy_snapshot, channels_json FROM price_rules WHERE id = ?', legacy.ruleId,
        ).toArray()[0],
        work: sql.exec<{ status: string; error_code: string | null; error_summary: string | null }>(
          'SELECT status, error_code, error_summary FROM price_listing_work WHERE listing_key = ?', legacy.listingKey,
        ).toArray()[0],
      };
    });
    expect(beforeProviderRetry.rule).toMatchObject({
      state: 'active', revision: legacy.revision, activated_at: legacy.activation, first_session_date: '2026-10-01',
      last_checked_session_date: null, processed_through_session_date: null,
      threshold: '1', version_no: 2, strategy_snapshot: 'The original V2 AAPL strategy for the legacy recovery regression.',
      channels_json: '["in_app","email"]',
    });
    expect(beforeProviderRetry.work).toMatchObject({ status: 'active', error_code: 'provider_blocked', error_summary: LEGACY_ALPHA_BLOCK });

    const retryAt = Math.max(legacy.notBefore + 10_000, Date.now() + 70_000);
    expect((await dispatcherAction(legacy.stub, '__test/run-price-work', {
      listingKey: legacy.listingKey, now: retryAt,
    })).status).toBe(200);
    expect((await dispatcherAction(legacy.stub, '__test/run-price-work', {
      listingKey: legacy.listingKey, now: retryAt,
    })).status).toBe(200);
    const final = await dispatcherAction<{
      priceEvents: Array<{ rule_id: string; rule_revision: number; session_date: string; version_no: number; strategy_snapshot: string }>;
      notificationCount: number;
      inboxCount: number;
      deliveries: Array<{ state: string; attempt_count: number; next_attempt_at: number | null }>;
      priceRules: Array<{ id: string; state: string; revision: number }>;
    }>(legacy.stub, '__test/inspect');
    const events = final.body.priceEvents.filter((event) => event.rule_id === legacy.ruleId);
    expect(events).toEqual([expect.objectContaining({
      rule_revision: legacy.revision, session_date: '2026-10-01', version_no: 2,
      strategy_snapshot: 'The original V2 AAPL strategy for the legacy recovery regression.',
    })]);
    expect(final.body.notificationCount).toBe(1);
    expect(final.body.inboxCount).toBe(1);
    expect(final.body.deliveries).toEqual([{ state: 'pending', attempt_count: 0, next_attempt_at: retryAt }]);
    expect(final.body.priceRules.find((rule) => rule.id === legacy.ruleId)).toMatchObject({ state: 'triggered', revision: legacy.revision });
  });

  it('blocks a repeated provider rejection after the one acknowledged retry without creating an event or loop', async () => {
    const legacy = await createLegacyBlockedAlphaRule();
    expect((await dispatcherAction(legacy.stub, '__test/configure-alpha-vantage', {
      ownerId: legacy.userId, fixture: 'entitlement',
    })).status).toBe(200);
    const recovered = await directPriceRequest<{ recovered: boolean }>(
      'POST', `/price-rules/${legacy.ruleId}/recover`, cookie, legacy.priceEnv,
      { revision: legacy.revision, acknowledgeUnknownReadiness: true },
      { 'Idempotency-Key': 'f007-legacy-rejection-retry-0001' },
    );
    expect(recovered.status).toBe(200);

    const failedAt = Math.max(legacy.notBefore + 10_000, Date.now() + 70_000);
    await dispatcherAction(legacy.stub, '__test/run-price-work', { listingKey: legacy.listingKey, now: failedAt });
    const afterRejection = await dispatcherAction<{
      priceEvents: unknown[];
      notificationCount: number;
      inboxCount: number;
      deliveries: unknown[];
      priceRules: Array<{ id: string; state: string; blocked_reason: string | null }>;
      priceWork: Array<{ listing_key: string; status: string; next_check_at: number | null; error_code: string; error_summary: string }>;
    }>(legacy.stub, '__test/inspect');
    expect(afterRejection.body.priceEvents).toHaveLength(0);
    expect(afterRejection.body.notificationCount).toBe(0);
    expect(afterRejection.body.inboxCount).toBe(0);
    expect(afterRejection.body.deliveries).toHaveLength(0);
    expect(afterRejection.body.priceRules[0]).toMatchObject({ id: legacy.ruleId, state: 'blocked', blocked_reason: LEGACY_ALPHA_BLOCK });
    expect(afterRejection.body.priceWork[0]).toMatchObject({
      listing_key: legacy.listingKey, status: 'blocked', next_check_at: null, error_code: 'provider_endpoint_entitlement',
      error_summary: 'Daily price source failure: provider=alpha-vantage; category=provider_endpoint_entitlement; function=SPLITS; http_status=403.',
    });

    // A rejected acknowledged retry is terminal for this saved work row: the
    // structured diagnostic remains internal and there is no automatic loop.
    expect(afterRejection.body.priceWork[0]!.next_check_at).toBeNull();
  });

  it('supports MIC-only legacy rows, preserves canonical venue through create/edit/rearm, and does not backfill D1', async () => {
    const { item, instrumentId } = await createAaplThroughSearchAndSave();
    const storedVenue = await env.DB.prepare(
      'select i.exchange as item_exchange, n.exchange as instrument_exchange, n.mic from investment_items i join instruments n on n.id = i.instrument_id where i.id = ?',
    ).bind(item.id).first<{ item_exchange: string | null; instrument_exchange: string | null; mic: string }>();
    expect(storedVenue).toEqual({ item_exchange: 'NASDAQ', instrument_exchange: 'NASDAQ', mic: 'XNAS' });

    await env.DB.prepare('update investment_items set exchange = ? where id = ?').bind(' nasdaq ', item.id).run();
    await env.DB.prepare('update instruments set exchange = ? where id = ?').bind('Nasdaq', instrumentId).run();
    const normalized = await directPriceRequest<{ supported: boolean; listing: { exchange: string | null } }>(
      'GET', `/investment-items/${item.id}/price-rules`, cookie, alphaEnv(await ownerId()),
    );
    expect(normalized.body).toMatchObject({ supported: true, listing: { exchange: 'NASDAQ' } });

    // Model the legacy production shape after save. The fixture intentionally
    // clears both named-exchange fields so eligibility must use the MIC.
    await env.DB.prepare('update investment_items set exchange = null where id = ?').bind(item.id).run();
    await env.DB.prepare('update instruments set exchange = null where id = ?').bind(instrumentId).run();

    const priceEnv = alphaEnv(await ownerId());
    const listingPath = `/investment-items/${item.id}/price-rules`;
    const listed = await directPriceRequest<{
      supported: boolean;
      listing: { symbol: string; exchange: string | null; mic: string | null };
      rules: unknown[];
    }>('GET', listingPath, cookie, priceEnv);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      supported: true,
      listing: { symbol: 'AAPL', exchange: 'NASDAQ', mic: 'XNAS' },
      rules: [],
    });

    const stillLegacy = await env.DB.prepare(
      'select i.exchange as item_exchange, n.exchange as instrument_exchange from investment_items i join instruments n on n.id = i.instrument_id where i.id = ?',
    ).bind(item.id).first<{ item_exchange: string | null; instrument_exchange: string | null }>();
    expect(stillLegacy).toEqual({ item_exchange: null, instrument_exchange: null });

    const input = {
      direction: 'upper',
      threshold: '100',
      currency: 'USD',
      versionId: item.thesis.currentVersionId,
      channels: ['in_app'],
    };
    const created = await directPriceRequest<{ id: string; exchange: string; mic: string; revision: number }>(
      'POST', listingPath, cookie, priceEnv, input, { 'Idempotency-Key': 'mic-only-create-price-rule-0001' },
    );
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ exchange: 'NASDAQ', mic: 'XNAS', revision: 1 });

    const updated = await directPriceRequest<{ exchange: string; mic: string; revision: number }>(
      'PATCH', `/price-rules/${created.body.id}`, cookie, priceEnv, { ...input, threshold: '105', revision: 1 },
    );
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ exchange: 'NASDAQ', mic: 'XNAS', revision: 2 });

    const disabled = await directPriceRequest<{ disabled: boolean; revision: number }>(
      'POST', `/price-rules/${created.body.id}/disable`, cookie, priceEnv, { revision: 2 },
    );
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({ disabled: true, revision: 3 });

    const rearmed = await directPriceRequest<{ exchange: string; mic: string; revision: number }>(
      'POST', `/price-rules/${created.body.id}/rearm`, cookie, priceEnv, { ...input, threshold: '110', revision: 3 },
    );
    expect(rearmed.status).toBe(200);
    expect(rearmed.body).toMatchObject({ exchange: 'NASDAQ', mic: 'XNAS', revision: 4 });
  });

  it('rejects contradictory exchange fields, unsupported/missing MIC, mismatched symbol/currency, and missing Alpha identity', async () => {
    const { item, instrumentId } = await createAaplThroughSearchAndSave();
    const priceEnv = alphaEnv(await ownerId());

    const resetMetadata = async () => {
      await env.DB.prepare('update investment_items set symbol = ?, exchange = null, currency = ? where id = ?')
        .bind('AAPL', 'USD', item.id).run();
      await env.DB.prepare('update instruments set symbol = ?, exchange = null, mic = ?, currency = ?, isin = null, figi = ?, display_name = ? where id = ?')
        .bind('AAPL', 'XNAS', 'USD', 'BBG000B9XRY4', 'Apple Inc', instrumentId).run();
    };
    const listingPath = `/investment-items/${item.id}/price-rules`;
    const cases: Array<{ name: string; mutate: () => Promise<void>; reason: string }> = [
      {
        name: 'item exchange contradiction',
        mutate: async () => { await env.DB.prepare('update investment_items set exchange = ? where id = ?').bind('NYSE', item.id).run(); },
        reason: 'Saved exchange metadata must match the listing MIC.',
      },
      {
        name: 'instrument exchange contradiction',
        mutate: async () => { await env.DB.prepare('update instruments set exchange = ? where id = ?').bind('NYSE', instrumentId).run(); },
        reason: 'Saved exchange metadata must match the listing MIC.',
      },
      {
        name: 'unsupported MIC',
        mutate: async () => { await env.DB.prepare('update instruments set mic = ? where id = ?').bind('XLON', instrumentId).run(); },
        reason: 'supported XNAS/NASDAQ or XNYS/NYSE listing MIC',
      },
      {
        name: 'missing MIC',
        mutate: async () => { await env.DB.prepare('update instruments set mic = null where id = ?').bind(instrumentId).run(); },
        reason: 'supported XNAS/NASDAQ or XNYS/NYSE listing MIC',
      },
      {
        name: 'symbol mismatch',
        mutate: async () => { await env.DB.prepare('update instruments set symbol = ? where id = ?').bind('OTHER', instrumentId).run(); },
        reason: 'saved item symbol must match',
      },
      {
        name: 'item currency mismatch',
        mutate: async () => { await env.DB.prepare('update investment_items set currency = ? where id = ?').bind('EUR', item.id).run(); },
        reason: 'matching USD item and instrument currencies',
      },
      {
        name: 'instrument currency mismatch',
        mutate: async () => { await env.DB.prepare('update instruments set currency = ? where id = ?').bind('EUR', instrumentId).run(); },
        reason: 'matching USD item and instrument currencies',
      },
      {
        name: 'missing Alpha identity',
        mutate: async () => { await env.DB.prepare('update instruments set figi = null, isin = null where id = ?').bind(instrumentId).run(); },
        reason: 'Alpha Vantage live monitoring currently supports only saved common stocks',
      },
    ];

    for (const testCase of cases) {
      await resetMetadata();
      await testCase.mutate();
      const result = await directPriceRequest<{ supported: boolean; unsupportedReason: string | null }>(
        'GET', listingPath, cookie, priceEnv,
      );
      expect(result.status, testCase.name).toBe(200);
      expect(result.body.supported, testCase.name).toBe(false);
      expect(result.body.unsupportedReason, testCase.name).toContain(testCase.reason);
    }
  });

  it('exposes the fallback wait and actual Alpaca event provenance through the owner route', async () => {
    const { item } = await createAaplThroughSearchAndSave();
    const userId = await ownerId();
    const priceEnv = alphaAlpacaEnv(userId);
    const stub = dispatcherStub();
    expect((await dispatcherAction(stub, '__test/configure-alpha-alpaca-fallback', {
      ownerId: userId, alphaFixture: 'quota', alpacaFixture: 'transport',
    })).status).toBe(200);

    const strategy = await directPriceRequest<{ versionId: string; versionNo: number }>(
      'PUT', `/investment-items/${item.id}/thesis`, cookie, priceEnv,
      { body: 'Original AAPL V2 strategy for fallback provenance acceptance.' },
    );
    expect(strategy.status).toBe(201);
    expect(strategy.body.versionNo).toBe(2);
    const listingPath = `/investment-items/${item.id}/price-rules`;
    const created = await directPriceRequest<{ id: string; revision: number }>(
      'POST', listingPath, cookie, priceEnv,
      { direction: 'upper', threshold: '1', currency: 'USD', versionId: strategy.body.versionId, channels: ['in_app', 'email'] },
      { 'Idempotency-Key': `f008-route-${crypto.randomUUID()}` },
    );
    expect(created.status).toBe(201);

    const listingKey = JSON.stringify(['alpha-vantage', 'XNAS', 'USD', 'AAPL']);
    const activatedAt = Date.parse('2026-10-01T13:00:00.000Z');
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = (state.storage as DurableObjectStorage & { sql: SqlStorage }).sql;
      sql.exec("UPDATE price_rules SET activated_at = ?, first_session_date = '2026-10-01' WHERE id = ?", activatedAt, created.body.id);
      sql.exec("UPDATE price_rule_revisions SET first_session_date = '2026-10-01' WHERE rule_id = ? AND revision = ?", created.body.id, created.body.revision);
      sql.exec('UPDATE price_listing_work SET next_check_at = ? WHERE listing_key = ?', Date.parse('2026-10-06T14:59:00.000Z'), listingKey);
    });

    const firstAttemptAt = Date.parse('2026-10-06T15:00:00.000Z');
    expect((await dispatcherAction(stub, '__test/run-price-work', { listingKey, now: firstAttemptAt })).status).toBe(200);
    const waiting = await directPriceRequest<{
      provider: string; fallbackProvider: string | null; fallbackBlockedReason: string | null;
      rules: Array<{
        provider: string; activeProvider: string | null; providerWorkStatus: string | null;
        providerNextCheckAt: number | null; providerErrorCode: string | null; providerErrorSummary: string | null;
      }>;
    }>('GET', listingPath, cookie, priceEnv);
    expect(waiting.status).toBe(200);
    expect(waiting.body).toMatchObject({ provider: 'alpha-vantage', fallbackProvider: 'alpaca', fallbackBlockedReason: null });
    expect(waiting.body.rules[0]).toMatchObject({
      provider: 'alpha-vantage', activeProvider: 'alpha-vantage', providerWorkStatus: 'active',
      providerErrorCode: 'provider_transport_failure',
      providerErrorSummary: expect.stringContaining('provider=alpaca'),
    });
    expect(waiting.body.rules[0]!.providerNextCheckAt).toBeGreaterThan(firstAttemptAt);

    expect((await dispatcherAction(stub, '__test/configure-alpha-alpaca-fallback', {
      ownerId: userId, alphaFixture: 'quota', alpacaFixture: 'hit',
    })).status).toBe(200);
    expect((await dispatcherAction(stub, '__test/run-price-work', {
      listingKey, now: waiting.body.rules[0]!.providerNextCheckAt! + 1_000,
    })).status).toBe(200);
    const recovered = await directPriceRequest<{
      events: Array<{
        provider: string; providerFeed: string; priceBasis: string; providerIdentityScheme: string;
        providerIdentityValue: string; sessionDate: string; versionNo: number; strategySnapshot: string;
      }>;
    }>('GET', listingPath, cookie, priceEnv);
    expect(recovered.body.events).toEqual([expect.objectContaining({
      provider: 'alpaca', providerFeed: 'sip', priceBasis: 'raw',
      providerIdentityScheme: 'ALPACA_ASSET_ID', providerIdentityValue: '00000000-0000-4000-8000-000000000001',
      sessionDate: '2026-10-01', versionNo: 2,
      strategySnapshot: 'Original AAPL V2 strategy for fallback provenance acceptance.',
    })]);
  });
});
