import { test, expect } from '@playwright/test';
import { startTestStack, startVite } from './helpers/servers.js';

const VIEWPORTS = [
  { name: 'mobile-375', width: 375, height: 812 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'desktop-1366', width: 1366, height: 768 },
];

test.describe('EcoLedger Demo Navigation & Responsive Layout (Chromium E2E)', () => {
  test('Finding 5: DemoMode persists sections in URL query params across clicks, refresh, back, and forward with zero API calls', async ({ page }) => {
    const vite = await startVite({ backendPort: 19998 });
    const apiRequests = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.startsWith('/api/')) {
        apiRequests.push(req.url());
      }
    });

    try {
      await page.goto(`${vite.url}/demo`);
      await expect(page.getByRole('heading', { name: 'Cedar Forge Sample Works' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Carbon footprint dashboard' })).toBeVisible();

      // Navigate via URL-backed tabs
      await page.getByRole('link', { name: 'Invoices' }).click();
      await expect(page).toHaveURL(/\/demo\?section=invoices$/);
      await expect(page.getByRole('heading', { name: 'Sample invoice ledger' })).toBeVisible();

      await page.getByRole('link', { name: 'Optimizer' }).click();
      await expect(page).toHaveURL(/\/demo\?section=optimizer$/);
      await expect(page.getByRole('heading', { name: 'Illustrative budget optimizer' })).toBeVisible();

      // Browser refresh preserves selected section
      await page.reload();
      await expect(page).toHaveURL(/\/demo\?section=optimizer$/);
      await expect(page.getByRole('heading', { name: 'Illustrative budget optimizer' })).toBeVisible();

      // Browser back & forward restore prior/next section
      await page.goBack();
      await expect(page).toHaveURL(/\/demo\?section=invoices$/);
      await expect(page.getByRole('heading', { name: 'Sample invoice ledger' })).toBeVisible();

      await page.goForward();
      await expect(page).toHaveURL(/\/demo\?section=optimizer$/);
      await expect(page.getByRole('heading', { name: 'Illustrative budget optimizer' })).toBeVisible();

      expect(apiRequests).toEqual([]);
    } finally {
      await vite.stop();
    }
  });

  test('Finding 6: Layout, Dashboard, and DemoMode render without horizontal overflow at 375px, 768px, and 1366px', async ({ page }) => {
    const stack = await startTestStack({
      nodeEnv: 'test',
      demoMode: true,
      disableRateLimit: true,
    });

    try {
      // Public Demo responsiveness across 375, 768, 1366
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${stack.baseUrl}/demo?section=invoices`);
        await expect(page.getByRole('heading', { name: 'Sample invoice ledger' })).toBeVisible();
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(overflow.scrollWidth, `Demo overflow at ${vp.name}`).toBeLessThanOrEqual(overflow.innerWidth);
      }

      // Register an isolated user to verify authenticated Layout & Dashboard across viewports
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

      const routes = [
        { path: '/', navLabel: 'Dashboard', heading: 'Carbon Footprint Dashboard' },
        { path: '/activities', navLabel: 'Activity Records', heading: 'Activity Records & Bill Upload' },
        { path: '/analytics', navLabel: 'Carbon Analytics', heading: 'Carbon Analytics & Factor Audit' },
        { path: '/recommendations', navLabel: 'Recommendations', heading: 'Balanced Decarbonization Recommendations' },
        { path: '/reports', navLabel: 'Reports', heading: 'Supplier Carbon Passport' },
      ];

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });

        for (const route of routes) {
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

          await expect(page.getByRole('heading', { name: route.heading })).toBeVisible();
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
