// Light and dark appearance (web/design/theme.ts, ThemeSwitch.tsx, tokens.css): follows the system
// preference live until the user flips the one switch, remembers that choice locally, survives
// unavailable storage, is reachable on every screen and viewport, never reloads or remounts the
// page, and keeps WCAG AA contrast in both themes.
import type { Page } from '@playwright/test'
import { accessibilityViolations, expect, test, type Scenario, type Wallet } from './fixtures'

type Theme = 'light' | 'dark'

const storageKey = 'demousd:theme:v1'
const recipient = '0x8a3f5b1c2d4e6f708192a3b4c5d6e7f8091a2b3c'

// The canvas tokens: ivory #fffff0 and light graphite #1e2023.
const canvas: Record<Theme, string> = { light: 'rgb(255, 255, 240)', dark: 'rgb(30, 32, 35)' }

const themeSwitch = (page: Page) => page.getByRole('switch', { name: 'Dark mode', exact: true })

async function expectTheme(page: Page, theme: Theme) {
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-theme', theme)
  await expect(root).toHaveCSS('background-color', canvas[theme])
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', canvas[theme])
}

const stored = (page: Page) => page.evaluate((key) => localStorage.getItem(key), storageKey)

/** Flip the switch from the keyboard (opening the phone menu first); focus stays on it. */
async function flip(wallet: Wallet, page: Page) {
  if (await page.locator('.app').isVisible()) await wallet.openMenu()

  const control = themeSwitch(page)
  const before = await control.getAttribute('aria-checked')
  await control.focus()
  await page.keyboard.press('Space')
  await expect(control).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true')
  await expect(control).toBeFocused()
}

