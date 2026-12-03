// Wallet redesign journeys: rendered dark and light screens for review, the receipt sheet, the
// workstation control rules, and cancel or leave paths that must write nothing.
//
// Usage, from web/: npx playwright test -c tests/design-e2e/playwright.config.ts
// Renders land in test-results/design-e2e/<port>/ (one PNG per screen, theme and project) and are
// attached to the HTML report in playwright-report/design-e2e/<port>/. Nothing here is a pixel
// baseline: a person looks at the renders; the assertions check behaviour and geometry.
import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

const port = Number(process.env.DESIGN_PORT ?? 4420)
const desktop = { width: 1440, height: 900 }

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0, // A flaky journey is a bug in the UI or the test, never retried away.
  workers: process.env.CI ? 2 : '50%',
  timeout: 45_000,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: `playwright-report/design-e2e/${port}` }],
  ],
  outputDir: `test-results/design-e2e/${port}`,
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

  // The same production bundle over the preview mock as web/tests/ui, on its own port.
  webServer: {
    command: 'node --import tsx web/tests/ui/server.ts',
    cwd: fileURLToPath(new URL('../../..', import.meta.url)),
    url: `http://localhost:${port}/api/deployment`,
    env: { UI_PORT: String(port) },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },

  // @render checks each engine in both themes; review artifacts are separate per project.
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: desktop } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    {
      name: 'desktop-webkit',
      use: { ...devices['Desktop Safari'], viewport: desktop },
    },
    { name: 'phone-webkit', use: { ...devices['iPhone 14'] } },
  ],
})
