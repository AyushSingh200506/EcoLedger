import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { getFreePort, startBackend, startHttpsProxy, startTestStack, startVite } from './helpers/servers.js';

const STRONG_PASSWORD = 'E2eStrong!Password#2026';

async function readBrowserStorage(page) {
  return page.evaluate(() => {
    const ls = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      ls[k] = localStorage.getItem(k);
    }
    const ss = {};
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      ss[k] = sessionStorage.getItem(k);
    }
    return { documentCookie: document.cookie, localStorage: ls, sessionStorage: ss };
  });
}

function assertNoPersistedJwt(storageSnapshot, forbiddenValues = []) {
  expect(storageSnapshot.localStorage.ecoledger_token).toBeUndefined();
  expect(Object.keys(storageSnapshot.sessionStorage)).toHaveLength(0);
  expect(storageSnapshot.documentCookie).not.toContain('ecoledger_refresh_token');
  for (const [k, v] of Object.entries(storageSnapshot.localStorage)) {
    expect(v).not.toMatch(/^eyJ[A-Za-z0-9_-]+\./);
    for (const secretVal of forbiddenValues) {
      if (secretVal) expect(v).not.toBe(secretVal);
    }
    expect(k).not.toMatch(/refreshToken/i);
  }
}

async function getRefreshCookie(context) {
  const cookies = await context.cookies();
  return cookies.find((c) => c.name === 'ecoledger_refresh_token') || null;
}

async function registerViaUi(page, { name, email, companyName, password = STRONG_PASSWORD }) {
  await page.goto('/register');
  await page.locator('input').nth(0).fill(name);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[placeholder*="ABC Auto Components"]').fill(companyName);
  await page.locator('input[type="password"]').fill(password);
  await Promise.all([
    page.waitForURL((url) => url.pathname === '/'),
    page.getByRole('button', { name: 'Create EcoLedger Account' }).click(),
  ]);
  await expect(page.locator('header')).toContainText(companyName);
}

