#!/usr/bin/env node
/**
 * Generates a development wrangler config from the real one, with `routes`
 * removed.
 *
 * Why this exists: `wrangler dev` simulates the custom domain declared in
 * `routes`, so the Worker sees `Host`/`Origin: stockalarm.torproduction.com`
 * even while you are browsing 127.0.0.1. That single fact has now caused two
 * bugs that were invisible to curl and only appeared in a browser:
 *
 *   - session cookies issued `Secure` over http, which browsers drop
 *     silently, so sign-in appeared to succeed and left no session;
 *   - Better Auth's CSRF check rejecting every sign-in with 403, so the login
 *     form showed FORBIDDEN.
 *
 * Both were worked around before. This removes the cause instead.
 *
 * The config is DERIVED rather than hand-maintained: a second checked-in
 * wrangler file would drift from the first the moment a binding is added, and
 * the drift would show up as a confusing runtime failure rather than an error.
 */
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(root, 'wrangler.jsonc');
const runId = /^[a-z0-9-]{3,40}$/.test(process.env.STOCKALARM_LOCAL_ENV ?? '')
  ? process.env.STOCKALARM_LOCAL_ENV
  : `local-${randomBytes(6).toString('hex')}`;
const outputName = `.wrangler.dev-${runId}.json`;
const OUTPUT = join(root, outputName);
const devVarsName = `.dev.vars.${runId}`;
const devVarsPath = join(root, devVarsName);

/**
 * Strips comments from JSONC.
 *
 * String-aware on purpose: a naive `//` strip mangles any value containing a
 * URL, and this file is full of them.
 */
export function stripJsonComments(input) {
  let out = '';
  let inString = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      continue;
    }

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 1;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  // Trailing commas are legal in JSONC and not in JSON.
  return out.replace(/,(\s*[}\]])/g, '$1');
}

const config = JSON.parse(stripJsonComments(readFileSync(SOURCE, 'utf8')));

delete config.routes;

// The scoped file is exclusive so a local run never reads or overwrites the
// developer's base .dev.vars. Wrangler selects this file for the environment
// and does not load .dev.vars at the same time.
const localVars = [
  `BETTER_AUTH_SECRET=${randomBytes(36).toString('base64url')}`,
  '',
].join('\n');
writeFileSync(devVarsPath, localVars, { flag: 'wx' });

const envName = runId;
const safeVars = {
  APP_BASE_URL: 'http://localhost:4321',
  MARKET_DATA_PROVIDER: 'fake',
  DAILY_PRICE_DATA_PROVIDER: 'fake',
  PRICE_EVENTS_LIVE_ENABLED: 'false',
  PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'false',
  PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'false',
  EMAIL_TRANSPORT: 'fake',
  ADMIN_TOKEN: 'local-dev-admin-token',
  DISPATCHER_TEST_MODE: 'true',
};
config.env = {
  [envName]: {
    name: `${config.name}-${envName}`,
    assets: config.assets,
    d1_databases: config.d1_databases,
    kv_namespaces: config.kv_namespaces,
    durable_objects: config.durable_objects,
    queues: config.queues,
    vars: safeVars,
  },
};

// The named local environment gives Wrangler a scoped dev-vars file and keeps
// its resources bound to this run's --persist-to directory.

try {
writeFileSync(
    OUTPUT,
    `${JSON.stringify(config, null, 2)}\n`,
  { flag: 'wx' },
);
} catch (error) {
  unlinkSync(devVarsPath);
  throw error;
}

console.log(JSON.stringify({ config: outputName, env: envName, devVars: devVarsName }));
