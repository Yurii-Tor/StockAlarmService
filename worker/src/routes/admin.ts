import { Hono } from 'hono';
import { refreshInstrumentDirectory } from '../app/instruments/directory-refresh';
import { KvInstrumentDirectory } from '../adapters/cache/kv-instrument-directory';
import { createProvider } from '../adapters/marketdata';
import { callDispatcher, DispatcherClientError } from '../adapters/durable-objects/dispatcher-client';
import type { AppContext } from './context';
import { problem } from './context';

/**
 * Operator endpoints.
 *
 * These exist because "wait until 03:00 UTC" is not an acceptable answer
 * after a deploy that changes the sync, or when the instrument table is empty
 * and search returns nothing.
 *
 * Guarded by a bearer token rather than a user session: this is machine-facing
 * ops tooling, and requiring an interactive sign-in to re-run a sync would mean
 * emailing a magic link to a human to fix a background job.
 *
 * When ADMIN_TOKEN is unset the routes 404 rather than 401 -- an endpoint that
 * cannot be used should not advertise that it exists.
 */
export const admin = new Hono<AppContext>();

function authorize(c: { env: { ADMIN_TOKEN?: string }; req: { header: (n: string) => string | undefined } }) {
  const expected = c.env.ADMIN_TOKEN;
  if (!expected) return 'disabled' as const;

  const provided = c.req.header('authorization');
  if (!provided) return 'unauthorized' as const;

  const token = provided.replace(/^Bearer\s+/i, '');

  // Constant-time comparison. A length check alone would leak the token
  // length, and a plain === leaks a prefix through timing.
  if (token.length !== expected.length) return 'unauthorized' as const;
  let diff = 0;
  for (let i = 0; i < token.length; i += 1) {
    diff |= token.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0 ? ('ok' as const) : ('unauthorized' as const);
}

admin.post('/admin/refresh-directory', async (c) => {
  const outcome = authorize(c);
  if (outcome === 'disabled') return problem(c, 404, 'Not Found');
  if (outcome === 'unauthorized') return problem(c, 401, 'Unauthorized', 'Invalid admin token.');

  /**
   * Comma-separated, and deliberately plural.
   *
   * A refresh REPLACES the whole directory, and shards are keyed by symbol
   * rather than by exchange — so a single-exchange refresh silently deletes
   * every other exchange's symbols that share a shard. The parameter names
   * the complete set to publish, not an increment to add.
   */
  const requested = c.req
    .query('exchanges')
    ?.split(',')
    .map((e) => e.trim())
    .filter((e) => e.length > 0);

  const report = await refreshInstrumentDirectory(
    createProvider(c.env),
    new KvInstrumentDirectory(c.env.CACHE),
    c.get('clock'),
    requested && requested.length > 0 ? requested : undefined,
  );

  // 502 when the provider failed, so a monitoring check cannot read a failed
  // refresh as a successful one.
  return c.json(report, report.failed ? 502 : 200);
});

admin.post('/admin/daily-price-providers/:provider/revalidate', async (c) => {
  const outcome = authorize(c);
  if (outcome === 'disabled') return problem(c, 404, 'Not Found');
  if (outcome === 'unauthorized') return problem(c, 401, 'Unauthorized', 'Invalid admin token.');

  const provider = c.req.param('provider');
  if (!['alpha-vantage', 'alpaca', 'twelvedata', 'finnhub'].includes(provider)) {
    return problem(c, 422, 'Unsupported provider', 'Choose a configured daily price provider.');
  }
  const body = await c.req.json().catch(() => null) as { confirmCorrectedConfiguration?: unknown } | null;
  if (body?.confirmCorrectedConfiguration !== true) {
    return problem(c, 422, 'Confirmation required', 'Confirm that the provider configuration was corrected before clearing its denial.');
  }

  try {
    const result = await callDispatcher<Record<string, unknown>>(
      c.env,
      'revalidate-daily-provider-denial',
      { provider, confirmCorrectedConfiguration: true, now: c.get('clock').now() },
    );
    return c.json(result);
  } catch (error) {
    if (error instanceof DispatcherClientError && [400, 409, 422].includes(error.status)) {
      return problem(c, error.status as 400 | 409 | 422, 'Provider revalidation failed', error.message);
    }
    console.error(JSON.stringify({ event: 'admin_provider_revalidation_failed' }));
    return problem(c, 500, 'Provider revalidation failed', 'The scheduler could not complete provider revalidation.');
  }
});
