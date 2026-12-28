#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = resolve(tmpdir());
const persist = mkdtempSync(join(tempRoot, 'stockalarm-e2e-persist-'));
const runId = `e2e-${randomBytes(8).toString('hex')}`;
const controlToken = randomBytes(32).toString('base64url');
const generatedConfig = join(root, `.wrangler.dev-${runId}.json`);
const generatedDevVars = join(root, `.dev.vars.${runId}`);
const xdg = join(persist, 'xdg-config');
mkdirSync(xdg, { recursive: true });
const env = {
  ...process.env,
  STOCKALARM_LOCAL_ENV: runId,
  STOCKALARM_PERSIST_DIR: persist,
  STOCKALARM_E2E_FAKE_GOOGLE: 'true',
  STOCKALARM_E2E_CONTROL_TOKEN: controlToken,
  PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(root, '.wrangler', 'playwright-browsers'),
  XDG_CONFIG_HOME: xdg,
};
const cli = join(root, 'node_modules', '@playwright', 'test', 'cli.js');

function cleanup() {
  const rootWithSeparator = tempRoot.endsWith(sep) ? tempRoot : tempRoot + sep;
  const resolved = resolve(persist);
  if (resolved.startsWith(rootWithSeparator) && basename(resolved).startsWith('stockalarm-e2e-persist-')) {
    rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
  for (const generatedPath of [generatedConfig, generatedDevVars]) {
    const resolvedGenerated = resolve(generatedPath);
    if (dirname(resolvedGenerated) === root) rmSync(resolvedGenerated, { force: true });
  }
}

const child = spawn(process.execPath, [cli, 'test', ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdio: 'inherit',
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));

child.on('error', (error) => {
  console.error(`Could not start Playwright: ${error.message}`);
  cleanup();
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  cleanup();
  process.exitCode = signal ? 1 : (code ?? 1);
});
