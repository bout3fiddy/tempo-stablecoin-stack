// Run: npx playwright test -c web/navigation/playwright.config.ts
import { defineConfig } from '@playwright/test'
import wallet from '../tests/ui/playwright.config'

export default defineConfig({
  ...wallet,
  testDir: '.',
  projects: wallet.projects!.filter(({ name }) => name === 'chromium' || name === 'phone-chromium'),
})
