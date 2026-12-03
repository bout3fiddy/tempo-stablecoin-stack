// Tabs, deep links and keyboard operation of the operator and read-only dashboards. Each variant
// renders on its own, without the demo's top-up panel or script.
import { expect, test } from '@playwright/test'
import { focusIndicatorIssues } from '../ui/fixtures'
import { expectPublicExit, openDashboard, openMenu, panels, tab, watchProblems } from './journey'

const tabNames = panels.map(([name]) => name)

test('the operator dashboard renders alone: its tabs, sign out and no top-ups', async ({
  page,
}) => {
  const problems = await watchProblems(page)
  const scripts: string[] = []
  page.on('request', (r) => void (r.resourceType() === 'script' && scripts.push(r.url())))
  await openDashboard(page, { audience: 'operator' })

  await expect(page.getByRole('tab')).toHaveText(tabNames)
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.sidebar .brand')).toContainText('Operator')
  await openMenu(page)
  await expect(page.getByRole('button', { name: 'Sign out operator' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Sign out', exact: true })).toHaveCount(0)
  await expect(page.locator('#top-ups, [data-target]')).toHaveCount(0)
  expect(scripts.some((url) => url.includes('top-ups'))).toBe(false)
  problems.expectNone()
})

test("the operator's sign out still revokes the session before leaving", async ({ page }) => {
  const problems = await watchProblems(page)
  const revocations: string[] = []
  await page.route('**/api/operator/logout', async (route) => {
    revocations.push(`${route.request().method()} ${route.request().postData()}`)
    await route.fulfill({ status: 204 })
  })
  await openDashboard(page, { audience: 'operator' })

  await openMenu(page)
  await page.getByRole('button', { name: 'Sign out operator' }).click()
  await expect(page).toHaveURL(/\/operator$/)
  expect(revocations).toEqual(['POST {}'])
  problems.expectNone()
})

test('the read-only dashboard renders alone: one Sign out link home, no sign-in or form', async ({
  page,
}) => {
  const problems = await watchProblems(page)
  await openDashboard(page, { audience: 'public' })

  await expect(page.getByRole('tab')).toHaveText(tabNames)
  await expect(page.locator('.sidebar .brand')).toContainText('Read-only demo')
  await expect(page.locator('#top-ups')).toHaveCount(0)
  await expectPublicExit(page, { audience: 'public' })
  problems.expectNone()
})

test('arrow, Home and End keys move between tabs; one panel shows at a time', async ({ page }) => {
  const problems = await watchProblems(page)
  await openDashboard(page)
  const visiblePanels = () =>
    page
      .locator('[data-panel]')
      .evaluateAll((list) =>
        list.filter((p) => (p as HTMLElement).checkVisibility()).map((p) => p.id),
      )

  await tab(page, 'Overview').focus()
  const steps: [key: string, name: string, id: string][] = [
    ['ArrowRight', 'Balance sheet', 'sheet'],
    ['ArrowDown', 'Holders', 'holders'],
    ['End', 'Fee AMM', 'fee-amm'],
    ['ArrowRight', 'Overview', 'overview'],
    ['ArrowLeft', 'Fee AMM', 'fee-amm'],
    ['Home', 'Overview', 'overview'],
  ]

  for (const [key, name, id] of steps) {
    await page.keyboard.press(key)
    await expect(tab(page, name)).toBeFocused()
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(new RegExp(`#${id}$`))
    expect(await visiblePanels()).toEqual([id])

    // Roving focus: only the selected tab is in the Tab order.
    await expect(page.locator('[role="tab"][tabindex="0"]')).toHaveCount(1)
  }

  // The selected tab is the wallet's selected navigation item: a flat highlight with bold ink,
  // so it is distinct from the rest not by colour alone but by weight.
  const look = (name: string) =>
    tab(page, name).evaluate((el) => {
      const style = getComputedStyle(el)
      return { weight: Number(style.fontWeight), fill: style.backgroundColor }
    })
  const other = await look('Holders')
  expect(other.weight).toBeLessThan(700)

  // The highlight fades in (a colour transition): read it once it has settled.
  await expect
    .poll(async () => {
      const selected = await look('Overview')
      return selected.weight >= 700 && selected.fill !== other.fill
    })
    .toBe(true)
  problems.expectNone()
})

test('deep links open their panel and drill-down; holder history returns to the list', async ({
  page,
}) => {
  const problems = await watchProblems(page)
  await openDashboard(page, {}, '#line-supply')

  await expect(tab(page, 'Balance sheet')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#line-supply')).toHaveAttribute('open', '')
  await expect(page.getByText('Finalized supply', { exact: true })).toBeVisible()

  // A holder's history loads into the Holders panel and its back link returns to the index.
  await tab(page, 'Holders').click()
  const first = page.locator('[data-holders="user"] li').first()
  await first.getByRole('link', { name: /^Holder history for / }).click()
  await expect(page.locator('#holder-title')).toBeFocused()
  await expect(page.getByRole('heading', { name: 'Token history' })).toBeVisible()
  await expect(page.locator('.history-row').first()).toBeVisible()
  await page.getByRole('link', { name: 'All holders', exact: true }).click()
  await expect(page.locator('.holders-index')).toBeVisible()
  await expect(page.locator('[data-holder-view]')).toBeHidden()

  // The directory pages in place and keeps its pager reachable.
  await page.getByRole('link', { name: 'Browse all holders', exact: true }).click()
  await expect(page.locator('#holder-directory-title')).toBeFocused()
  await expect(page.locator('[data-directory-wallet]')).not.toHaveCount(0)
  await expect(page.getByText('End of holders.', { exact: true })).toBeVisible()
  problems.expectNone()
})

test('every keyboard stop shows a visible focus indicator and nothing traps focus', async ({
  page,
}, info) => {
  test.skip(!['desktop', 'narrow'].includes(info.project.name), 'one wide and one narrow walk')
  test.setTimeout(90_000) // Two screenshots per stop.
  await openDashboard(page, { audience: 'public' })
  expect(await focusIndicatorIssues(page, 60)).toEqual([])

  await tab(page, 'Balance sheet').click()
  expect(await focusIndicatorIssues(page, 60)).toEqual([])
})

test('phones fold the account controls into the header menu, as the wallet does', async ({
  page,
}) => {
  const problems = await watchProblems(page)
  await openDashboard(page, { audience: 'operator' })
  const toggle = page.getByRole('button', { name: 'Menu', exact: true })
  const signOut = page.getByRole('button', { name: 'Sign out operator' })
  const wide = page.viewportSize()!.width > 54 * 16

  if (wide) {
    await expect(toggle).toBeHidden()
    await expect(signOut).toBeVisible()
    problems.expectNone()
    return
  }

  // At rest the status and every section tab stay on screen; the account controls are folded.
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('[data-rail-status]')).toBeInViewport()
  await expect(signOut).toBeHidden()

  // Open, flip the theme (the menu stays open), then Escape closes it and returns focus.
  await openMenu(page)
  await expect(signOut).toBeVisible()
  await page.getByRole('switch', { name: 'Dark mode', exact: true }).click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toBeFocused()
  await expect(signOut).toBeHidden()
  problems.expectNone()
})

test('without its script the phone menu stays open and its button hidden', async ({
  browser,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'one engine; the page sets its own phone viewport')
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 390, height: 844 },
  })
  const page = await context.newPage()
  await page.goto('/admin?audience=public')
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeHidden()
  await expect(page.getByRole('link', { name: 'Sign out', exact: true })).toBeVisible()
  await context.close()
})

test('each section is a history entry: Back and Forward step between them', async ({ page }) => {
  const problems = await watchProblems(page)
  await openDashboard(page, { audience: 'public' })
  const before = await page.evaluate(() => history.length)
  const shows = async (name: string, id: string) => {
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator(`#${id}`)).toBeVisible()
    expect(
      await page
        .locator('[data-panel]')
        .evaluateAll((list) => list.filter((p) => (p as HTMLElement).checkVisibility()).length),
    ).toBe(1)
  }

  await tab(page, 'Balance sheet').click()
  await tab(page, 'Holders').click()
  await tab(page, 'Holders').click() // The section on screen again: no new entry.
  expect(await page.evaluate(() => history.length)).toBe(before + 2)
  await expect(page).toHaveURL(/#holders$/)

  await page.goBack()
  await expect(page).toHaveURL(/#sheet$/)
  await shows('Balance sheet', 'sheet')
  await page.goBack()
  await expect(page).toHaveURL(/\/admin\?audience=public$/)
  await shows('Overview', 'overview')
  await page.goForward()
  await shows('Balance sheet', 'sheet')
  problems.expectNone()
})
