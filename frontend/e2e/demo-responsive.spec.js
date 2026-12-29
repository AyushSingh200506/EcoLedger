import { test, expect } from '@playwright/test';
import { startTestStack, startVite } from './helpers/servers.js';

const VIEWPORTS = [
  { name: 'mobile-375', width: 375, height: 812 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'desktop-1366', width: 1366, height: 768 },
];

const DEMO_ROUTES = [
  { path: '/demo', navLabel: 'Dashboard', heading: 'Carbon Footprint Dashboard' },
  { path: '/demo/activities', navLabel: 'Activity Records', heading: 'Activity Records & Bill Upload' },
  { path: '/demo/documents', navLabel: 'Documents & OCR', heading: 'Uploaded Documents & OCR Audit' },
  { path: '/demo/analytics', navLabel: 'Carbon Analytics', heading: 'Carbon Analytics & Factor Audit' },
  { path: '/demo/recommendations', navLabel: 'Recommendations', heading: 'Balanced Decarbonization Recommendations' },
  { path: '/demo/simulator', navLabel: 'What-if Simulator', heading: 'What-If Decarbonization Simulator' },
  { path: '/demo/reports', navLabel: 'Reports', heading: 'Supplier Carbon Passport' },
  { path: '/demo/profile', navLabel: 'Company Profile', heading: 'Company Profile & Team' },
];

