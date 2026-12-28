import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { build } from 'vite';
import { expect, test } from '@playwright/test';
import { assertIsolatedDatabase, seedDirectory, signIn, uniqueEmail } from './helpers';

async function builtWebVersion(directory: string) {
  const html = await readFile(join(directory, 'index.html'), 'utf8');
  const worker = await readFile(join(directory, 'sw.js'), 'utf8');
  const buildId = html.match(/<meta name="stockalarm-build-id" content="([^"]+)"/i)?.[1];
  const cacheName = worker.match(/const CACHE_NAME = '([^']+)'/)?.[1];
  const precacheSource = worker.match(/const PRECACHE_URLS = (\[[^\n]+\]);/)?.[1];
  if (!buildId || !cacheName || !precacheSource) throw new Error('A generated web build is missing its worker identity or precache list.');
  return { html, worker, buildId, cacheName, precache: JSON.parse(precacheSource) as string[] };
}

function serveWebBuilds(initialDirectory: string) {
  let activeDirectory = initialDirectory;
  const server = createServer(async (request, response) => {
    let pathname: string;
    try { pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname); }
    catch { response.writeHead(400).end(); return; }
    const relativePath = pathname.replace(/^\/+/, '') || 'index.html';
    let filePath = resolve(activeDirectory, relativePath);
    if (filePath !== activeDirectory && !filePath.startsWith(activeDirectory + sep)) {
      response.writeHead(400).end();
      return;
    }
    if (!existsSync(filePath) && !/\.[a-z0-9]+$/i.test(relativePath)) filePath = join(activeDirectory, 'index.html');
    if (!existsSync(filePath)) { response.writeHead(404).end(); return; }
    const extension = filePath.split('.').at(-1)?.toLowerCase();
    const contentType = extension === 'html' ? 'text/html; charset=utf-8'
      : extension === 'js' ? 'application/javascript; charset=utf-8'
      : extension === 'css' ? 'text/css; charset=utf-8'
      : extension === 'svg' ? 'image/svg+xml'
      : extension === 'png' ? 'image/png'
      : extension === 'webmanifest' ? 'application/manifest+json'
      : extension === 'json' ? 'application/json'
      : 'application/octet-stream';
    response.setHeader('content-type', contentType);
    if (pathname === '/sw.js') {
      response.setHeader('cache-control', 'no-cache');
      response.setHeader('service-worker-allowed', '/');
    } else if (pathname === '/' || pathname === '/index.html' || !/\.[a-z0-9]+$/i.test(relativePath)) {
      response.setHeader('cache-control', 'no-cache');
    } else {
      response.setHeader('cache-control', 'public, max-age=31536000, immutable');
    }
    response.end(await readFile(filePath));
  });
  return {
    server,
    use(directory: string) { activeDirectory = directory; },
    async listen(): Promise<string> {
      await new Promise<void>((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolveListen(); });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('The local generated-worker server did not bind a TCP port.');
      return `http://127.0.0.1:${address.port}`;
    },
  };
}

