import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { FAKE_GOOGLE_CLIENT_ID, FAKE_GOOGLE_CLIENT_SECRET } from './tests/fake-google-fixtures';
import { fakeGoogleOutboundService } from './tests/fake-google-outbound';

// Tests run INSIDE workerd with real D1, Durable Object and Queue bindings,
// so integration tests exercise the actual runtime rather than mocks of it.
// The real migrations are applied before each suite, which means the schema
// invariants (unique dedup key, per-channel deliveries, nullable channels)
// are enforced by SQLite in tests exactly as they will be in production.
const migrations = await readD1Migrations('./worker/migrations');

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Keep the test runner outside the developer's root .dev.vars directory.
      // Its bindings are deterministic and test-only; no local credentials
      // are read by Vitest, even when a developer has configured them.
      wrangler: { configPath: './tests/wrangler.test.jsonc' },
      miniflare: {
        compatibilityDate: '2026-08-22',
        compatibilityFlags: ['nodejs_compat'],
        bindings: {
          TEST_MIGRATIONS: migrations,
          /**
           * Pins the deterministic provider for every test (NFR-05).
           *
           * Not belt-and-braces: `auto` picks Finnhub whenever a key is
           * present, and .dev.vars is loaded here too -- so the moment a
           * developer adds a real key locally, the suite starts hitting a
           * live API and asserting on whatever the market happens to be
           * doing. That was observed, not theorised: a draft test failed
           * with the real MSFT price instead of the fixture.
           */
          MARKET_DATA_PROVIDER: 'fake',
          /** Price fixtures are explicit and remain simulation-only. */
          DAILY_PRICE_DATA_PROVIDER: 'fake',
          PRICE_EVENTS_LIVE_ENABLED: 'false',
          PRICE_EVENTS_SPLIT_COVERAGE_VERIFIED: 'false',
          PRICE_EVENTS_DISPLAY_RIGHTS_VERIFIED: 'false',
          /** Same reasoning for mail: no test may send a real message. */
          EMAIL_TRANSPORT: 'fake',
          EMAIL_FAKE_FAIL_ATTEMPTS: '1',
          DISPATCHER_TEST_MODE: 'true',
          GOOGLE_CLIENT_ID: FAKE_GOOGLE_CLIENT_ID,
          GOOGLE_CLIENT_SECRET: FAKE_GOOGLE_CLIENT_SECRET,
        },
        // Google OAuth is simulated by an in-memory Miniflare outbound service.
        // Tests cannot reach Google or any other network host.
        outboundService: fakeGoogleOutboundService,
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts', 'worker/src/**/*.test.ts'],
    setupFiles: ['./tests/apply-migrations.ts'],
    // The Workers pool shares test D1/DO storage across files. Integration
    // hooks clear fixture tables, so concurrent files can erase each other's rows.
    fileParallelism: false,
  },
});
