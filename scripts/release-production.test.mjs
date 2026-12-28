import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { deploymentState, productionConfig, publicVars, requiredSecrets, validateBindings } from './release-production.mjs';

const owner = 'synthetic-release-owner';
const ownerHash = createHash('sha256').update(owner).digest('hex');
function fixture() {
  return [
    ...Object.entries(publicVars).map(([name, text]) => ({ name, type: 'plain_text', text })),
    { name: 'PRICE_EVENTS_OWNER_USER_ID', type: 'plain_text', text: owner },
    ...requiredSecrets.map(name => ({ name, type: 'secret_text' })),
    { name: 'ASSETS', type: 'assets' },
    { name: 'DB', type: 'd1', database_id: '54c947ff-3c1f-405d-bb81-dd8ecb6c261d', id: '54c947ff-3c1f-405d-bb81-dd8ecb6c261d' },
    { name: 'CACHE', type: 'kv_namespace', namespace_id: 'f2334d5b42a34c2faeb1887e085448f6' },
    { name: 'DISPATCHER', type: 'durable_object_namespace', class_name: 'DispatcherDO', namespace_id: 'f4c137bf901648189945bff833e37112' },
    { name: 'DELIVERY_QUEUE', type: 'queue', queue_name: 'stockalarm-delivery' },
  ];
}

test('production config preserves the public IDs, price gates and inherited private values', () => {
  const config = productionConfig('worker.js', 'assets');
  assert.equal(config.keep_vars, true);
  assert.equal(config.vars.ONESIGNAL_APP_ID, '80b5e015-ca25-4b9a-948e-83426bc79735');
  assert.equal(config.vars.PRICE_EVENTS_LIVE_ENABLED, 'true');
  assert.equal(config.vars.PRICE_EVENTS_ALPACA_FALLBACK_ENABLED, 'true');
  assert.equal(config.vars.PRICE_EVENTS_OWNER_USER_ID, undefined);
  assert.ok(requiredSecrets.every(name => !Object.hasOwn(config.vars, name)));
  assert.deepEqual(config.triggers.crons, []);
});

test('accepts matching binding metadata without any secret values', () => {
  assert.doesNotThrow(() => validateBindings(fixture(), ownerHash));
});

for (const [name, field, value] of [
  ['PRICE_EVENTS_OWNER_USER_ID', 'text', 'someone-else'],
  ['PRICE_EVENTS_LIVE_ENABLED', 'text', 'false'],
  ['PRICE_EVENTS_ALPACA_FALLBACK_ENABLED', 'text', 'false'],
  ['ONESIGNAL_APP_ID', 'text', 'another-app'],
  ['ONESIGNAL_REST_API_KEY', 'type', 'plain_text'],
  ['DB', 'database_id', 'another-db'],
  ['CACHE', 'namespace_id', 'another-namespace'],
  ['DISPATCHER', 'namespace_id', 'another-namespace'],
  ['DELIVERY_QUEUE', 'queue_name', 'another-queue'],
]) {
  test('rejects binding drift in ' + name, () => {
    const bindings = fixture();
    bindings.find(b => b.name === name)[field] = value;
    assert.throws(() => validateBindings(bindings, ownerHash), /Unexpected production binding/);
  });
}

test('rejects extra test variables and missing secrets', () => {
  assert.throws(() => validateBindings([...fixture(), { name: 'DISPATCHER_TEST_MODE', type: 'plain_text', text: 'true' }], ownerHash));
  assert.throws(() => validateBindings(fixture().filter(x => x.name !== 'RESEND_API_KEY'), ownerHash));
});

test('identifies the current deployment independently of upload order', () => {
  const deployments = [{ id: 'live', created_on: '2026-12-03', versions: [{ version_id: 'v42', percentage: 100 }] }];
  const versions = [{ id: 'v42', number: 42 }, { id: 'v43', number: 43 }];
  assert.deepEqual(deploymentState(deployments, versions), { deployment: 'live', active: 'v42', latest: 'v43' });
  deployments[0].versions.push({ version_id: 'v43', percentage: 5 });
  assert.throws(() => deploymentState(deployments, versions), /single 100%/);
});