test('serves separate service workers and gives only the public shell after an offline private-route reload', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  await seedDirectory(baseURL!);
  await signIn(page, uniqueEmail('pwa-offline'), baseURL!);
  await page.goto('/add');
  await page.getByTestId('ticker-search').fill('MSFT');
  await page.getByTestId('search-results').getByRole('button').first().click();
  const privateThesis = 'A private thesis must stay out of the offline shell.';
  await page.getByTestId('thesis').fill(privateThesis);
  await page.getByTestId('save').click();
  await expect(page).toHaveURL(/\/items\/[0-9a-f-]+$/);
  const privateItemPath = new URL(page.url()).pathname;
  await expect(page.getByTestId('thesis-editor')).toHaveValue(privateThesis);

  const rootWorker = await page.request.get('/sw.js');
  expect(rootWorker.status()).toBe(200);
  expect(rootWorker.headers()['content-type']).toMatch(/javascript/);
  const rootCode = await rootWorker.text();
  expect(rootCode).toContain('stockalarm-shell-');
  expect(rootCode).toContain("url.pathname === '/api'");
  expect(rootCode).toContain("url.pathname.startsWith('/push/onesignal/')");
  expect(rootCode).toContain("request.mode === 'navigate'");
  const rootPrecache = JSON.parse(rootCode.match(/const PRECACHE_URLS = (\[[^\n]+\]);/)?.[1] ?? '[]') as string[];
  expect(rootPrecache).not.toContain('/_headers');
  expect(rootPrecache).toContain('/');
  expect(rootPrecache).not.toContain('/index.html');
  const shell = await page.request.get('/');
  const shellHtml = await shell.text();
  const workerBuild = rootCode.match(/const BUILD_ID = '([^']+)'/)?.[1];
  expect(workerBuild).toBe(shellHtml.match(/<meta name="stockalarm-build-id" content="([^"]+)"/)?.[1]);
  for (const asset of shellHtml.match(/(?:src|href)="(\/assets\/[^"]+)"/g) ?? []) {
    const path = asset.match(/"(\/assets\/[^"]+)"/)?.[1];
    if (path) expect(rootPrecache).toContain(path);
  }

  const providerWorker = await page.request.get('/push/onesignal/OneSignalSDKWorker.js');
  expect(providerWorker.status()).toBe(200);
  expect(providerWorker.headers()['content-type']).toMatch(/javascript/);
  expect(await providerWorker.text()).toContain('https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js');

  await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js', { scope: '/' }); });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.reload();
  await page.waitForFunction(async () => {
    if (!navigator.serviceWorker.controller) return false;
    const cacheName = (await caches.keys()).find((name) => name.startsWith('stockalarm-shell-'));
    return cacheName ? Boolean(await (await caches.open(cacheName)).match('/')) : false;
  });
  await page.context().setOffline(true);
  const offlineResponse = await page.reload({ waitUntil: 'domcontentloaded' });
  expect(offlineResponse?.status()).toBe(200);
  await expect(page.getByText(/couldn’t verify your session/i)).toBeVisible();
  expect(await page.getByTestId('account-email').count()).toBe(0);
  expect(await page.getByTestId('thesis-editor').count()).toBe(0);
  expect(await page.getByText(privateThesis).count()).toBe(0);
  expect(new URL(page.url()).pathname).toBe(privateItemPath);
  const privateApi = await page.evaluate(async () => {
    try { return (await fetch('/api/v1/me')).status; } catch { return 'network-error'; }
  });
  expect(privateApi).toBe('network-error');
  await page.context().setOffline(false);
  expect(new URL(page.url()).origin).toBe(baseURL);
});