test.describe('EcoLedger Authentication & Session Continuity (Chromium E2E)', () => {
  let stack;

  test.beforeAll(async () => {
    stack = await startTestStack({
      nodeEnv: 'test',
      demoMode: true,
      disableRateLimit: true,
    });
  });

  test.afterAll(async () => {
    if (stack) await stack.stop();
  });

  test.use({
    baseURL: undefined,
  });

  test('1. Registration sets HttpOnly SameSite=Lax path-scoped cookie, avoids localStorage JWTs, and F5 reload restores session', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: stack.baseUrl });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const unique = crypto.randomUUID().slice(0, 8);
      const companyName = `E2E Forge ${unique}`;
      const email = `e2e-reg-${unique}@example.test`;

      await registerViaUi(page, {
        name: 'Asha Owner',
        email,
        companyName,
      });

      const cookie1 = await getRefreshCookie(context);
      expect(cookie1).not.toBeNull();
      expect(cookie1.httpOnly).toBe(true);
      expect(cookie1.sameSite).toBe('Lax');
      expect(cookie1.path).toBe('/api/v1/auth');
      expect(cookie1.value.length).toBeGreaterThan(20);

      const storage1 = await readBrowserStorage(page);
      assertNoPersistedJwt(storage1, [cookie1.value]);
      expect(storage1.localStorage.ecoledger_session_hint).toBe('1');

      const refreshPromise = page.waitForResponse(
        (res) => res.url().includes('/api/v1/auth/refresh') && res.request().method() === 'POST'
      );
      const mePromise = page.waitForResponse(
        (res) => res.url().includes('/api/v1/auth/me') && res.request().method() === 'GET'
      );

      await page.reload({ waitUntil: 'networkidle' });

      const [refreshRes, meRes] = await Promise.all([refreshPromise, mePromise]);
      expect(refreshRes.status()).toBe(200);
      expect(meRes.status()).toBe(200);

      await expect(page.locator('header')).toContainText(companyName);
      await expect(page.locator('aside')).toContainText('Asha Owner');

      const cookie2 = await getRefreshCookie(context);
      expect(cookie2).not.toBeNull();
      expect(cookie2.httpOnly).toBe(true);
      expect(cookie2.value).not.toBe(cookie1.value);

      const storage2 = await readBrowserStorage(page);
      assertNoPersistedJwt(storage2, [cookie1.value, cookie2.value]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('2. Public demo entry avoids /auth/demo and password login sets HttpOnly cookies that survive F5 reload', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: stack.baseUrl });
    const page = await context.newPage();
    const authTrace = [];
    page.on('response', (res) => {
      if (res.url().includes('/api/v1/auth/')) {
        authTrace.push(`${res.request().method()} ${new URL(res.url()).pathname} -> ${res.status()}`);
      }
    });

    try {
      await page.goto('/login');
      const demoLink = page.getByRole('link', { name: /Explore Sample Dashboard/i });
      await expect(demoLink).toBeVisible();
      await expect(demoLink).toHaveAttribute('href', '/demo');
      await demoLink.click();
      await expect(page).toHaveURL(/\/demo$/);
      await expect(page.getByText('Cedar Forge Precision Works').first()).toBeVisible();
      await expect(page.getByText('Demo Mode · Sample Data')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Carbon Footprint Dashboard' })).toBeVisible();
      expect(authTrace.some((entry) => entry.includes('/auth/demo'))).toBe(false);

      await page.goto('/login');
      const unique = crypto.randomUUID().slice(0, 8);
      const email = `e2e-login-${unique}@example.test`;
      const companyName = `Login Alloy ${unique}`;
      await registerViaUi(page, { name: 'Ravi Login', email, companyName });
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/login'),
        page.getByRole('button', { name: /Sign Out/i }).click(),
      ]);
      expect(await getRefreshCookie(context)).toBeNull();

      await page.locator('input[type="email"]').fill(email);
      await page.locator('input[type="password"]').fill(STRONG_PASSWORD);
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/'),
        page.getByRole('button', { name: 'Sign In' }).click(),
      ]);
      await expect(page.locator('header')).toContainText(companyName);

      const loginCookie = await getRefreshCookie(context);
      expect(loginCookie).not.toBeNull();
      expect(loginCookie.httpOnly).toBe(true);
      assertNoPersistedJwt(await readBrowserStorage(page), [loginCookie.value]);

      await page.reload({ waitUntil: 'networkidle' });
      try {
        await expect(page.locator('header')).toContainText(companyName);
      } catch (err) {
        throw new Error(`${err.message}\nAuth trace: ${authTrace.join(' | ')}\nBackend logs tail:\n${stack.backend.getLogs().slice(-1500)}`);
      }
    } finally {
      await context.close();
    }
  });

  test('3. Logout revokes session server-side, clears browser cookie jar, and blocks protected routes and cookie replay', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: stack.baseUrl });
    const page = await context.newPage();

    try {
      const unique = crypto.randomUUID().slice(0, 8);
      await registerViaUi(page, {
        name: 'Meera Logout',
        email: `e2e-logout-${unique}@example.test`,
        companyName: `Logout Steel ${unique}`,
      });

      const preLogoutCookie = await getRefreshCookie(context);
      expect(preLogoutCookie).not.toBeNull();

      const [logoutRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/v1/auth/logout') && r.request().method() === 'POST'),
        page.waitForURL((url) => url.pathname === '/login'),
        page.getByRole('button', { name: /Sign Out/i }).click(),
      ]);
      expect(logoutRes.status()).toBe(200);

      expect(await getRefreshCookie(context)).toBeNull();
      const storage = await readBrowserStorage(page);
      expect(storage.localStorage.ecoledger_session_hint).toBeUndefined();
      assertNoPersistedJwt(storage, [preLogoutCookie.value]);

      await page.goto('/activities');
      await page.waitForURL((url) => url.pathname === '/login');

      const replayRes = await context.request.post(`${stack.baseUrl}/api/v1/auth/refresh`, {
        headers: {
          Cookie: `ecoledger_refresh_token=${encodeURIComponent(preLogoutCookie.value)}`,
        },
        data: {},
      });
      expect(replayRes.status()).toBe(401);
    } finally {
      await context.close();
    }
  });

  test('4. Anonymous reload, transient 503 failure, and network outage preserve recoverable UI cleanly', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: stack.baseUrl });
    const page = await context.newPage();

    try {
      // Anonymous visitor navigating to protected root redirects cleanly to /login without error banner
      await page.goto('/');
      await page.waitForURL((url) => url.pathname === '/login');
      await expect(page.getByRole('link', { name: /Explore Sample Dashboard/i })).toBeVisible();
      await expect(page.getByText('Session service unavailable.')).toHaveCount(0);

      // Anonymous reload on /login stays on /login cleanly
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByText('Session service unavailable.')).toHaveCount(0);

      // Authenticate, then verify transient 503 during reload shows recoverable banner and Retry restores session
      const unique = crypto.randomUUID().slice(0, 8);
      const companyName = `Outage Works ${unique}`;
      await registerViaUi(page, {
        name: 'Vikram Recovery',
        email: `e2e-outage-${unique}@example.test`,
        companyName,
      });

      const refresh503Handler = async (route) => {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Temporary outage' }),
        });
      };
      await page.route('**/api/v1/auth/refresh', refresh503Handler);
      await page.reload();

      const alert = page.getByRole('alert');
      await expect(alert).toContainText('Session service unavailable.');
      expect((await readBrowserStorage(page)).localStorage.ecoledger_session_hint).toBe('1');
      expect(await getRefreshCookie(context)).not.toBeNull();

      await page.unroute('**/api/v1/auth/refresh', refresh503Handler);
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect(page.locator('header')).toContainText(companyName);

      // Simulate offline / aborted network during reload refresh
      const refreshAbortHandler = async (route) => {
        await route.abort('internetdisconnected');
      };
      await page.route('**/api/v1/auth/refresh', refreshAbortHandler);
      await page.reload();

      await expect(page.getByRole('alert')).toContainText('Session service unavailable.');
      expect(await getRefreshCookie(context)).not.toBeNull();

      await page.unroute('**/api/v1/auth/refresh', refreshAbortHandler);
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect(page.locator('header')).toContainText(companyName);
    } finally {
      await context.close();
    }
  });

  test('8. Delayed initial loadSession 400 failure after Sign In does not clear the active session', async ({ browser }) => {
    const seedContext = await browser.newContext({ baseURL: stack.baseUrl });
    const unique = crypto.randomUUID().slice(0, 8);
    const email = `e2e-race-${unique}@example.test`;
    const companyName = `Race Works ${unique}`;
    const regRes = await seedContext.request.post(`${stack.baseUrl}/api/v1/auth/register`, {
      data: { name: 'Race Owner', email, companyName, password: STRONG_PASSWORD },
    });
    expect(regRes.status()).toBe(201);
    await seedContext.close();

    const context = await browser.newContext({ baseURL: stack.baseUrl });
    const page = await context.newPage();

    try {
      let releaseInitialRefresh;
      const initialRefreshGate = new Promise((resolve) => {
        releaseInitialRefresh = resolve;
      });
      let heldInitialRefresh = false;

      const delayedRefreshHandler = async (route) => {
        if (!heldInitialRefresh) {
          heldInitialRefresh = true;
          await initialRefreshGate;
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'refreshToken is required' }),
          });
          return;
        }
        await route.continue();
      };

      await page.route('**/api/v1/auth/refresh', delayedRefreshHandler);
      await page.goto('/login');

      // Complete password login while initial /auth/refresh from /login mount is still in flight
      await page.locator('input[type="email"]').fill(email);
      await page.locator('input[type="password"]').fill(STRONG_PASSWORD);
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/'),
        page.getByRole('button', { name: 'Sign In' }).click(),
      ]);
      await expect(page.locator('header')).toContainText(companyName);

      // Release the delayed initial 400 refresh failure after dashboard is mounted
      releaseInitialRefresh();
      await page.waitForTimeout(300);

      // Authenticated session must stay intact (not bounced back to /login)
      await expect(page).toHaveURL(/\/$/);
      await expect(page.locator('header')).toContainText(companyName);
      expect((await readBrowserStorage(page)).localStorage.ecoledger_session_hint).toBe('1');
      expect(await getRefreshCookie(context)).not.toBeNull();

      // Subsequent F5 reload against unrouted backend still restores cleanly
      await page.unroute('**/api/v1/auth/refresh', delayedRefreshHandler);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('header')).toContainText(companyName);
    } finally {
      await context.close();
    }
  });
});

