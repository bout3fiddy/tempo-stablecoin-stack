// The dashboard shares the wallet's appearance preference (web/design/theme.ts): the validated
// choice stored under demousd:theme:v1, else the system preference. The stored theme paints
// before the body exists, the switch keeps focus and writes the same key, refused storage still
// works for the page, and every panel keeps WCAG AA contrast in both themes.
import { expect, test } from '@playwright/test'
import { accessibilityViolations } from '../ui/fixtures'
import {
  canvas,
  expectTheme,
  openDashboard,
  openMenu,
  panels,
  selectPanel,
  stored,
  themeKey,
  themeSwitch,
  watchProblems,
  type Theme,
} from './journey'

test('follows the system live until a choice is made, then keeps the choice', async ({ page }) => {
  const problems = await watchProblems(page)
  await page.emulateMedia({ colorScheme: 'dark' })
  await openDashboard(page)
  await expectTheme(page, 'dark')

  await page.emulateMedia({ colorScheme: 'light' })
  await expectTheme(page, 'light')
  expect(await stored(page)).toBeNull()

  // From the keyboard: the switch flips, keeps focus and stores the wallet's key. On phones it
  // sits in the header's menu, which stays open after the flip (a setting, not a destination).
  await openMenu(page)
  await themeSwitch(page).focus()
  await page.keyboard.press('Space')
  await expectTheme(page, 'dark')
  await expect(themeSwitch(page)).toBeFocused()
  await expect(themeSwitch(page)).toBeVisible()
  expect(await stored(page)).toBe('dark')

  // The system no longer decides, now or after a reload.
  await page.emulateMedia({ colorScheme: 'light' })
  await expectTheme(page, 'dark')
  await page.reload()
  await expectTheme(page, 'dark')
  problems.expectNone()
})

test('a choice made in the wallet paints before the dashboard body exists', async ({ page }) => {
  const problems = await watchProblems(page)
  await page.emulateMedia({ colorScheme: 'light' })

  // The wallet's switch stored dark on this origin. Record the canvas the moment <body> appears:
  // anything else would paint a light frame first.
  await page.addInitScript((key) => {
    if (location.protocol === 'http:') localStorage.setItem(key, 'dark')

    const record = () => {
      if (!document.body) return false

      const state = window as unknown as { firstCanvas?: string }
      state.firstCanvas = getComputedStyle(document.documentElement).backgroundColor
      return true
    }
    const watch = new MutationObserver(() => record() && watch.disconnect())
    watch.observe(document, { childList: true, subtree: true })
  }, themeKey)
  await openDashboard(page)

  expect(await page.evaluate(() => (window as { firstCanvas?: string }).firstCanvas)).toBe(
    canvas.dark,
  )
  await expectTheme(page, 'dark')

  // Flipping here is the wallet's choice too: the same key and value.
  await openMenu(page)
  await themeSwitch(page).click()
  await expectTheme(page, 'light')
  expect(await stored(page)).toBe('light')
  problems.expectNone()
})

test('the sign-in page honours the stored choice', async ({ page }) => {
  const problems = await watchProblems(page)
  await page.emulateMedia({ colorScheme: 'light' })
  await page.addInitScript((key) => {
    if (location.protocol === 'http:') localStorage.setItem(key, 'dark')
  }, themeKey)
  await page.goto('/operator')
  await expect(page.getByRole('heading', { name: 'Operator sign in' })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('html')).toHaveCSS('background-color', canvas.dark)
  expect(await accessibilityViolations(page)).toEqual([])
  problems.expectNone()
})

test('an unknown stored value is ignored and the system decides', async ({ page }) => {
  const problems = await watchProblems(page)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript((key) => {
    if (location.protocol === 'http:') localStorage.setItem(key, 'purple')
  }, themeKey)
  await openDashboard(page)
  await expectTheme(page, 'dark')
  problems.expectNone()
})

test('refused storage still switches for this page, without errors', async ({ page }) => {
  const problems = await watchProblems(page)
  await page.emulateMedia({ colorScheme: 'light' })
  await page.addInitScript(() => {
    const refuse = () => {
      throw new DOMException('Storage blocked.', 'SecurityError')
    }
    Storage.prototype.getItem = refuse
    Storage.prototype.setItem = refuse
  })
  await openDashboard(page)
  await expectTheme(page, 'light')
  await openMenu(page)
  await themeSwitch(page).click()
  await expectTheme(page, 'dark')
  problems.expectNone()
})

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`every panel meets WCAG AA in the ${theme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme })
    await openDashboard(page, { audience: 'public', report: 'shortfall', live: 'strained' })
    await expectTheme(page, theme)

    for (const [name, id] of panels) {
      await selectPanel(page, name, id)
      expect(await accessibilityViolations(page), `${name}, ${theme}`).toEqual([])
    }

    await page.getByRole('tab', { name: 'Balance sheet', exact: true }).click()

    for (const summary of await page.locator('.line > summary').all()) await summary.click()

    expect(await accessibilityViolations(page), `open drill-downs, ${theme}`).toEqual([])
  })
}
