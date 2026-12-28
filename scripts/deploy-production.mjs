import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { accountId, deploymentState, productionConfig, validateVersion, workerName } from './release-production.mjs';

const root = resolve(import.meta.dirname, '..');
const web = join(root, 'web');
const requireWeb = createRequire(join(web, 'package.json'));
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const vite = join(dirname(requireWeb.resolve('vite/package.json')), 'bin/vite.js');
const args = process.argv.slice(2);
const apply = args[0] === '--apply' && args.length === 2 && /^[a-f0-9]{64}$/.test(args[1]);
if (!apply && !(args.length === 0 || (args.length === 1 && args[0] === '--dry-run'))) {
  console.error('Usage: npm run deploy -- [--dry-run | --apply <reviewed SHA-256>]');
  process.exit(2);
}
if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID !== accountId) {
  throw new Error('CLOUDFLARE_ACCOUNT_ID differs from the StockAlarm production account.');
}
const workParent = join(root, '.wrangler', 'production-build');
mkdirSync(workParent, { recursive: true });
const scratch = mkdtempSync(join(workParent, 'candidate-'));
const configPath = join(scratch, 'wrangler.json');
const assetDir = join(scratch, 'assets');
const bundleDir = join(scratch, 'bundle');
const entry = join(bundleDir, 'index.js');
const config = productionConfig(join(root, 'worker/src/index.ts'), assetDir);
const env = {
  ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_LOG_SANITIZE: 'true',
  WRANGLER_LOG_PATH: join(scratch, 'wrangler.log'), WRANGLER_SEND_METRICS: 'false',
  WRANGLER_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
};

function cli(command) {
  const result = spawnSync(process.execPath, [wrangler, ...command, '--config', configPath], {
    cwd: scratch, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    // Binding summaries from Wrangler may include the private owner's identifier.
    const code = /\[code: (\d+)\]/i.exec(String(result.stderr))?.[1];
    throw new Error('Wrangler ' + command.slice(0, 2).join(' ') + ' failed'
      + (code ? ' (Cloudflare error ' + code + ')' : '') + '. Check Wrangler authentication and Worker access.');
  }
  return result.stdout;
}

function state() {
  const deployments = JSON.parse(cli(['deployments', 'list', '--json']));
  const versions = JSON.parse(cli(['versions', 'list', '--json']));
  return deploymentState(deployments, versions);
}

function version(id) {
  const metadata = JSON.parse(cli(['versions', 'view', id, '--json']));
  if (metadata.id !== id) throw new Error('Version metadata ID differs from the requested version.');
  validateVersion(metadata);
  return metadata;
}

function contentHash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function assets(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .flatMap(file => {
      const path = join(dir, file.name);
      if (file.isDirectory()) return assets(path);
      if (!file.isFile()) throw new Error('The asset package contains a non-regular file.');
      return [[relative(assetDir, path).split(sep).join('/'), contentHash(path)]];
    });
}

function release() {
  writeFileSync(configPath, JSON.stringify(config));
  const before = state();
  version(before.active);
  const resuming = before.latest !== before.active;
  const message = 'StockAlarm production SHA-256 ';
  if (resuming && (!apply || version(before.latest).annotations?.['workers/message'] !== message + args[1])) {
    throw new Error('The latest upload differs from the active version. Reconcile the staged release before proceeding.');
  }
  execFileSync(process.execPath, [vite, 'build', '--outDir', assetDir], { cwd: web, stdio: 'inherit' });
  cli(['versions', 'upload', '--dry-run', '--outdir', bundleDir]);
  // The current Worker ships one JS module. A future multi-module build requires an explicit release review.
  if (!readdirSync(bundleDir).every(name => ['index.js', 'index.js.map', 'README.md'].includes(name))) {
    throw new Error('Unexpected files in the Worker bundle.');
  }
  const manifest = {
    baseline: before.active, deployment: before.deployment, config: productionConfig('worker/src/index.ts', 'web/dist'),
    worker: contentHash(entry), assets: assets(assetDir),
  };
  const digest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  console.log('Worker', workerName, 'active version', before.active, 'asset files', manifest.assets.length);
  console.log('Worker bundle SHA-256:', manifest.worker);
  console.log('Web assets manifest SHA-256:', createHash('sha256').update(JSON.stringify(manifest.assets)).digest('hex'));
  console.log('Reviewed release SHA-256:', digest);
  if (!apply) {
    console.log('Dry run complete. To publish these exact inputs, run npm run deploy -- --apply ' + digest);
    return;
  }
  if (digest !== args[1]) throw new Error('The release differs from the reviewed SHA-256. Run a new dry run.');
  const preUpload = state();
  if (preUpload.active !== before.active || preUpload.deployment !== before.deployment || preUpload.latest !== before.latest) {
    throw new Error('The Cloudflare baseline changed during preparation.');
  }
  let stagedId = before.latest;
  if (!resuming) {
    const output = cli(['versions', 'upload', entry, '--no-bundle', '--keep-vars', '--message', message + digest]);
    const match = /Worker Version ID:\s*([0-9a-f-]{36})/i.exec(output);
    if (!match) throw new Error('Could not identify the staged version. Traffic has not been switched.');
    stagedId = match[1];
  }
  if (version(stagedId).annotations?.['workers/message'] !== message + digest) {
    throw new Error('The staged release does not match the reviewed inputs.');
  }
  const preDeploy = state();
  if (preDeploy.active !== before.active || preDeploy.deployment !== before.deployment || preDeploy.latest !== stagedId) {
    throw new Error('Deployment state changed while staging. Check the pending version.');
  }
  cli(['versions', 'deploy', stagedId + '@100%', '--message', message + digest, '--yes']);
  const after = state();
  if (after.active !== stagedId) throw new Error('The post-deployment readback differs from the intended version.');
  console.log('Verified at 100%:', stagedId, 'deployment', after.deployment);
}

try {
  release();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  // scratch is created atomically by this invocation below the repository's ignored build directory.
  if (dirname(scratch) === workParent) rmSync(scratch, { recursive: true, force: true });
}
