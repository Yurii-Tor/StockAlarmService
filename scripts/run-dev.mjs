#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const runId = /^[a-z0-9-]{3,40}$/.test(process.env.STOCKALARM_LOCAL_ENV ?? '')
  ? process.env.STOCKALARM_LOCAL_ENV
  : `local-${randomBytes(6).toString('hex')}`;
const configName = `.wrangler.dev-${runId}.json`;
const devVarsName = `.dev.vars.${runId}`;
const configPath = join(root, configName);
const devVarsPath = join(root, devVarsName);
const persistPath = resolve(process.env.STOCKALARM_PERSIST_DIR ?? join(root, '.wrangler', 'local-dev-persist'));

mkdirSync(persistPath, { recursive: true });
const env = {
  ...process.env,
  STOCKALARM_LOCAL_ENV: runId,
};
const generated = spawnSync(process.execPath, [join(root, 'scripts', 'dev-config.mjs')], {
  cwd: root,
  env,
  stdio: 'inherit',
});
if (generated.status !== 0) process.exit(generated.status ?? 1);

// Wrangler does not apply D1 migrations merely because migrations_dir is
// configured. Apply them against the same isolated local store before the
// Worker starts, never against a remote database.
const migrated = spawnSync(process.execPath, [
  wrangler,
  'd1', 'migrations', 'apply', 'stockalarm',
  '--local',
  '--config', configName,
  '--env', runId,
  '--persist-to', persistPath,
], { cwd: root, env, stdio: 'inherit' });
if (migrated.status !== 0) {
  for (const path of [configPath, devVarsPath]) {
    if (existsSync(path)) rmSync(path, { force: true });
  }
  process.exit(migrated.status ?? 1);
}

const fakeGoogleE2E = process.env.STOCKALARM_E2E_FAKE_GOOGLE === 'true';
const workerBundlePath = join(persistPath, 'worker-bundle');
if (fakeGoogleE2E) {
  mkdirSync(workerBundlePath, { recursive: true });
  const bundled = spawnSync(process.execPath, [
    wrangler,
    'deploy',
    '--dry-run',
    '--outdir', workerBundlePath,
    '--config', configName,
    '--env', runId,
  ], { cwd: root, env, stdio: 'inherit' });
  if (bundled.status !== 0) {
    for (const path of [configPath, devVarsPath]) {
      if (existsSync(path)) rmSync(path, { force: true });
    }
    process.exit(bundled.status ?? 1);
  }
}

const childArgs = fakeGoogleE2E
  ? ['--import', 'tsx', join(root, 'scripts', 'run-e2e-miniflare.mjs'), configPath, runId, persistPath, workerBundlePath]
  : [
      wrangler,
      'dev',
      '--config', configName,
      '--env', runId,
      '--port', '4321',
      '--local',
      '--ip', '127.0.0.1',
      '--persist-to', persistPath,
    ];
const child = spawn(process.execPath, childArgs, { cwd: root, env, stdio: 'inherit' });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}

child.on('error', (error) => {
  console.error(`Could not start Wrangler: ${error.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  for (const path of [configPath, devVarsPath]) {
    if (existsSync(path)) rmSync(path, { force: true });
  }
  process.exitCode = signal ? 1 : (code ?? 1);
});
