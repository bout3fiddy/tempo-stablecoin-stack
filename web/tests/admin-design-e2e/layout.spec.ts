// Reflow and touch: every panel, drill-down and holder view of each report state, in both themes,
// on every project (down to 320 CSS pixels): no horizontal page scroll or layout glitch (the
// wallet suite's checks), every tab reachable without scrolling sideways, and 44px targets.
import { expect, test, type Page } from '@playwright/test'
import { elidedHex, layoutIssues } from '../ui/fixtures'
import {
  expectTheme,
  openDashboard,
  smallTargets,
  tab,
  watchProblems,
  type Query,
  type Theme,
} from './journey'

const states: [label: string, query: Query][] = [
  ['the backed operator report', { audience: 'operator' }],
  ['a read-only shortfall', { audience: 'public', report: 'shortfall', live: 'strained' }],
  ['an unavailable report', { audience: 'operator', report: 'unavailable', live: 'strained' }],
]

/** Layout glitches, less long values that end in an ellipsis by design (as the wallet's suite). */
const glitches = async (page: Page) =>
  (await layoutIssues(page)).filter((issue) => !elidedHex.test(issue))

async function expectSound(page: Page, where: string) {
  expect(await glitches(page), `layout: ${where}`).toEqual([])
  expect(await smallTargets(page), `targets under 44px: ${where}`).toEqual([])
}

for (const theme of ['light', 'dark'] as Theme[])
  for (const [label, query] of states)
    test(`${label} reflows without glitches in the ${theme} theme`, async ({ page }) => {
      const problems = await watchProblems(page)
      await page.emulateMedia({ colorScheme: theme })
      await openDashboard(page, query)
      await expectTheme(page, theme)
      const width = page.viewportSize()!.width

      // Every tab is on screen at rest: phones wrap the tab row instead of scrolling it.
      for (const box of await page
        .getByRole('tab')
        .evaluateAll((list) => list.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))) {
        expect(box.left).toBeGreaterThanOrEqual(0)
        expect(box.right).toBeLessThanOrEqual(width)
      }

      for (const name of await page.getByRole('tab').allTextContents()) {
        await tab(page, name).click()
        await expectSound(page, `${name} tab`)
      }

      if (query.report === 'unavailable') {
        await expect(page.getByRole('tab')).toHaveText(['Overview', 'Fee AMM'])
        problems.expectNone()
        return
      }

      // Every balance sheet drill-down open at once: long hashes and IDs wrap inside the page.
      await tab(page, 'Balance sheet').click()

      for (const summary of await page.locator('.line > summary').all()) await summary.click()

      await expectSound(page, 'open drill-downs')

      // One holder's history, then the holder directory.
      await tab(page, 'Holders').click()
      await page
        .getByRole('link', { name: /^Holder history for / })
        .first()
        .click()
      await expect(page.locator('.history-row').first()).toBeVisible()
      await expectSound(page, 'holder history')
      await page.getByRole('link', { name: 'All holders', exact: true }).click()
      await page.getByRole('link', { name: 'Browse all holders', exact: true }).click()
      await expect(page.locator('[data-directory-wallet]').first()).toBeVisible()
      await expectSound(page, 'holder directory')
      problems.expectNone()
    })

test('the sign-in page reflows and keeps 44px controls', async ({ page }) => {
  const problems = await watchProblems(page)
  await page.goto('/operator')
  await expect(page.getByLabel('Operator credential')).toBeVisible()
  expect(await glitches(page)).toEqual([])
  expect(await smallTargets(page)).toEqual([])
  problems.expectNone()
})
