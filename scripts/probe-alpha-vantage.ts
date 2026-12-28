import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlphaVantageSmokeInputError, parseAlphaVantageSmokeArgs, runAlphaVantageSmoke } from '../worker/src/adapters/marketdata/alpha-vantage-smoke';
import { DailyMarketDataUnavailable } from '../worker/src/app/ports/daily-market-data';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function loadApiKey(): Promise<string> {
  if (process.env.ALPHA_VANTAGE_API_KEY?.trim()) return process.env.ALPHA_VANTAGE_API_KEY.trim();
  const secretsPath = resolve(root, '.wrangler', 'secrets');
  let secrets: string;
  try {
    secrets = await readFile(secretsPath, 'utf8');
  } catch {
    throw new Error('Set ALPHA_VANTAGE_API_KEY or provide the ignored .wrangler/secrets file.');
  }
  const line = secrets.split(/\r?\n/).find((entry) => /^\s*ALPHA_VANTAGE_API_KEY\s*=/.test(entry));
  if (!line) throw new Error('Set ALPHA_VANTAGE_API_KEY or provide the ignored .wrangler/secrets file.');
  const raw = line.slice(line.indexOf('=') + 1).trim();
  const key = raw.startsWith('"') && raw.endsWith('"') || raw.startsWith("'") && raw.endsWith("'")
    ? raw.slice(1, -1)
    : raw;
  if (!key) throw new Error('The Alpha Vantage API key is empty.');
  return key;
}

async function main(): Promise<void> {
  const input = parseAlphaVantageSmokeArgs(process.argv.slice(2));
  const result = await runAlphaVantageSmoke(input, await loadApiKey());
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function errorMessage(error: unknown): string {
  if (error instanceof AlphaVantageSmokeInputError || error instanceof DailyMarketDataUnavailable) return error.message;
  if (error instanceof Error && (error.message === 'The Alpha Vantage API key is empty.' ||
      error.message === 'No supported completed session is eligible for a provider check.')) return error.message;
  return 'The Alpha Vantage adapter smoke check failed; inspect configuration without printing secrets.';
}

const invokedPath = process.argv[1];
if (invokedPath && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