test('serves a version-consistent offline shell while a real generated update waits', async ({ page }) => {
  const repositoryRoot = resolve(process.cwd());
  const previousBuildDirectory = resolve(repositoryRoot, 'web/dist');
  const tempRoot = resolve(tmpdir());
  const firstBuildDirectory = await mkdtemp(join(tempRoot, 'stockalarm-pwa-worker-a-'));
  const server = serveWebBuilds(firstBuildDirectory);
  let origin: string | null = null;
  try {
    await build({
      configFile: resolve(repositoryRoot, 'web/vite.config.ts'),
      root: resolve(repositoryRoot, 'web'),
      build: { outDir: firstBuildDirectory, emptyOutDir: true, minify: false },
    });
    const first = await builtWebVersion(firstBuildDirectory);
    const second = await builtWebVersion(previousBuildDirectory);
    expect(first.buildId).not.toBe(second.buildId);
    const firstAssets = first.precache.filter((path) => /\.(?:js|mjs|css)$/.test(path));
    const secondAssets = new Set(second.precache.filter((path) => /\.(?:js|mjs|css)$/.test(path)));
    expect(firstAssets.some((path) => !secondAssets.has(path))).toBe(true);
    expect(first.precache).not.toContain('/_headers');
    expect(second.precache).not.toContain('/_headers');

    origin = await server.listen();
    const updatePage = await page.context().newPage();
    await updatePage.goto(origin);
    await updatePage.evaluate(async () => { await navigator.serviceWorker.register('/sw.js', { scope: '/' }); });
    await updatePage.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await expect.poll(() => updatePage.locator('meta[name="stockalarm-build-id"]').getAttribute('content'))
      .toBe(first.buildId);

    server.use(previousBuildDirectory);
    await updatePage.evaluate(async () => { await (await navigator.serviceWorker.getRegistration('/'))?.update(); });
    await updatePage.waitForFunction(async () => Boolean((await navigator.serviceWorker.getRegistration('/'))?.waiting));
    await updatePage.goto(`${origin}/deep-link-during-update`);
    await expect.poll(() => updatePage.locator('meta[name="stockalarm-build-id"]').getAttribute('content'))
      .toBe(first.buildId);

    await page.context().setOffline(true);
    await updatePage.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => updatePage.locator('meta[name="stockalarm-build-id"]').getAttribute('content'))
      .toBe(first.buildId);
    await expect.poll(() => updatePage.locator('#root').evaluate((root) => root.children.length))
      .toBeGreaterThan(0);
    await page.context().setOffline(false);

    const controllerChanged = updatePage.evaluate(() => new Promise<void>((resolveChange) => {
      navigator.serviceWorker.addEventListener('controllerchange', () => resolveChange(), { once: true });
    }));
    await updatePage.evaluate(() => {
      void navigator.serviceWorker.getRegistration('/').then((registration) => {
        registration?.waiting?.postMessage('STOCKALARM_SKIP_WAITING');
      });
    });
    await controllerChanged;
    await updatePage.goto(`${origin}/after-update`);
    await expect.poll(() => updatePage.locator('meta[name="stockalarm-build-id"]').getAttribute('content'))
      .toBe(second.buildId);
    await updatePage.close();
  } finally {
    if (page.context().pages().some((openPage) => openPage.url().startsWith(origin ?? '\0'))) {
      await page.context().setOffline(false);
    }
    await new Promise<void>((resolveClose) => server.server.close(() => resolveClose()));
    const resolvedTemp = resolve(firstBuildDirectory);
    if (resolvedTemp.startsWith(tempRoot + sep) && resolvedTemp.includes('stockalarm-pwa-worker-a-')) {
      await rm(resolvedTemp, { recursive: true, force: true });
    }
  }
});

test('installs an available PWA update only after the user action and restores the unsaved form', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  await page.addInitScript(() => {
    const versionKey = '__t005_update_worker_version';
    let version: 'v1' | 'v2' = sessionStorage.getItem(versionKey) === 'v2' ? 'v2' : 'v1';
    const serviceWorkers = navigator.serviceWorker;
    const nativeRegister = serviceWorkers.register.bind(serviceWorkers);
    Object.defineProperty(serviceWorkers, 'register', {
      configurable: true,
      value: (scriptURL: string | URL, options?: RegistrationOptions) => {
        const requested = new URL(scriptURL.toString(), window.location.href);
        return nativeRegister(
          requested.origin === window.location.origin && requested.pathname === '/sw.js'
            ? `/__e2e__/t005-update-${version}.js`
            : scriptURL,
          options,
        );
      },
    });
    (window as Window & { __stockAlarmSetUpdateWorkerVersion?: (next: 'v1' | 'v2') => void })
      .__stockAlarmSetUpdateWorkerVersion = (next) => {
        version = next;
        sessionStorage.setItem(versionKey, next);
      };
  });

  await page.goto('/');
  await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js', { scope: '/' }); });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.evaluate(() => {
    (window as Window & { __stockAlarmSetUpdateWorkerVersion?: (next: 'v1' | 'v2') => void })
      .__stockAlarmSetUpdateWorkerVersion?.('v2');
  });

  await signIn(page, uniqueEmail('t005-pwa-update'), baseURL!);
  await page.goto('/add');
  await page.getByTestId('ticker-search').fill('MSFT');
  await page.getByTestId('search-results').getByRole('button').first().click();
  await page.getByTestId('thesis').fill('Unsaved strategy text survives the accepted app update.');

  const update = page.getByRole('button', { name: 'Install update and reload' });
  await expect(update).toBeVisible({ timeout: 15_000 });
  expect(await page.getByTestId('thesis').inputValue()).toBe('Unsaved strategy text survives the accepted app update.');
  await update.click();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('thesis')).toHaveValue('Unsaved strategy text survives the accepted app update.', { timeout: 15_000 });
  await expect(page).toHaveURL(/\/add\?ref=fake%3AMSFT$/);
});

