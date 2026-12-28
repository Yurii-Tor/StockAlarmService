#!/usr/bin/env node
import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { join, resolve } from 'node:path';
import { URL } from 'node:url';
import { existsSync } from 'node:fs';
import { Miniflare, NoOpLog, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions } from 'wrangler';
import {
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_CLIENT_SECRET,
} from '../tests/fake-google-fixtures.ts';
import { fakeGoogleOutboundService } from '../tests/fake-google-outbound.ts';

const [configPathArg, envName, persistArg, workerBundleArg] = process.argv.slice(2);
const configPath = resolve(configPathArg ?? '');
const persistPath = resolve(persistArg ?? '');
const workerBundlePath = resolve(workerBundleArg ?? '');
const workerEntryPath = join(workerBundlePath, 'index.js');
const controlToken = process.env.STOCKALARM_E2E_CONTROL_TOKEN;
const baseURL = 'http://localhost:4321';
const updateWorkerScripts = new Map([
  ['/__e2e__/t005-update-v1.js', `self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));`],
  ['/__e2e__/t005-update-v2.js', `self.addEventListener('message', event => {
  if (event.data === 'STOCKALARM_SKIP_WAITING') event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));`],
]);

if (!envName || !/^[a-z0-9-]{3,40}$/.test(envName) || !controlToken || !process.env.STOCKALARM_E2E_FAKE_GOOGLE || !existsSync(workerEntryPath)) {
  throw new Error('The isolated E2E environment is incomplete.');
}

const rootOptions = unstable_getMiniflareWorkerOptions(configPath, envName);
const workerOptions = Object.fromEntries(
  Object.entries(rootOptions.workerOptions).filter(([, value]) => value !== undefined),
);
// Wrangler's converted rules contain Miniflare v4-only forms. Miniflare v5
// applies its default module rules when this optional field is omitted.
delete workerOptions.modulesRules;
const miniflareOptions = convertV4MiniflareOptions({
  ...workerOptions,
  scriptPath: workerEntryPath,
  modules: true,
  modulesRoot: workerBundlePath,
  bindings: {
    ...workerOptions.bindings,
    GOOGLE_CLIENT_ID: FAKE_GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: FAKE_GOOGLE_CLIENT_SECRET,
    // Test-only provider configuration; DISPATCHER_TEST_MODE captures delivery
    // locally and prevents the OneSignal adapter from making an HTTP request.
    ONESIGNAL_APP_ID: 'test-only-onesignal-app',
    ONESIGNAL_REST_API_KEY: 'test-only-never-sent-key',
  },
  outboundService: fakeGoogleOutboundService,
  // Wrangler's legacy local store lives under <persist>/v3; share that exact
  // root so its already-applied migrations are visible to the test Worker.
  resourcePersistencePath: join(persistPath, 'v3'),
});
const mf = new Miniflare({
  ...miniflareOptions,
  // Workerd errors can include SQL parameters containing OAuth state. The
  // browser assertions and sanitized runner errors provide failure evidence.
  log: new NoOpLog(),
});

async function readRequestBody(request, limit = 16_384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.from(chunk);
    size += value.length;
    if (size > limit) throw new Error('request-too-large');
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function sendJson(response, status, body) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(JSON.stringify(body));
}

async function handleControl(request, response) {
  if (request.headers['x-stockalarm-e2e-control'] !== controlToken) {
    response.statusCode = 404;
    response.end();
    return true;
  }

  let body;
  try {
    body = JSON.parse((await readRequestBody(request)).toString('utf8'));
  } catch {
    sendJson(response, 400, { error: 'invalid_control_request' });
    return true;
  }

  const state = body && typeof body.state === 'string' ? body.state : '';
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(state)) {
    sendJson(response, 422, { error: 'invalid_test_state' });
    return true;
  }

  try {
    const db = await mf.getD1Database('DB');
    const result = await db.prepare(
      "update verifications set value = json_set(value, '$.expiresAt', ?) where identifier = ? returning identifier",
    ).bind(0, state).first();
    if (!result) {
      response.statusCode = 404;
      response.end();
      return true;
    }
    response.statusCode = 204;
    response.end();
  } catch {
    sendJson(response, 500, { error: 'test_state_update_failed' });
  }
  return true;
}

const excludedRequestHeaders = new Set([
  'connection', 'content-length', 'host', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade',
]);
const excludedResponseHeaders = new Set(['connection', 'content-length', 'transfer-encoding']);

const server = createServer(async (incoming, outgoing) => {
  const path = incoming.url ?? '/';
  const updateWorker = updateWorkerScripts.get(path);
  if (incoming.method === 'GET' && updateWorker) {
    outgoing.statusCode = 200;
    outgoing.setHeader('content-type', 'application/javascript; charset=utf-8');
    outgoing.setHeader('cache-control', 'no-cache');
    outgoing.setHeader('service-worker-allowed', '/');
    outgoing.end(updateWorker);
    return;
  }

  if (path === '/__e2e__/oauth-state/expire' && incoming.method === 'POST') {
    await handleControl(incoming, outgoing);
    return;
  }

  try {
    const headers = new globalThis.Headers();
    for (const [name, rawValue] of Object.entries(incoming.headers)) {
      if (excludedRequestHeaders.has(name.toLowerCase()) || rawValue === undefined) continue;
      headers.set(name, Array.isArray(rawValue) ? rawValue.join(', ') : rawValue);
    }

    const method = incoming.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readRequestBody(incoming);
    const requestURL = new URL(`${baseURL}${path.startsWith('/') ? path : `/${path}`}`);
    const result = await mf.dispatchFetch(requestURL.toString(), {
      method,
      headers,
      redirect: 'manual',
      ...(body?.length ? { body } : {}),
    });
    outgoing.statusCode = result.status;
    for (const [name, value] of result.headers) {
      if (name.toLowerCase() === 'set-cookie' || excludedResponseHeaders.has(name.toLowerCase())) continue;
      outgoing.setHeader(name, value);
    }
    const cookies = result.headers.getSetCookie();
    if (cookies.length) outgoing.setHeader('set-cookie', cookies);
    if (method === 'HEAD' || result.status === 204 || result.status === 304) {
      outgoing.end();
      return;
    }
    outgoing.end(Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    // Do not print request URLs or provider payloads; OAuth callbacks contain
    // short-lived state and authorization codes in their query strings.
    const detail = error instanceof Error
      ? error.message
        .replace(/([?&](?:code|state|error_description|id_token|access_token)=)[^&#\s]*/gi, '$1[redacted]')
        .replace(/\b(state|oauthState|codeVerifier|access_token|id_token)(\s*[:=]\s*)[^,}\s]+/gi, '$1$2[redacted]')
      : 'unknown';
    console.error('The isolated E2E Worker request failed:', error instanceof Error ? error.name : 'UnknownError', detail);
    sendJson(outgoing, 502, { error: 'local_worker_request_failed' });
  }
});

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await new Promise((resolveClose) => server.close(() => resolveClose()));
  await mf.dispose();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { void close().finally(() => process.exit(0)); });
}

server.listen(4321, '127.0.0.1', () => {
  console.log('Isolated fake-provider E2E Worker ready on 127.0.0.1:4321.');
});
