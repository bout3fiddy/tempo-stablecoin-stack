// Run: npx playwright test -c web/live-status/playwright.config.ts
// The wallet UI suite's server, browsers and fixtures, scoped to the live-status journeys.
import { defineConfig } from '@playwright/test'
import base from '../tests/ui/playwright.config'

const port = Number(process.env.UI_PORT ?? 4400)

export default defineConfig({
  ...base,
  testDir: '.',
  testMatch: '*.spec.ts',
  reporter: [['list'], ['html', { open: 'never', outputFolder: `playwright-report/${port}` }]],
  outputDir: `test-results/${port}`,
})
