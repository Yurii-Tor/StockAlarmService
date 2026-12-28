import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const accountId = 'e693626956842865123018153a6dbc31';
export const workerName = 'stockalarm';
const databaseId = '54c947ff-3c1f-405d-bb81-dd8ecb6c261d';
const kvId = 'f2334d5b42a34c2faeb1887e085448f6';
const dispatcherId = 'f4c137bf901648189945bff833e37112';
const queueName = 'stockalarm-delivery';
const ownerFingerprint = '71a3d6da4a191d5b8784cbd102a0630a5684f20a64578f79e3bc121a2c3521e7';
const ownerBinding = 'PRICE_EVENTS_OWNER_USER_ID';
export const publicVars = {
  APP_BASE_URL: 'https://stockalarm.torproduction.com',
  MARKET_DATA_PROVIDER: 'auto',
  DAILY_PRICE_DATA_PROVIDER: 'alpha-vantage',
  PRICE_EVENTS_LIVE_ENABLED: 'true',
  PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'true',
  PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'true',
  ALPACA_TRADING_ENV: 'paper',
  PRICE_EVENTS_ALPACA_FALLBACK_ENABLED: 'true',
  PRICE_EVENTS_ALPACA_SPLIT_COVERAGE_VERIFIED: 'true',
  PRICE_EVENTS_ALPACA_DISPLAY_RIGHTS_VERIFIED: 'true',
  PRICE_EVENTS_TWELVE_DATA_FALLBACK_ENABLED: 'false',
  PRICE_EVENTS_TWELVE_DATA_SPLIT_COVERAGE_VERIFIED: 'false',
  PRICE_EVENTS_TWELVE_DATA_DISPLAY_RIGHTS_VERIFIED: 'false',
  PRICE_EVENTS_TWELVE_DATA_CREDIT_BUDGET_VERIFIED: 'false',
  PRICE_EVENTS_FINNHUB_FALLBACK_ENABLED: 'false',
  PRICE_EVENTS_FINNHUB_RAW_DAILY_VERIFIED: 'false',
  PRICE_EVENTS_FINNHUB_SPLIT_COVERAGE_VERIFIED: 'false',
  ONESIGNAL_APP_ID: '80b5e015-ca25-4b9a-948e-83426bc79735',
};
export const requiredSecrets = [
  'ADMIN_TOKEN', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'ALPHA_VANTAGE_API_KEY',
  'BETTER_AUTH_SECRET', 'FINNHUB_API_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'ONESIGNAL_REST_API_KEY', 'RESEND_API_KEY',
];
const resources = {
  ASSETS: { type: 'assets' },
  CACHE: { type: 'kv_namespace', namespace_id: kvId },
  DB: { type: 'd1', database_id: databaseId, id: databaseId },
  DELIVERY_QUEUE: { type: 'queue', queue_name: queueName },
  DISPATCHER: { type: 'durable_object_namespace', namespace_id: dispatcherId, class_name: 'DispatcherDO' },
};
const compatibilityDate = '2026-08-22';
const compatibilityFlags = ['nodejs_compat'];
const apiFirst = ['/api/*'];
const assetFallback = 'single-page-application';

export function productionConfig(main, directory) {
  return {
    account_id: accountId, name: workerName, main,
    compatibility_date: compatibilityDate, compatibility_flags: compatibilityFlags,
    assets: { directory, binding: 'ASSETS', not_found_handling: assetFallback, run_worker_first: apiFirst },
    d1_databases: [{ binding: 'DB', database_name: workerName, database_id: databaseId }],
    kv_namespaces: [{ binding: 'CACHE', id: kvId }],
    durable_objects: { bindings: [{ name: 'DISPATCHER', class_name: 'DispatcherDO' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['DispatcherDO'] }],
    queues: { producers: [{ binding: 'DELIVERY_QUEUE', queue: queueName }] },
    // Versions upload/deploy preserves the existing domain, queue consumer and cron configuration.
    triggers: { crons: [] },
    observability: { enabled: true },
    // Wrangler inherits the owner's existing binding and encrypted secrets server-side.
    keep_vars: true, vars: publicVars,
  };
}

export function validateBindings(bindings, expectedOwnerFingerprint = ownerFingerprint) {
  const expectedNames = [...Object.keys(resources), ...Object.keys(publicVars), ownerBinding, ...requiredSecrets].sort();
  if (!isDeepStrictEqual(bindings.map(b => b.name).sort(), expectedNames)) {
    throw new Error('Production binding names differ from the reviewed set.');
  }
  for (const { name, type, ...details } of bindings) {
    let valid;
    if (name === ownerBinding) {
      valid = type === 'plain_text' && typeof details.text === 'string'
        && createHash('sha256').update(details.text).digest('hex') === expectedOwnerFingerprint;
    } else if (Object.hasOwn(publicVars, name)) {
      valid = type === 'plain_text' && details.text === publicVars[name];
    } else if (requiredSecrets.includes(name)) {
      valid = type === 'secret_text';
    } else {
      valid = isDeepStrictEqual({ type, ...details }, resources[name]);
    }
    if (!valid) throw new Error('Unexpected production binding configuration for ' + name);
  }
}

export function validateVersion(version) {
  validateBindings(version.resources.bindings);
  const runtime = version.resources.script_runtime;
  if (runtime.compatibility_date !== compatibilityDate || !isDeepStrictEqual(runtime.compatibility_flags, compatibilityFlags)
    || runtime.migration_tag !== 'v1' || runtime.assets?.not_found_handling !== assetFallback
    || !isDeepStrictEqual(runtime.assets.raw_run_worker_first, apiFirst)) {
    throw new Error('Production runtime, migration or asset routing differs from the reviewed configuration.');
  }
}

export function deploymentState(deployments, versions) {
  const active = [...deployments].sort((a, b) => b.created_on.localeCompare(a.created_on))[0];
  const latest = [...versions].sort((a, b) => b.number - a.number)[0];
  if (active?.versions?.length !== 1 || active.versions[0].percentage !== 100 || !latest?.id || !active.id) {
    throw new Error('A single 100% active deployment and a latest uploaded version are required.');
  }
  return { deployment: active.id, active: active.versions[0].version_id, latest: latest.id };
}