test.describe('system preference and manual choice', () => {
  test('follows the system live, then a manual choice wins and survives reload', async ({
    wallet,
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await wallet.open('signed-out')
    await expectTheme(page, 'dark')
    await expect(themeSwitch(page)).toHaveAttribute('aria-checked', 'true')

    // Live: no reload, nothing stored while the system decides.
    await page.emulateMedia({ colorScheme: 'light' })
    await expectTheme(page, 'light')
    await expect(themeSwitch(page)).toHaveAttribute('aria-checked', 'false')
    expect(await stored(page)).toBeNull()

    await themeSwitch(page).click()
    await expectTheme(page, 'dark')
    expect(await stored(page)).toBe('dark')

    // The system no longer decides, now or after a reload.
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.emulateMedia({ colorScheme: 'light' })
    await expectTheme(page, 'dark')
    await wallet.reload('landing')
    await expectTheme(page, 'dark')
    await expect(themeSwitch(page)).toHaveAttribute('aria-checked', 'true')

    await themeSwitch(page).click()
    await expectTheme(page, 'light')
    expect(await stored(page)).toBe('light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectTheme(page, 'light')
  })

  test('a stored value that is not a theme is ignored', async ({ wallet, page }) => {
    await page.addInitScript((key) => localStorage.setItem(key, 'purple'), storageKey)
    await page.emulateMedia({ colorScheme: 'light' })
    await wallet.open('signed-out')
    await expectTheme(page, 'light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectTheme(page, 'dark')
  })

  test('without storage the switch still works for the page, then the system decides', async ({
    wallet,
    page,
  }) => {

    // Blocked site data: reading and writing the theme throw (the page must not).
    await page.addInitScript((key) => {
      const { getItem, setItem } = Storage.prototype
      Storage.prototype.getItem = function (name: string) {
        if (name === key) throw new DOMException('Storage blocked.', 'SecurityError')

        return getItem.call(this, name)
      }
      Storage.prototype.setItem = function (name: string, value: string) {
        if (name === key) throw new DOMException('Storage full.', 'QuotaExceededError')

        setItem.call(this, name, value)
      }
    }, storageKey)
    await page.emulateMedia({ colorScheme: 'light' })
    await wallet.open('signed-out')
    await expectTheme(page, 'light')

    await themeSwitch(page).click()
    await expectTheme(page, 'dark')
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.emulateMedia({ colorScheme: 'light' })
    await expectTheme(page, 'dark')

    await wallet.reload('landing')
    await expectTheme(page, 'light')
  })
})

test.describe('the switch', () => {
  const screens: [string, (w: Wallet) => Promise<void>][] = [
    ['signed out', (w) => w.open('signed-out')],
    ['signed in', (w) => w.open('funded')],
    ['on /redeem', (w) => w.open('funded', { path: '/redeem', ready: 'shell' })],
  ]

  for (const [name, open] of screens)
    test(`is one labelled, keyboard-operable control ${name}`, async ({ wallet, page }) => {
      await page.emulateMedia({ colorScheme: 'light' })
      await open(wallet)

      if (name !== 'signed out') await wallet.openMenu()

      const control = themeSwitch(page)
      await expect(control).toHaveCount(1)
      await expect(control).toBeVisible()
      await expect(control).toBeInViewport()
      await expect(control).toHaveText('Dark mode')
      const box = (await control.boundingBox())!
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24)

      await flip(wallet, page)
      await expectTheme(page, 'dark')
      await control.press('Enter')
      await expectTheme(page, 'light')
      await expect(control).toBeFocused()

      // Phones: the menu holding it stays open (a setting, not a destination).
      const menu = wallet.button('Menu')

      if (await menu.isVisible()) await expect(menu).toHaveAttribute('aria-expanded', 'true')
    })

  test('a theme change keeps the open form, its draft and focus, without a reload', async ({
    wallet,
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await wallet.open('funded')
    await wallet.go('Send')
    const amount = page.locator('#amount')
    const target = page.locator('#target')
    await amount.fill('2.5')
    await target.fill(recipient)
    await page.evaluate(() => {
      const w = window as unknown as { themeProbe?: Element | null }
      w.themeProbe = document.querySelector('#amount')
    })
    const sameDocument = () =>
      page.evaluate(() => {
        const w = window as unknown as { themeProbe?: Element | null }
        return !!w.themeProbe && w.themeProbe === document.querySelector('#amount')
      })

    // The system flips while the user types: focus and draft stay in the field.
    await amount.focus()
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectTheme(page, 'dark')
    await expect(amount).toBeFocused()

    await flip(wallet, page)
    await expectTheme(page, 'light')

    await expect(amount).toHaveValue('2.5')
    await expect(target).toHaveValue(recipient)
    await expect(page.getByRole('heading', { name: 'Send demoUSD', exact: true })).toBeVisible()
    expect(await sameDocument(), 'same document and the same, unmounted-never input').toBe(true)
  })
})

test.describe('contrast', () => {
  const scenarios: Scenario[] = ['signed-out', 'funded', 'send-failed', 'redeem-payout-pending']

  for (const theme of ['light', 'dark'] as const) {
    test(`text meets WCAG AA in ${theme} (axe color-contrast)`, async ({ wallet, page }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })

      for (const scenario of scenarios) {
        await wallet.open(scenario)
        await expectTheme(page, theme)
        const violations: string[] = await accessibilityViolations(page)
        const findings = violations.filter((v) => v.startsWith('color-contrast'))
        expect(findings, scenario).toEqual([])
      }
    })

    test(`fields, focus and the switch keep 3:1 boundaries in ${theme}`, async ({
      wallet,
      page,
    }) => {

      // Reduced motion: colours are measured at rest, not mid-transition.
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await wallet.open('funded')
      await wallet.go('Send')

      // The field is focused on the page itself: an open phone menu makes the page inert. The
      // switch is measured from its computed colours, folded into the menu or not.
      await page.locator('#amount').focus()
      await expect(page.locator('#amount')).toBeFocused()

      // The switch is on exactly when the dark theme shows (folded into the closed menu on phones).
      await expect(page.locator('[role="switch"]')).toHaveAttribute(
        'aria-checked',
        String(theme === 'dark'),
      )
      const ratios = await page.evaluate(measureBoundaries)

      for (const [name, ratio] of Object.entries(ratios))
        expect(ratio, `${theme}: ${name}`).toBeGreaterThanOrEqual(3)
    })
  }
})

/**
 * Runs in the page. Contrast ratios (WCAG 2.2) of the meaningful non-text boundaries: the field
 * border against its fill and the card, the focused field's ring against the card, and the
 * switch (its square track's edge against what it sits on, and the knob against the track's
 * fill, off and on). The track is the button's ::after and the knob its ::before.
 */
function measureBoundaries(): Record<string, number> {
  type Rgba = [number, number, number, number]

  // The first rgb()/rgba() in a computed value (box-shadow lists put the colour first).
  const parse = (value: string): Rgba => {
    const colour = /rgba?\(([^)]*)\)/.exec(value)?.[1] ?? ''
    const [r = 0, g = 0, b = 0, a = 1] = (colour.match(/[\d.]+/g) ?? []).map(Number)
    return [r, g, b, a]
  }
  const over = (top: Rgba, under: Rgba): Rgba => [
    top[0] * top[3] + under[0] * (1 - top[3]),
    top[1] * top[3] + under[1] * (1 - top[3]),
    top[2] * top[3] + under[2] * (1 - top[3]),
    1,
  ]

  // The opaque colour behind an element: its ancestors' backgrounds composited bottom-up.
  const backdrop = (el: Element): Rgba => {
    const layers: Rgba[] = []

    for (let node: Element | null = el; node; node = node.parentElement)
      layers.push(parse(getComputedStyle(node).backgroundColor))

    return layers.reduceRight<Rgba>((under, top) => over(top, under), [255, 255, 255, 1])
  }
  const luminance = ([r, g, b]: Rgba) => {
    const [x, y, z] = [r, g, b].map((c) => {
      const s = c / 255
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!
  }
  const ratio = (a: Rgba, b: Rgba) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p)
    return (hi! + 0.05) / (lo! + 0.05)
  }

  // The bordered well is the .control around each input; #amount has focus, #target is idle.
  const well = (selector: string) => {
    const box = document.querySelector(selector)?.closest('.control')

    if (!box?.parentElement) throw new Error(`no .control around ${selector}`)

    const style = getComputedStyle(box)
    const around = backdrop(box.parentElement)
    return { style, around, fill: over(parse(style.backgroundColor), around) }
  }
  const idle = well('#target')
  const focused = well('#amount')
  const control = document.querySelector('[role="switch"]')!
  const track = getComputedStyle(control, '::after')
  const behind = backdrop(control)
  const trackFill = over(parse(track.backgroundColor), behind)
  const knob = over(parse(getComputedStyle(control, '::before').backgroundColor), trackFill)
  const on = control.getAttribute('aria-checked') === 'true'
  const edge = over(parse(track.borderTopColor), behind)
  return {
    'field border vs its fill': ratio(parse(idle.style.borderTopColor), idle.fill),
    'field border vs card': ratio(parse(idle.style.borderTopColor), idle.around),
    'focused field border vs card': ratio(parse(focused.style.borderTopColor), focused.around),
    'focus ring vs card': ratio(parse(focused.style.outlineColor), focused.around),
    [`switch edge (${on ? 'on' : 'off'}) vs backdrop`]: ratio(edge, behind),
    [`switch knob vs track (${on ? 'on' : 'off'})`]: ratio(knob, trackFill),
  }
}