test('loads OneSignal without prompting, opts in only from a click, and detaches one installation', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  const registrationRequests: Array<Record<string, unknown>> = [];
  const detachRequests: string[] = [];

  await page.route('**/api/v1/push/config', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ available: true, appId: 'synthetic-onesignal-app', sessionGeneration: 0 }),
  }));
  await page.route('**/api/v1/push/subscriptions', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"subscriptions":[]}' });
      return;
    }
    registrationRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"registered":true}' });
  });
  await page.route('**/api/v1/push/subscriptions/**', async (route) => {
    detachRequests.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"detached":true,"sessionGeneration":1}' });
  });
  await page.route('https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js', (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `(() => {
      const subscription = { id: null, optedIn: false, optIn: async function () {
        window.__stockAlarmOptInCount = (window.__stockAlarmOptInCount || 0) + 1;
        window.__stockAlarmUserGesture = navigator.userActivation?.isActive === true;
        window.__stockAlarmGrantNotifications?.();
        this.id = '11111111-1111-4111-8111-111111111111';
        this.optedIn = true;
      }, optOut: async function () { this.optedIn = false; } };
      const sdk = { init: async (options) => { window.__stockAlarmOneSignalInit = options; },
        User: { PushSubscription: subscription } };
      queueMicrotask(() => (window.OneSignalDeferred || []).forEach((callback) => void callback(sdk)));
    })();`,
  }));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    let notificationPermission: NotificationPermission = 'default';
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => notificationPermission });
    const testWindow = window as Window & {
      __stockAlarmOptInCount?: number;
      __stockAlarmGrantNotifications?: () => void;
    };
    testWindow.__stockAlarmOptInCount = 0;
    testWindow.__stockAlarmGrantNotifications = () => { notificationPermission = 'granted'; };
  });

  await signIn(page, uniqueEmail('t005-push-ui'), baseURL!);
  await page.goto('/settings/notifications');
  const enable = page.getByRole('button', { name: 'Enable push on this installation' });
  await expect(enable).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { __stockAlarmOptInCount?: number }).__stockAlarmOptInCount)).toBe(0);
  const initOptions = await page.evaluate(() => (window as Window & { __stockAlarmOneSignalInit?: { serviceWorkerPath: string; serviceWorkerParam: { scope: string } } }).__stockAlarmOneSignalInit);
  expect(initOptions).toMatchObject({
    serviceWorkerPath: '/push/onesignal/OneSignalSDKWorker.js',
    serviceWorkerParam: { scope: '/push/onesignal/' },
  });

  await enable.click();
  await expect(page.getByText('Push is enabled on this installation.')).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { __stockAlarmUserGesture?: boolean }).__stockAlarmUserGesture)).toBe(true);
  expect(registrationRequests).toEqual([{
    subscriptionId: '11111111-1111-4111-8111-111111111111',
    platform: 'ios_web',
    sessionGeneration: 0,
  }]);

  await page.getByRole('button', { name: 'Disable push on this installation' }).click();
  await expect(page.getByText('Push is disabled on this installation. Other devices remain enabled.')).toBeVisible();
  expect(detachRequests).toHaveLength(1);
});

