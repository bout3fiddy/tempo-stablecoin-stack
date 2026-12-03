import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

const port = Number(process.env.UI_PORT ?? 4400)
const desktop = { width: 1440, height: 900 }

// Tags: @visual (pixel baselines, Chromium only), @webauthn (CDP virtual authenticator,
// Chromium only), @layout (geometry checks, every viewport). Untagged tests are behaviour and
// run on every desktop and phone engine.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0, // A flaky UI test is a bug in the UI or the test, never retried away.
  workers: process.env.CI ? 2 : '50%',
  timeout: 30_000,
  reporter: [['list'], ['html', { open: 'never', outputFolder: `playwright-report/${port}` }]],
  outputDir: `test-results/${port}`, // Per port: parallel runs never wipe each other's traces.
  snapshotPathTemplate: '{testDir}/__screenshots__/{platform}/{projectName}/{arg}{ext}',
  expect: {
    timeout: 7_000,
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', scale: 'css', maxDiffPixels: 0 },
  },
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
    command: 'node --import tsx web/tests/ui/server.ts',
    cwd: fileURLToPath(new URL('../../..', import.meta.url)),
    url: `http://localhost:${port}/api/deployment`,
    env: { UI_PORT: String(port) },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: desktop } },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'], viewport: desktop },
      grepInvert: /@visual|@webauthn/,
    },

    // Firefox Nightly 1572 cannot start on this macOS host ("Could not find profile folder");
    // opt in with UI_FIREFOX=1 where it runs.
    ...(process.env.UI_FIREFOX
      ? [
          {
            name: 'firefox',
            use: { ...devices['Desktop Firefox'], viewport: desktop },
            grepInvert: /@visual|@webauthn/,
          },
        ]
      : []),
    { name: 'phone-chromium', use: { ...devices['Pixel 7'] } },
    { name: 'phone-webkit', use: { ...devices['iPhone 14'] }, grepInvert: /@visual|@webauthn/ },
    {
      name: 'tablet',
      use: { ...devices['Desktop Chrome'], viewport: { width: 768, height: 1024 } },
      grep: /@layout|@visual/,
    },
    {
      name: 'laptop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1024, height: 768 } },
      grep: /@layout|@visual/,
    },
  ],
})
