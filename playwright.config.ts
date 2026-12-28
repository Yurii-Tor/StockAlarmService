import { defineConfig, devices } from '@playwright/test';

/**
 * Browser-level acceptance tests.
 *
 * These exist because the API tests cannot see the screen. Three bugs so far
 * were invisible to them because the API was correct in each case:
 *
 *   - a `Secure` session cookie issued over http, silently dropped by every
 *     browser, so sign-in appeared to work and left no session;
 *   - Intl throwing when `dateStyle` is combined with `timeZoneName`, so the
 *     asset card showed a raw ISO string where §B.2 wants a readable time;
 *   - asset type rendered lowercase on one screen and title-cased on another.
 *
 * curl does not enforce cookie rules and JSON assertions do not read labels.
 * Only a browser catches these.
 */

const PORT = 4321;
const BASE_URL = `http://localhost:${PORT}`;
if (!process.env.STOCKALARM_LOCAL_ENV || !process.env.STOCKALARM_PERSIST_DIR) {
  throw new Error('Run browser tests with `npm run test:e2e` so this suite gets a private temporary Wrangler store.');
}

export default defineConfig({
  testDir: './tests/e2e',
  // The suite drives one shared dev server and one local database, so
  // parallel workers would fight over the same rows.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env['CI']),
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['github'], ['list']] : [['list']],

  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'mobile-chromium',
      use: { ...devices['iPhone 13'], browserName: 'chromium' },
    },
    {
      name: 'mobile-webkit-forms',
      testMatch: '**/f006-mobile-forms.spec.ts',
      use: { ...devices['iPhone 13'], browserName: 'webkit', timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' },
    },
    {
      name: 'desktop-chromium-sign-out',
      testMatch: '**/sign-out.spec.ts',
      use: { ...devices['Desktop Chrome'], browserName: 'chromium' },
    },
    {
      name: 'desktop-chromium-auth',
      testMatch: '**/auth-recovery.spec.ts',
      use: { ...devices['Desktop Chrome'], browserName: 'chromium' },
    },
    {
      name: 'mobile-webkit-auth',
      testMatch: '**/auth-recovery.spec.ts',
      use: { ...devices['iPhone 13'], browserName: 'webkit', trace: 'off' },
    },
    {
      name: 'chromium-bfcache-sign-out',
      testMatch: '**/sign-out-bfcache.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        browserName: 'chromium',
        launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] },
      },
    },
  ],

  webServer: {
    // Builds the SPA first: wrangler serves web/dist, so a stale bundle would
    // silently test the previous UI.
    // The wrapper generates a unique safe Wrangler environment, uses a fresh
    // temporary persistence directory, and never reuses a developer server.
    command: `npm run build --workspace web && node scripts/run-dev.mjs`,
    url: `${BASE_URL}/api/v1/health/live`,
    reuseExistingServer: false,
    // workerd cold start plus the Vite build.
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
