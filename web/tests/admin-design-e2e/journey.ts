// Shared steps for the admin design suite. Pages come from server.ts; layout, contrast and focus
// checks reuse the wallet suite's (web/tests/ui/fixtures.ts) so both surfaces meet one bar.
import { expect, type Page } from '@playwright/test'

export type Theme = 'light' | 'dark'
export type Query = {
  audience?: 'operator' | 'public' | 'demo'
  report?: 'backed' | 'shortfall' | 'unavailable'
  live?: 'healthy' | 'strained'
}

export const themeKey = 'demousd:theme:v1'

/** The canvas tokens the dashboard shares with the wallet (web/design/tokens.css): ivory
 *  #fffff0 and light graphite #1e2023. */
export const canvas: Record<Theme, string> = {
  light: 'rgb(255, 255, 240)',
  dark: 'rgb(30, 32, 35)',
}

/** Tab names in rail order, with the panel each selects. */
export const panels = [
  ['Overview', 'overview'],
  ['Balance sheet', 'sheet'],
  ['Holders', 'holders'],
  ['Fee AMM', 'fee-amm'],
] as const

export const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })

/** The switch, also while it sits in the closed phone menu (open it with openMenu to use it). */
export const themeSwitch = (page: Page) =>
  page.getByRole('switch', { name: 'Dark mode', exact: true, includeHidden: true })

/**
 * Phones keep the account controls (Sign out, the switch) in the header's menu, as the wallet
 * does: open it if it is closed and wait for it to settle. Wide layouts have no menu button.
 */
export async function openMenu(page: Page) {
  const toggle = page.getByRole('button', { name: 'Menu', exact: true })

  if (!(await toggle.isVisible()) || (await toggle.getAttribute('aria-expanded')) === 'true')
    return

  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.waitForFunction(
    () => !document.querySelector('.sidebar-menu')?.getAnimations().length,
  )
}

/**
 * Collects uncaught errors, console errors and CSP violations for the page's lifetime. The CSP
 * forbids inline style and script, so any violation means the design leaned on one. `expected`
 * names console errors a test provokes on purpose (a refused request logs its status).
 */
export async function watchProblems(page: Page, expected: RegExp[] = []) {
  const problems: string[] = []
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  page.on('console', (message) => {
    const text = message.text()

    if (message.type() === 'error' && !expected.some((pattern) => pattern.test(text)))
      problems.push(`console: ${text}`)
  })
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`)
    })
  })
  return {
    expectNone() {
      expect(problems, 'no errors or CSP violations').toEqual([])
    },
  }
}

/** Opens a dashboard variant and waits until the tab script has chosen a panel. */
export async function openDashboard(page: Page, query: Query = {}, hash = '') {
  const params = new URLSearchParams(Object.entries(query))
  const response = await page.goto(`/admin?${params}${hash}`)
  expect(response?.status()).toBe(200)
  await expect(page.locator('html')).toHaveClass(/tabs-ready/)
  await expect(page.getByRole('heading', { name: 'Issuer balance sheet' })).toBeVisible()
}

/**
 * A public dashboard (read-only or demo) as served: exactly one `Sign out` link straight to the
 * landing page, visible on screen, and no sign-in link, operator route or form. Then follows it.
 */
export async function expectPublicExit(page: Page, query: Query) {
  const params = new URLSearchParams(Object.entries(query))
  const source = await (await page.request.get(`/admin?${params}`)).text()
  expect(source.match(/<a [^>]*href="\/"[^>]*>(?:<svg[^]*?<\/svg>)?Sign out<\/a>/g)).toHaveLength(1)
  expect(source.match(/href="\/"/g)).toHaveLength(1)
  expect(source).not.toMatch(/Operator sign in|\/operator|<form\b/)

  await openDashboard(page, query)
  await openMenu(page)
  const exit = page.getByRole('link', { name: 'Sign out', exact: true })
  await expect(exit).toHaveCount(1)
  await expect(exit).toHaveAttribute('href', '/')
  await expect(exit).toBeInViewport()
  await expect(page.getByRole('link', { name: /sign in/i })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /sign out/i })).toHaveCount(0)

  await exit.click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { name: 'Landing fixture' })).toBeVisible()
}

export async function selectPanel(page: Page, name: string, id: string) {
  await tab(page, name).click()
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator(`#${id}`)).toBeVisible()
}

export async function expectTheme(page: Page, theme: Theme) {
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-theme', theme)
  await expect(root).toHaveCSS('background-color', canvas[theme])
  await expect(themeSwitch(page)).toHaveAttribute('aria-checked', String(theme === 'dark'))

  for (const meta of await page.locator('meta[name="theme-color"]').all())
    await expect(meta).toHaveAttribute('content', canvas[theme])
}

export const stored = (page: Page) => page.evaluate((key) => localStorage.getItem(key), themeKey)

/**
 * Controls a finger or pointer must hit, measured at rest: each at least 44 by 44 CSS pixels.
 * Inline links inside running text are exempt (WCAG 2.5.5's inline exception). The sidebar is
 * the wallet's and follows its rule: 44px on phone layouts and coarse pointers, and with a fine
 * pointer on a wide layout at least 24px (WCAG 2.5.8).
 */
export async function smallTargets(page: Page) {
  return page.evaluate(() => {
    const touch = matchMedia('(max-width: 54rem), (pointer: coarse)').matches
    const selector = [
      '[role="tab"]',
      'button',
      '.line > summary',
      '.holder-pager a',
      '[data-holder-directory] > a',
      '[data-source-pages] > a',
      '.sidebar-foot a',
      '.ranked-name a',
      '#top-up-message a',
      'input',
      'select',
    ].join(', ')
    return [...document.querySelectorAll<HTMLElement>(selector)]
      .filter((el) => el.checkVisibility({ visibilityProperty: true }))
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ el, r }) => {
        const least = touch || !el.closest('.sidebar') ? 44 : 24
        return r.width > 0 && (r.width < least || r.height < least)
      })
      .map(({ el, r }) => {
        const name = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 30)
        const size = `${Math.round(r.width)}x${Math.round(r.height)}`
        return `${el.tagName.toLowerCase()} "${name}" ${size}`
      })
  })
}