test('retries a failed and hung OneSignal initialization before enabling push', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  let cdnAttempts = 0;
  await page.route('**/api/v1/push/config', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '{"available":true,"appId":"synthetic-onesignal-app","sessionGeneration":0}',
  }));
  await page.route('**/api/v1/push/subscriptions', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"subscriptions":[]}' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"registered":true}' });
  });
  await page.route('https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js', async (route) => {
    cdnAttempts += 1;
    if (cdnAttempts === 1) {
      await route.abort();
      return;
    }
    const init = cdnAttempts === 2 ? 'new Promise(() => {})' : 'Promise.resolve()';
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `(() => {
        const subscription = { id: null, optedIn: false, optIn: async function () {
          window.__stockAlarmOptInCount = (window.__stockAlarmOptInCount || 0) + 1;
          window.__stockAlarmGrantNotifications?.();
          this.id = '11111111-1111-4111-8111-111111111111'; this.optedIn = true;
        }, optOut: async function () { this.optedIn = false; } };
        const sdk = { init: () => ${init}, User: { PushSubscription: subscription } };
        queueMicrotask(() => (window.OneSignalDeferred || []).forEach((callback) => void callback(sdk)));
      })();`,
    });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    let permission: NotificationPermission = 'default';
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => permission });
    const testWindow = window as Window & {
      __stockAlarmOptInCount?: number;
      __stockAlarmGrantNotifications?: () => void;
    };
    testWindow.__stockAlarmOptInCount = 0;
    testWindow.__stockAlarmGrantNotifications = () => { permission = 'granted'; };
  });

  await signIn(page, uniqueEmail('t005-onesignal-retry'), baseURL!);
  await page.goto('/settings/notifications');
  const retry = page.getByRole('button', { name: 'Retry push setup' });
  await expect(retry).toBeVisible();
  expect(cdnAttempts).toBe(1);
  await retry.click();
  await expect(retry).toBeVisible({ timeout: 20_000 });
  expect(cdnAttempts).toBe(2);
  await retry.click();
  const enable = page.getByRole('button', { name: 'Enable push on this installation' });
  await expect(enable).toBeVisible({ timeout: 10_000 });
  expect(cdnAttempts).toBe(3);
  expect(await page.evaluate(() => (window as Window & { __stockAlarmOptInCount?: number }).__stockAlarmOptInCount)).toBe(0);
  await enable.click();
  await expect(page.getByText('Push is enabled on this installation.')).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { __stockAlarmOptInCount?: number }).__stockAlarmOptInCount)).toBe(1);
});

test('shows iPhone Home Screen guidance before unsupported API details', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  let configRequests = 0;
  let sdkRequests = 0;
  await page.route('**/api/v1/push/config', async (route) => {
    configRequests += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"available":false,"appId":null,"sessionGeneration":null}' });
  });
  await page.route('https://cdn.onesignal.com/**', async (route) => {
    sdkRequests += 1;
    await route.abort();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: false });
    Object.defineProperty(window, 'PushManager', { configurable: true, value: undefined });
    Object.defineProperty(window, 'Notification', { configurable: true, value: undefined });
  });

  await signIn(page, uniqueEmail('t005-iphone-install-guide'), baseURL!);
  await page.goto('/settings/notifications');
  await expect(page.getByText(/push works from the Home Screen web app/i)).toBeVisible();
  expect(configRequests).toBe(0);
  expect(sdkRequests).toBe(0);
});

test('signs out and revokes the server session without loading the optional OneSignal SDK', async ({ page, baseURL }) => {
  assertIsolatedDatabase();
  let sdkRequests = 0;
  await page.route('https://cdn.onesignal.com/**', async (route) => {
    sdkRequests += 1;
    await route.abort();
  });

  await signIn(page, uniqueEmail('t005-signout-no-push'), baseURL!);
  await expect(page.getByTestId('account-email')).toBeVisible();
  await page.getByTestId('sign-out').click();
  await page.waitForURL(/\/login(?:\?|$)/);
  expect(sdkRequests).toBe(0);
  const me = await page.request.get('/api/v1/me');
  expect(me.status()).toBe(401);
});
