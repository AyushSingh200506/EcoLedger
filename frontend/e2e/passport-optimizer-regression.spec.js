import crypto from 'node:crypto';
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { startTestStack } from './helpers/servers.js';

const STRONG_PASSWORD = 'AuditStrong!2026#Eco';

test.describe('Carbon Passport PDF, Optimizer Retry & Share-Link Expiry (Chromium E2E)', () => {
  test('GH Manufacturing workflow: Recommendations optimization + Retry recovery, Passport PDF download, and consistent share-link expiry', async ({ browser }) => {
    test.setTimeout(60_000);
    const stack = await startTestStack({
      nodeEnv: 'test',
      demoMode: false,
      disableRateLimit: true,
      withPython: true,
    });

    const context = await browser.newContext({ baseURL: stack.baseUrl, acceptDownloads: true });
    const page = await context.newPage();

    try {
      const unique = crypto.randomUUID().slice(0, 8);
      const email = `gh-e2e-${unique}@example.test`;
      await page.goto('/register');
      await page.locator('input').nth(0).fill('GH Owner');
      await page.locator('input[type="email"]').fill(email);
      await page.locator('input[placeholder*="ABC Auto Components"]').fill('GH Manufacturing Pvt. Ltd.');
      await page.locator('input[type="password"]').fill(STRONG_PASSWORD);
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/'),
        page.getByRole('button', { name: 'Create EcoLedger Account' }).click(),
      ]);

      // Create 2026-05 activity
      await page.locator('#app-sidebar').getByRole('link', { name: 'Activity Records' }).click();
      await expect(page.getByRole('heading', { name: 'Activity Records & Bill Upload' })).toBeVisible();
      await page.locator('form input[type="month"]').fill('2026-05');
      await page.locator('input[placeholder="e.g., 5000"]').fill('5000');
      await page.locator('input[placeholder="e.g., 42000"]').fill('42000');
      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/v1/activities') && r.request().method() === 'POST' && r.status() === 201),
        page.getByRole('button', { name: 'Save & Calculate Emissions' }).click(),
      ]);
      await expect(page.getByText(/Saved & calculated:/i)).toBeVisible();

      // Ensure reporting period is 2026-05 and generate recommendations
      await page.getByLabel('Reporting period').fill('2026-05');
      await page.locator('#app-sidebar').getByRole('link', { name: 'Recommendations' }).click();
      await expect(page.getByRole('heading', { name: 'Balanced Decarbonization Recommendations' })).toBeVisible();

      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/v1/recommendations/generate') && r.status() === 200),
        page.getByRole('button', { name: /Re-evaluate/i }).click(),
      ]);

      await expect(page.getByText('Total CO₂e Cut')).toBeVisible();

      // Test optimization failure -> Retry submits fresh valid request and recovers cleanly
      let failOnce = true;
      await page.route('**/api/v1/recommendations/optimize', async (route) => {
        if (failOnce) {
          failOnce = false;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Calculation service unavailable. Start the Python service on port 8000.' }),
          });
          return;
        }
        await route.continue();
      });

      const paybackInput = page.locator('input[placeholder="None"]');
      await paybackInput.fill('36');
      await expect(page.getByRole('alert')).toContainText(/Calculation service unavailable/i);
      await expect(page.getByText('Total CO₂e Cut')).toHaveCount(0);

      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/v1/recommendations/optimize') && r.status() === 200),
        page.getByRole('button', { name: /^Retry$/i }).click(),
      ]);
      await expect(page.getByText('Total CO₂e Cut')).toBeVisible();

      // Invalid payback constraint surfaces validation error and avoids sending doomed optimization call
      await paybackInput.fill('0');
      await expect(page.getByRole('alert')).toContainText(/Enter a positive payback cap/i);
      await paybackInput.fill('48');
      await expect(page.getByText('Total CO₂e Cut')).toBeVisible();

      // Verify Pareto Frontier chart SVG & dots render in authenticated mode
      const recSvg = page.locator('svg.recharts-surface').first();
      await expect(recSvg).toBeVisible();
      const recBox = await recSvg.boundingBox();
      expect(recBox.width).toBeGreaterThan(100);
      expect(recBox.height).toBeGreaterThan(100);
      await expect(page.locator('path.recharts-line-curve')).toHaveCount(1);
      expect(await page.locator('svg.recharts-surface circle').count()).toBeGreaterThanOrEqual(1);

      // Verify What-If Simulator BarChart SVG renders in authenticated mode
      await page.locator('#app-sidebar').getByRole('link', { name: 'What-if Simulator' }).click();
      await expect(page.getByRole('heading', { name: 'What-If Decarbonization Simulator' })).toBeVisible();
      await expect(page.getByText('Projected Footprint Cut')).toBeVisible();
      const simSvg = page.locator('svg.recharts-surface').first();
      await expect(simSvg).toBeVisible();
      const simBox = await simSvg.boundingBox();
      expect(simBox.width).toBeGreaterThan(100);
      expect(simBox.height).toBeGreaterThan(100);
      await expect(page.locator('path.recharts-rectangle')).toHaveCount(2);

      // Generate Supplier Carbon Passport for 2026-05 and verify PDF download succeeds cleanly
      await page.locator('#app-sidebar').getByRole('link', { name: 'Reports' }).click();
      await expect(page.getByRole('heading', { name: 'Supplier Carbon Passport', exact: true })).toBeVisible();

      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/v1/reports/generate') && r.status() === 201),
        page.getByRole('button', { name: /Generate Passport \(2026-05\)/i }).click(),
      ]);

      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: /Download PDF/i }).click(),
      ]);
      const downloadedPath = await download.path();
      const header = fs.readFileSync(downloadedPath).subarray(0, 5).toString('latin1');
      expect(header).toBe('%PDF-');

      // Create 30-day Share Link and compare formatted expiry between Reports page and public Passport page
      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/share') && r.request().method() === 'POST' && r.status() === 201),
        page.getByRole('button', { name: /Create 30-day Share Link/i }).click(),
      ]);

      const expiryText = await page.locator('text=/Expires /').first().innerText();
      const formattedExpiry = expiryText.replace(/^Expires\s+/, '').trim();
      const shareHref = await page.getByRole('link', { name: 'Open Link' }).getAttribute('href');

      const buyerPage = await browser.newPage({ baseURL: stack.baseUrl });
      try {
        await buyerPage.goto(new URL(shareHref).pathname);
        await expect(buyerPage.getByText(`Link expires: ${formattedExpiry}`)).toBeVisible();
      } finally {
        await buyerPage.close();
      }
    } finally {
      await context.close();
      await stack.stop();
    }
  });
});