test.describe('EcoLedger Demo Navigation & Responsive Layout (Chromium E2E)', () => {
  test('Public /demo reuses the original UI, navigates all sections across refresh/back/forward, enforces read-only, and makes zero API calls', async ({ page }) => {
    const vite = await startVite({ backendPort: 19998 });
    const apiRequests = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.startsWith('/api/')) {
        apiRequests.push(`${req.method()} ${req.url()}`);
      }
    });

    try {
      await page.goto(`${vite.url}/demo`);
      await expect(page.getByText('Cedar Forge Precision Works').first()).toBeVisible();
      await expect(page.getByText('Demo Mode · Sample Data')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Carbon Footprint Dashboard' })).toBeVisible();
      await expect(page.getByText('7,981')).toBeVisible();

      // Reporting period switcher updates live demo calculations without API calls
      const periodInput = page.getByLabel('Reporting period');
      await periodInput.fill('2026-04');
      await expect(page.getByText('7,198.9')).toBeVisible();
      await periodInput.fill('2026-05');
      await expect(page.getByText('7,981')).toBeVisible();

      // Navigate across all sidebar sections using the original Layout sidebar
      const sidebar = page.locator('#app-sidebar');
      for (const route of DEMO_ROUTES.slice(1)) {
        await sidebar.getByRole('link', { name: route.navLabel }).click();
        await expect(page).toHaveURL(new RegExp(`${route.path.replace('/', '\\/')}$`));
        await expect(page.getByRole('heading', { name: route.heading, exact: true })).toBeVisible();
        if (route.path === '/demo/recommendations') {
          await expect(page.getByText('CO₂e vs. CAPEX Pareto Frontier')).toBeVisible();
          const recSvg = page.locator('svg.recharts-surface').first();
          await expect(recSvg).toBeVisible();
          const recBox = await recSvg.boundingBox();
          expect(recBox.width).toBeGreaterThan(100);
          expect(recBox.height).toBeGreaterThan(100);
          await expect(page.locator('path.recharts-line-curve')).toHaveCount(1);
          expect(await page.locator('svg.recharts-surface circle').count()).toBeGreaterThan(1);
        }
      }

      // Refresh on a deep demo section stays on that section with zero API calls
      await page.reload();
      await expect(page).toHaveURL(/\/demo\/profile$/);
      await expect(page.getByRole('heading', { name: 'Company Profile & Team', exact: true })).toBeVisible();

      // Browser Back & Forward traverse demo route history
      await page.goBack();
      await expect(page).toHaveURL(/\/demo\/reports$/);
      await expect(page.getByRole('heading', { name: 'Supplier Carbon Passport', exact: true })).toBeVisible();

      await page.goForward();
      await expect(page).toHaveURL(/\/demo\/profile$/);
      await expect(page.getByRole('heading', { name: 'Company Profile & Team', exact: true })).toBeVisible();

      // Read-only write protection surfaces feedback without API requests
      await page.getByRole('button', { name: /Save Profile/i }).click();
      await expect(page.getByRole('alert')).toContainText(/read-only/i);

      // Simulator interactive sliders compute projections and render BarChart SVG client-side with zero API calls
      await sidebar.getByRole('link', { name: 'What-if Simulator' }).click();
      await expect(page.getByRole('heading', { name: 'What-If Decarbonization Simulator' })).toBeVisible();
      await expect(page.getByText('Projected Footprint Cut')).toBeVisible();
      const simSvg = page.locator('svg.recharts-surface').first();
      await expect(simSvg).toBeVisible();
      const simBox = await simSvg.boundingBox();
      expect(simBox.width).toBeGreaterThan(100);
      expect(simBox.height).toBeGreaterThan(100);
      await expect(page.locator('path.recharts-rectangle')).toHaveCount(2);

      // Legacy ?section=invoices deep link redirects cleanly to /demo/activities
      await page.goto(`${vite.url}/demo?section=invoices`);
      await expect(page).toHaveURL(/\/demo\/activities$/);
      await expect(page.getByRole('heading', { name: 'Activity Records & Bill Upload' })).toBeVisible();

      // Demo leaves localStorage untouched by real user session keys and makes zero API calls
      const storageKeys = await page.evaluate(() => Object.keys(window.localStorage));
      expect(storageKeys.filter((k) => k.startsWith('ecoledger_'))).toEqual([]);
      expect(apiRequests).toEqual([]);

      // Exit Demo returns to /login cleanly
      await sidebar.getByRole('button', { name: 'Exit Demo' }).click();
      await expect(page).toHaveURL(/\/login$/);
    } finally {
      await vite.stop();
    }
  });

  test('Public Demo and authenticated Layout share identical responsive shell across 375px, 768px, and 1366px with zero horizontal overflow', async ({ page }) => {
    const stack = await startTestStack({
      nodeEnv: 'test',
      demoMode: true,
      disableRateLimit: true,
    });

    try {
      // Verify DemoMode responsive navigation across 375, 768, 1366
      await page.goto(`${stack.baseUrl}/demo`);
      await expect(page.getByRole('heading', { name: 'Carbon Footprint Dashboard' })).toBeVisible();
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        for (const route of DEMO_ROUTES.slice(0, 6)) {
          if (vp.width < 1024) {
            const menuBtn = page.getByRole('button', { name: 'Open navigation' });
            await expect(menuBtn).toBeVisible();
            await menuBtn.click();
            const sidebarDialog = page.getByRole('dialog', { name: 'Main navigation' });
            await expect(sidebarDialog).toBeVisible();
            await sidebarDialog.getByRole('link', { name: route.navLabel }).click();
            await expect(sidebarDialog).toBeHidden();
          } else {
            await expect(page.getByRole('button', { name: 'Open navigation' })).toBeHidden();
            const sidebar = page.locator('#app-sidebar');
            await expect(sidebar).toBeVisible();
            await sidebar.getByRole('link', { name: route.navLabel }).click();
          }
          await expect(page.getByRole('heading', { name: route.heading, exact: true })).toBeVisible();
          const overflow = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          expect(overflow.scrollWidth, `Demo ${route.path} overflow at ${vp.name}`).toBeLessThanOrEqual(overflow.innerWidth);
        }
      }

      // Verify authenticated user still gets the exact same Layout, routes, and responsive behavior
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.goto(`${stack.baseUrl}/register`);
      await page.locator('input').nth(0).fill('Responsive Owner');
      await page.locator('input[type="email"]').fill('responsive-e2e@example.test');
      await page.locator('input[placeholder*="ABC Auto Components"]').fill('Responsive Works');
      await page.locator('input[type="password"]').fill('ResponsiveStrong!2026');
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/'),
        page.getByRole('button', { name: 'Create EcoLedger Account' }).click(),
      ]);
      await expect(page.getByRole('heading', { name: 'Carbon Footprint Dashboard' })).toBeVisible();

      const authRoutes = [
        { path: '/', navLabel: 'Dashboard', heading: 'Carbon Footprint Dashboard' },
        { path: '/activities', navLabel: 'Activity Records', heading: 'Activity Records & Bill Upload' },
        { path: '/analytics', navLabel: 'Carbon Analytics', heading: 'Carbon Analytics & Factor Audit' },
        { path: '/recommendations', navLabel: 'Recommendations', heading: 'Balanced Decarbonization Recommendations' },
        { path: '/reports', navLabel: 'Reports', heading: 'Supplier Carbon Passport' },
      ];

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });

        for (const route of authRoutes) {
          if (vp.width < 1024) {
            const menuBtn = page.getByRole('button', { name: 'Open navigation' });
            await expect(menuBtn).toBeVisible();
            await menuBtn.click();
            const sidebarDialog = page.getByRole('dialog', { name: 'Main navigation' });
            await expect(sidebarDialog).toBeVisible();
            await sidebarDialog.getByRole('link', { name: route.navLabel }).click();
            await expect(sidebarDialog).toBeHidden();
          } else {
            await expect(page.getByRole('button', { name: 'Open navigation' })).toBeHidden();
            const sidebar = page.locator('#app-sidebar');
            await expect(sidebar).toBeVisible();
            await sidebar.getByRole('link', { name: route.navLabel }).click();
          }

          await expect(page.getByRole('heading', { name: route.heading, exact: true })).toBeVisible();
          const overflow = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          expect(overflow.scrollWidth, `${route.path} overflow at ${vp.name}`).toBeLessThanOrEqual(overflow.innerWidth);
        }

        if (vp.width < 1024) {
          const menuBtn = page.getByRole('button', { name: 'Open navigation' });
          await menuBtn.click();
          const sidebarDialog = page.getByRole('dialog', { name: 'Main navigation' });
          await expect(sidebarDialog).toBeVisible();
          await sidebarDialog.getByRole('button', { name: 'Close navigation' }).click();
          await expect(sidebarDialog).toBeHidden();
        }
      }
    } finally {
      await stack.stop();
    }
  });
});
