// The admin dashboard's design journeys: navigation, themes, reflow and the management panels,
// in real browsers against this checkout's documents (server.ts) with the production CSP. No
// ledger, chain, signer or funds are involved. From the repository root:
//
//   npx playwright test -c web/tests/admin-design-e2e/playwright.config.ts
//
// Screens for review are attached to each `presentation` test in the HTML report
// (web/tests/admin-design-e2e/playwright-report/<port>); they are not pixel baselines.
import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

const port = Number(process.env.ADMIN_DESIGN_PORT ?? 4410)
const desktop = { width: 1440, height: 900 }

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0, // A flaky journey is a bug in the page or the test, never retried away.
  workers: process.env.CI ? 2 : '50%',
  timeout: 30_000,
  reporter: [['list'], ['html', { open: 'never', outputFolder: `playwright-report/${port}` }]],
  outputDir: `test-results/${port}`,
  expect: { timeout: 7_000 },
  use: {
    baseURL: `http://localhost:${port}`,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node --import tsx web/tests/admin-design-e2e/server.ts',
    cwd: fileURLToPath(new URL('../../..', import.meta.url)),
    url: `http://localhost:${port}/admin/page.css`,
    env: { ADMIN_DESIGN_PORT: String(port) },
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: desktop } },
    { name: 'desktop-webkit', use: { ...devices['Desktop Safari'], viewport: desktop } },
    {
      name: 'laptop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1024, height: 768 } },
    },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    { name: 'phone-webkit', use: { ...devices['iPhone 14'] } },

    // WCAG 1.4.10 reflow: 320 CSS pixels wide.
    {
      name: 'narrow',
      use: { ...devices['Desktop Chrome'], viewport: { width: 320, height: 720 }, hasTouch: true },
    },
  ],
})