test.describe('EcoLedger Short-TTL Expiry, Rate Limit & Production HTTPS Secure Cookies (Chromium E2E)', () => {
  test('5. Expired access token triggers exactly ONE refresh across 4 concurrent Dashboard requests and recovers silently', async ({ browser }) => {
    const shortStack = await startTestStack({
      nodeEnv: 'test',
      demoMode: true,
      disableRateLimit: true,
      jwtExpiresIn: '2s',
    });

    const context = await browser.newContext({ baseURL: shortStack.baseUrl });
    const page = await context.newPage();

    try {
      const unique = crypto.randomUUID().slice(0, 8);
      const companyName = `Expiry Works ${unique}`;
      await registerViaUi(page, {
        name: 'Expiry Tester',
        email: `e2e-expiry-${unique}@example.test`,
        companyName,
      });

      // Wait until the real 2s JWT access token has expired on the server
      await page.waitForTimeout(2600);

      let refreshCalls = 0;
      const initial401s = [];
      const retried200s = [];

      page.on('request', (req) => {
        if (req.url().includes('/api/v1/auth/refresh') && req.method() === 'POST') {
          refreshCalls += 1;
        }
      });
      page.on('response', (res) => {
        const u = res.url();
        const isDashboardApi =
          u.includes('/api/v1/calculations/summary') ||
          u.includes('/api/v1/calculations/trends') ||
          u.includes('/api/v1/recommendations') ||
          u.includes('/api/v1/activities');
        if (!isDashboardApi) return;
        if (res.status() === 401) initial401s.push(u);
        if (res.status() === 200) retried200s.push(u);
      });

      // Changing the reporting period triggers 4 concurrent Dashboard GETs with the expired token
      const periodInput = page.locator('header input[type="month"]');
      await periodInput.fill('2026-10');

      await expect.poll(() => retried200s.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
      expect(initial401s.length).toBeGreaterThanOrEqual(4);
      expect(refreshCalls).toBe(1);
      await expect(page).toHaveURL(/\/$/);
      await expect(page.locator('header')).toContainText(companyName);
    } finally {
      await context.close();
      await shortStack.stop();
    }
  });

  test('6. Refresh rate-limit (429) surfaces recoverable UI for signed-in sessions without destroying hint', async ({ browser }) => {
    const rateStack = await startTestStack({
      nodeEnv: 'test',
      demoMode: true,
      disableRateLimit: false,
    });

    const context = await browser.newContext({ baseURL: rateStack.baseUrl });
    const page = await context.newPage();
    const anonContext = await browser.newContext({ baseURL: rateStack.baseUrl });
    const anonPage = await anonContext.newPage();

    try {
      const unique = crypto.randomUUID().slice(0, 8);
      const companyName = `Rate Works ${unique}`;
      await registerViaUi(page, {
        name: 'Rate Tester',
        email: `e2e-rate-${unique}@example.test`,
        companyName,
      });

      // Exhaust the 10-request / 15-min refreshLimiter bucket via real F5 reloads
      let saw429 = false;
      for (let i = 0; i < 12; i += 1) {
        const refreshResPromise = page.waitForResponse(
          (r) => r.url().includes('/api/v1/auth/refresh') && r.request().method() === 'POST'
        );
        await page.reload();
        const refreshRes = await refreshResPromise;
        if (refreshRes.status() === 429) {
          saw429 = true;
          break;
        }
        expect(refreshRes.status()).toBe(200);
      }

      expect(saw429).toBe(true);
      await expect(page.getByRole('alert')).toContainText('Session service unavailable.');
      expect((await readBrowserStorage(page)).localStorage.ecoledger_session_hint).toBe('1');
      expect(await getRefreshCookie(context)).not.toBeNull();

      // Anonymous visitor hitting the rate-limited IP still lands cleanly on /login
      await anonPage.goto('/');
      await anonPage.waitForURL((url) => url.pathname === '/login');
      await expect(anonPage.getByText('Session service unavailable.')).toHaveCount(0);

      // Signed-in user can explicitly clear local session via "Sign in again"
      await page.getByRole('button', { name: 'Sign in again' }).click();
      await page.waitForURL((url) => url.pathname === '/login');
      expect((await readBrowserStorage(page)).localStorage.ecoledger_session_hint).toBeUndefined();
    } finally {
      await anonContext.close();
      await context.close();
      await rateStack.stop();
    }
  });

  test('7. NODE_ENV=production enforces Secure HttpOnly SameSite=None refresh cookies over HTTPS, blocks cross-origin mutations, and survives reload/logout', async ({ browser }) => {
    const httpsPort = await getFreePort();
    const httpsOrigin = `https://127.0.0.1:${httpsPort}`;
    const prodBackend = await startBackend({
      nodeEnv: 'production',
      demoMode: false,
      disableRateLimit: true,
      clientUrl: httpsOrigin,
    });
    const vite = await startVite({ backendPort: prodBackend.port });
    const httpsProxy = await startHttpsProxy({
      backendPort: prodBackend.port,
      vitePort: vite.port,
      port: httpsPort,
    });

    const context = await browser.newContext({
      baseURL: httpsProxy.url,
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();

    try {
      const unique = crypto.randomUUID().slice(0, 8);
      const companyName = `HTTPS Works ${unique}`;
      await registerViaUi(page, {
        name: 'HTTPS Tester',
        email: `e2e-https-${unique}@example.test`,
        companyName,
      });

      const prodCookie1 = await getRefreshCookie(context);
      expect(prodCookie1).not.toBeNull();
      expect(prodCookie1.secure).toBe(true);
      expect(prodCookie1.httpOnly).toBe(true);
      expect(prodCookie1.sameSite).toBe('None');
      expect(prodCookie1.path).toBe('/api/v1/auth');
      assertNoPersistedJwt(await readBrowserStorage(page), [prodCookie1.value]);

      // Production Origin CSRF guard must block cookie-bearing auth mutations from untrusted origins
      const badOriginRes = await context.request.post(`${httpsProxy.url}/api/v1/auth/refresh`, {
        headers: {
          Origin: 'https://untrusted.example',
          Cookie: `ecoledger_refresh_token=${encodeURIComponent(prodCookie1.value)}`,
        },
        data: {},
      });
      expect(badOriginRes.status()).toBe(403);

      // F5 reload over HTTPS sends the Secure cookie and rotates it cleanly
      const refreshPromise = page.waitForResponse(
        (r) => r.url().includes('/api/v1/auth/refresh') && r.request().method() === 'POST'
      );
      await page.reload({ waitUntil: 'networkidle' });
      expect((await refreshPromise).status()).toBe(200);
      await expect(page.locator('header')).toContainText(companyName);

      const prodCookie2 = await getRefreshCookie(context);
      expect(prodCookie2).not.toBeNull();
      expect(prodCookie2.secure).toBe(true);
      expect(prodCookie2.value).not.toBe(prodCookie1.value);

      // Logout clears Secure cookie cleanly
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/login'),
        page.getByRole('button', { name: /Sign Out/i }).click(),
      ]);
      expect(await getRefreshCookie(context)).toBeNull();
    } finally {
      await context.close();
      await httpsProxy.stop();
      await vite.stop();
      await prodBackend.stop();
    }
  });
});
