// Accessibility gate for every wallet screen state on the desktop and phone engines: zero axe
// violations, a visible focus indicator at every keyboard stop with no traps (keyboardWalk in
// fixtures.ts), a logical focus order, destinations that are links (Enter follows them, Space
// does not) and move focus into the view they open, Escape behaviour, landmarks and one-h1
// heading outlines, accessible names, live regions that do not repeat each other, status never
// shown by colour alone, text contrast measured from computed colours (including what axe skips:
// placeholders, pseudo-element text and the aria-hidden landing previews), and 3:1 for the marks
// CSS masks draw in theme colours (the notice's information mark and the select chevron).
import type { Page } from '@playwright/test'
import {
  accessibilityViolations,
  expect,
  keyboardWalk,
  paymentPanelScreens,
  tabKey,
  test,
  type Scenario,
  type Wallet,
} from './fixtures'

// Screen states --------------------------------------------------------------------------------
// The same table lives in a11y.spec.ts and visual.spec.ts (Playwright forbids spec files importing
// each other); keep the three in step.

type Open = (wallet: Wallet, epoch?: number) => Promise<void>

const scenarios: Scenario[] = [
  'signed-out',
  'new-wallet',
  'funded',
  'long-history',
  'deposit-pending',
  'deposit-receipt',
  'send-review',
  'send-hold',
  'send-handed-off',
  'send-submitted',
  'send-receipt',
  'send-failed',
  'uncertain',
  'redeem-review',
  'redeem-payout-pending',
  'redeem-paid',
  'redeem-expired',
]

const heading = (w: Wallet, name: string) => w.page.getByRole('heading', { name, exact: true })
const notice = (w: Wallet) => w.page.locator('main > p.notice').first()

async function openForm(w: Wallet, epoch: number | undefined, nav: string, title: string) {
  await w.open('funded', { epoch })
  await w.go(nav)
  await expect(heading(w, title)).toBeVisible()
}

async function rejectInput(w: Wallet, submit: string, error: RegExp, amount: string, to?: string) {
  await w.page.locator('#amount').fill(amount)

  if (to !== undefined) await w.page.locator('#target').fill(to)

  await w.button(submit).click()
  await expect(w.page.getByRole('alert')).toHaveText(error)
}

async function openDetails(w: Wallet, row: 'finalized' | 'failed') {
  await w.tab('Transaction history').click()
  const panel = w.page.getByRole('tabpanel')

  // The newest finalized request rides on its movement row, under its full ID.
  if (row === 'finalized') await panel.locator('.activity-id button').first().click()
  else
    await panel
      .locator('.activity-row', { hasText: 'Failed, not settled' })
      .getByRole('button')
      .click()

  await expect(w.details.locator('.badge')).toHaveText(
    row === 'finalized' ? 'Finalized' : 'Failed, not settled',
  )
}

// A finished payment shows only on its own view (Overview shows work in flight), so those
// scenarios open there.
const viewOf: Partial<Record<Scenario, string>> = {
  'deposit-receipt': '/deposit',
  'send-receipt': '/send',
  'send-failed': '/send',
  'redeem-paid': '/redeem',
  'redeem-expired': '/redeem',
}

const screens: Record<string, Open> = {
  ...paymentPanelScreens,
  ...Object.fromEntries(
    scenarios.map((s): [string, Open] => [
      s,
      async (w, epoch) => {
        await w.open(s, { epoch, path: viewOf[s] ?? '/' })

        if (viewOf[s]) await expect(w.button('Dismiss receipt')).toBeVisible()
      },
    ]),
  ),
  'landing-passkey-cancelled': async (w, epoch) => {
    await w.open('signed-out', { epoch })
    await w.button('Sign in with passkey').click()
    await expect(
      w.page.getByRole('status').filter({ hasText: 'Passkey request not completed.' }),
    ).toBeVisible()
  },
  'landing-unsupported-browser': async (w, epoch) => {
    await w.open('signed-out', { epoch, passkeys: 'unsupported' })
    await expect(w.page.getByRole('alert')).toBeVisible()
    await expect(w.button('Create a wallet')).toBeDisabled()
  },
  'landing-session-expired': async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.control('expire')
    await w.checkStatus()
    await w.ready('landing')
    await expect(
      w.page.getByRole('status').filter({ hasText: 'Session expired. Sign in with your passkey' }),
    ).toBeVisible()
  },
  splash: async (w, epoch) => {

    // The session check never answers, so the boot splash stays up.
    await w.page.route('**/api/identity/session', () => {})
    await w.open('funded', { epoch, ready: 'none' })
    await expect(w.page.locator('main.splash')).toContainText('Checking session…')
  },
  'deployment-mismatch': async (w, epoch) => {
    await w.page.route('**/api/deployment', async (route) => {
      const pin = (await (await route.fetch()).json()) as Record<string, unknown>
      await route.fulfill({ json: { ...pin, maxFeeUnits: '1' } })
    })
    await w.open('funded', { epoch, ready: 'shell' })
    await expect(heading(w, 'Wallet connected.')).toBeVisible()
  },
  'deposit-form': (w, epoch) => openForm(w, epoch, 'Deposit', 'Deposit USD'),
  'deposit-form-error': async (w, epoch) => {
    await openForm(w, epoch, 'Deposit', 'Deposit USD')
    await rejectInput(w, 'Confirm deposit', /\$100/, '250.00')
  },
  'send-form': (w, epoch) => openForm(w, epoch, 'Send', 'Send demoUSD'),
  'send-form-error': async (w, epoch) => {
    await openForm(w, epoch, 'Send', 'Send demoUSD')
    await rejectInput(w, 'Prepare for review', /address/, '1', '0x12')
  },
  'redeem-form': (w, epoch) => openForm(w, epoch, 'Redeem', 'Redeem to USD'),
  'redeem-form-error': async (w, epoch) => {
    await openForm(w, epoch, 'Redeem', 'Redeem to USD')
    await rejectInput(w, 'Prepare for review', /whole cents/, '3.001')
  },
  receive: async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.go('Receive')
    await expect(w.page.getByRole('heading', { level: 1 })).toHaveText('Receive')
  },
  activity: async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.go('Activity')
    await expect(w.page.getByRole('heading', { level: 1 })).toHaveText('Activity')
  },

  // Phones: the header menu open (navigation and account); desktop shows the same overview.
  'menu-open': async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.openMenu()
    await expect(w.nav).toBeVisible()
  },
  'pending-tab-empty': async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.tab('Pending work').click()
    await expect(w.page.getByRole('tabpanel')).toContainText('No pending operations.')
  },
  'history-tab': async (w, epoch) => {
    await w.open('deposit-pending', { epoch })
    await w.tab('Transaction history').click()
    await expect(w.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
  },
  'details-finalized': async (w, epoch) => {
    await w.open('funded', { epoch })
    await openDetails(w, 'finalized')
  },
  'details-failed': async (w, epoch) => {
    await w.open('funded', { epoch })
    await openDetails(w, 'failed')
  },
  outage: async (w, epoch) => {
    await w.open('funded', { epoch })
    w.allowConsole(/status of 503/)
    await w.control('outage', { on: true })
    await w.checkStatus()
    await expect(notice(w)).toContainText('Wallet update unavailable.')
  },
  'sign-cancelled': async (w, epoch) => {
    await w.open('send-review', { epoch })
    await w.button('Sign with passkey').click()
    await expect(notice(w)).toContainText('Verification cancelled. No signature was submitted.')
  },

  // /redeem is the wallet's Redeem view: its own review, burn and a form blocked by other work.
  'redeem-view-review': async (w, epoch) => {
    await w.open('redeem-review', { epoch, path: '/redeem' })
    await expect(w.review).toBeVisible()
  },
  'redeem-view-payout-pending': async (w, epoch) => {
    await w.open('redeem-payout-pending', { epoch, path: '/redeem' })
    await expect(w.operation).toBeVisible()
  },
  'redeem-view-blocked': async (w, epoch) => {
    await w.open('send-review', { epoch, path: '/redeem' })
    await expect(w.page.locator('.form-blocked')).toContainText('Your transfer of')
  },
  'receive-link': async (w, epoch) => {
    await w.open('funded', { epoch, path: '/receive' })
    await w.page.getByLabel('Requested amount').fill('2.5')
    await w.button('Create payment link').click()
    await expect(heading(w, 'Payment link for 2.5 demoUSD')).toBeFocused()
  },
  'not-found': async (w, epoch) => {
    w.allowConsole(/404 \(Not Found\)/)
    await w.open('funded', { epoch, path: '/nowhere', ready: 'shell' })
    await expect(heading(w, 'This page doesn’t exist.')).toBeVisible()
  },
}

// Measure only once the transitions started by the last interaction (tab colours, hovers) end.
for (const [name, open] of Object.entries(screens))
  screens[name] = async (w, epoch) => {
    await open(w, epoch)
    await w.page.waitForFunction(() =>
      document
        .getAnimations()
        .every(
          (a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity,
        ),
    )
  }

// Measurement helpers ---------------------------------------------------------------------------

/**
 * WCAG contrast of every visible text run, computed from computed colours: text colour (with
 * alpha) over the composited background chain, with opacity groups (disabled controls) applied.
 * Covers placeholders, input values, select text and text drawn by ::before (step and tip
 * numbers). Text inside disabled or aria-disabled controls is skipped: WCAG 1.4.3 exempts
 * inactive components (`disabled` measures only those instead, for diagnosis).
 */
async function contrastIssues(page: Page, disabled = false, min = 4.5) {
  return page.evaluate(
    ({ disabled, min }) => {
      type RGBA = [number, number, number, number]
      const parse = (c: string): RGBA | null => {
        const m = /rgba?\(([^)]+)\)/.exec(c)

        if (!m) return null

        const [r, g, b, a] = m[1]!
          .split(/[\s,/]+/)
          .filter(Boolean)
          .map(Number)
        return [r!, g!, b!, a ?? 1]
      }
      const over = (top: RGBA, under: RGBA): RGBA => {
        const a = top[3]
        return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a)).concat(1) as RGBA
      }
      const mix = (c: RGBA, backdrop: RGBA, opacity: number) =>
        over([...c.slice(0, 3), opacity] as RGBA, backdrop)
      const lum = (c: RGBA) => {
        const [r, g, b] = c.slice(0, 3).map((v) => {
          const s = v / 255
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
      }
      const ratio = (a: RGBA, b: RGBA) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
        return (hi! + 0.05) / (lo! + 0.05)
      }
      const offState = (el: Element) =>
        !!el.closest(':disabled, [aria-disabled="true"]') ||
        !!el.closest('label')?.control?.matches(':disabled')

      /** Composited colours for text drawn by `el` (or its pseudo-element) in `color`. */
      const measure = (el: Element, color: string, ownBackground?: string) => {
        const chain: Element[] = []

        for (let p: Element | null = el; p; p = p.parentElement) chain.unshift(p)

        let bg: RGBA = [255, 255, 255, 1]
        const groups: { backdrop: RGBA; opacity: number }[] = []

        for (const node of chain) {
          const s = getComputedStyle(node)
          const opacity = parseFloat(s.opacity)

          if (opacity < 1) groups.push({ backdrop: bg, opacity })

          if (s.backgroundImage.includes('gradient')) return null

          const c = parse(s.backgroundColor)

          if (c && c[3] > 0) bg = over(c, bg)
        }

        const own = ownBackground ? parse(ownBackground) : null

        if (own && own[3] > 0) bg = over(own, bg)

        const t = parse(color)

        if (!t) return null

        let fg = over(t, bg)

        for (const g of groups.reverse()) {
          fg = mix(fg, g.backdrop, g.opacity)
          bg = mix(bg, g.backdrop, g.opacity)
        }

        return { fg, bg, ratio: ratio(fg, bg) }
      }
      const issues: string[] = []
      let measured = 0
      const check = (el: Element, text: string, color: string, ownBackground?: string) => {
        if (offState(el) !== disabled) return

        const m = measure(el, color, ownBackground)

        if (!m) {
          issues.push(`unmeasurable (gradient) behind "${text}"`)
          return
        }

        measured++

        if (m.ratio < min) {
          const hex = (c: RGBA) =>
            `#${c
              .slice(0, 3)
              .map((v) => Math.round(v).toString(16).padStart(2, '0'))
              .join('')}`
          issues.push(
            `${m.ratio.toFixed(2)}:1 "${text.slice(0, 40)}" ${hex(m.fg)} on ${hex(m.bg)} ` +
              `(${el.tagName.toLowerCase()}.${el.classList[0] ?? ''})`,
          )
        }
      }
      const shown = (el: Element) =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        !el.closest('.sr-only') &&
        el.getBoundingClientRect().width > 0

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)

      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const parent = n.parentElement
        const text = (n.textContent ?? '').trim()

        if (!parent || !text || !shown(parent) || parent.closest('svg, option')) continue

        check(parent, text, getComputedStyle(parent).color)
      }

      for (const el of document.body.querySelectorAll('input, select, textarea')) {
        if (!shown(el)) continue

        const field = el as HTMLInputElement
        const value =
          el.tagName === 'SELECT' ? (el as HTMLSelectElement).selectedOptions[0]?.text : field.value

        if (value) check(el, value, getComputedStyle(el).color)
        else if (field.placeholder)
          check(el, `placeholder ${field.placeholder}`, getComputedStyle(el, '::placeholder').color)
      }

      for (const el of document.body.querySelectorAll('*')) {
        if (!shown(el)) continue

        for (const pseudo of ['::before', '::after']) {
          const s = getComputedStyle(el, pseudo)
          const content = s.content

          if (content === 'none' || content === 'normal' || content === '""') continue

          check(el, `${pseudo} ${content}`, s.color, s.backgroundColor)
        }
      }

      return { issues: [...new Set(issues)], measured }
    },
    { disabled, min },
  )
}

/** Headings, landmarks, unnamed controls, live regions and colour-only status, as findings. */
async function semantics(page: Page) {
  const snapshot = await page.locator('body').ariaSnapshot()
  const roles = 'button|link|textbox|combobox|tab|checkbox|radio|switch|searchbox|spinbutton'
  const unnamedControl = new RegExp(`^\\s*- (${roles})(\\s\\[.*\\])?:?$`)
  const unnamed = snapshot
    .split('\n')
    .filter((l) => unnamedControl.test(l))
    .map((l) => `unnamed control: ${l.trim()}`)
  const page_ = await page.evaluate(() => {
    const out: string[] = []
    const shown = (el: Element) =>
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      !el.closest('[hidden], [aria-hidden="true"]')
    const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()

    // Headings: one h1, then no level skipped on the way down.
    const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')]
      .filter(shown)
      .map((h) => ({
        level: Number(h.getAttribute('aria-level') ?? h.tagName.slice(1)),
        text: text(h).slice(0, 40),
      }))
    const h1s = headings.filter((h) => h.level === 1)

    if (h1s.length !== 1) out.push(`h1 count ${h1s.length}: ${h1s.map((h) => h.text).join(' | ')}`)

    if (headings[0] && headings[0].level !== 1) out.push(`first heading is h${headings[0].level}`)

    for (const [i, h] of headings.entries())
      if (i && h.level > headings[i - 1]!.level + 1)
        out.push(`heading level skipped: h${headings[i - 1]!.level} → h${h.level} "${h.text}"`)

    // Landmarks.
    const mains = [...document.querySelectorAll('main, [role="main"]')].filter(shown)

    if (mains.length !== 1) out.push(`main landmark count ${mains.length}`)

    // Live regions: never nested, never two announcing the same message.
    const live = [
      ...document.querySelectorAll('[role="status"], [role="alert"], [role="log"], [aria-live]'),
    ].filter((el) => el.getAttribute('aria-live') !== 'off')
    const messages = live.map((el) => ({ el, text: text(el) })).filter((m) => m.text)

    for (const m of live)
      if (m.parentElement?.closest('[role="status"], [role="alert"], [role="log"], [aria-live]'))
        out.push(`live region nested in another: "${text(m).slice(0, 40)}"`)

    for (const [i, a] of messages.entries())
      for (const b of messages.slice(i + 1))
        if (a.text === b.text || a.text.includes(b.text) || b.text.includes(a.text))
          out.push(
            `live regions repeat a message: "${a.text.slice(0, 50)}" / "${b.text.slice(0, 50)}"`,
          )

    // Colour is never the only signal.
    for (const badge of document.querySelectorAll('.badge'))
      if (shown(badge) && !/[a-z]{2}/i.test(text(badge))) out.push(`badge without text`)

    for (const step of document.querySelectorAll('.step:not(.is-todo)')) {
      const before = getComputedStyle(step, '::before')
      const shape =
        !/counter/.test(before.content) ||
        before.backgroundImage !== 'none' ||
        before.boxShadow !== 'none'

      if (!step.querySelector('.sr-only') || !shape)
        out.push(`step "${text(step)}" differs from a pending step by colour only`)
    }

    for (const link of document.querySelectorAll('p a, li a, dd a'))
      if (
        shown(link) &&
        getComputedStyle(link).display === 'inline' &&
        !getComputedStyle(link).textDecorationLine.includes('underline')
      )
        out.push(`link in text without underline: "${text(link)}"`)

    // A form error names its field: aria-invalid plus aria-describedby pointing at the message.
    for (const alert of document.querySelectorAll('form [role="alert"]')) {
      const field = alert.closest('form')!.querySelector('[aria-invalid="true"]')
      const described = field?.getAttribute('aria-describedby')?.split(' ') ?? []

      if (!field || !alert.id || !described.includes(alert.id))
        out.push(`form error not tied to its field: "${text(alert)}"`)
    }

    return out
  })
  return [...unnamed, ...page_]
}

// Every state -----------------------------------------------------------------------------------

test.describe('every screen state', () => {
  for (const [name, open] of Object.entries(screens)) {
    test(`${name}: no axe violations`, async ({ wallet, page }) => {
      await open(wallet)
      expect(await accessibilityViolations(page)).toEqual([])
    })

    // With the phone menu open, focus stays out from under its backdrop (menu-open).
    test(`${name}: every keyboard stop shows focus, stays visible and nothing traps it`, async ({
      wallet,
      page,
    }) => {
      test.setTimeout(120_000)
      await open(wallet)
      const { stops, issues } = await keyboardWalk(page)
      expect(stops.length, 'keyboard stops').toBeGreaterThan(name === 'splash' ? -1 : 0)
      expect(issues).toEqual([])
    })

    test(`${name}: landmarks, headings, names, live regions and status text`, async ({
      wallet,
      page,
    }) => {
      await open(wallet)
      expect(await semantics(page)).toEqual([])
    })

    test(`${name}: every measurable text reaches 4.5:1 contrast`, async ({ wallet, page }) => {
      await open(wallet)
      const { issues, measured } = await contrastIssues(page)
      expect(measured).toBeGreaterThan(0)
      expect(issues).toEqual([])
    })
  }
})

// Keyboard order --------------------------------------------------------------------------------

const order = ['skip', 'sidebar', 'main', 'aside'] as const

test.describe('keyboard order', () => {
  for (const name of [
    'funded',
    'new-wallet',
    'menu-open',
    'send-review',
    'details-finalized',
    'redeem-view-blocked',
    'not-found',
    'deployment-mismatch',
  ])
    test(`${name}: skip link → sidebar → main → inspector, and Shift+Tab retraces it`, async ({
      wallet,
      page,
    }) => {
      await screens[name]!(wallet)
      const forward = await keyboardWalk(page, { pixels: false })
      expect(forward.issues).toEqual([])
      expect(forward.complete, 'reached the end of the page').toBe(true)
      const regions = forward.stops.map((s) => s.region)
      expect(regions[0], 'first stop').toBe('skip')
      expect(
        regions.filter((r) => r === 'other'),
        'stops outside the page regions',
      ).toEqual([])
      const ranks = regions.map((r) => order.indexOf(r as (typeof order)[number]))
      expect(
        ranks.every((r, i) => !i || r >= ranks[i - 1]!),
        `regions in order: ${regions.join(' → ')}`,
      ).toBe(true)
      const back = await keyboardWalk(page, { backwards: true, pixels: false })
      expect(back.issues).toEqual([])
      expect(back.stops.map((s) => s.id)).toEqual(forward.stops.map((s) => s.id).reverse())
    })

  test('landing: the sign-in actions come first and the decorative showcase adds no stops', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out')
    const { stops, issues } = await keyboardWalk(page, { pixels: false, max: 50 })
    expect(issues).toEqual([])
    const labels = stops.map((s) => s.label)
    expect(labels.findIndex((l) => l.includes('Sign in with passkey'))).toBeLessThan(
      labels.findIndex((l) => l.includes('Create a wallet')),
    )
    expect(
      await page
        .locator('.showcase')
        .evaluate((s) => s.querySelectorAll('a, button, input').length),
    ).toBe(0)
  })

  test('the skip link moves focus past the sidebar to the page heading', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press(tabKey(page))
    const skip = page.getByRole('button', { name: 'Skip to content' })
    await expect(skip).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
    await page.keyboard.press(tabKey(page))
    const next = await page.evaluate(() => !!document.activeElement?.closest('main'))
    expect(next, 'the next stop is inside main').toBe(true)
  })

  // A money form takes focus on its amount with a fine pointer; on touch its heading, so no
  // keyboard pops up unasked.
  // On Activity the page h1 names the list, so the list's own heading is visually hidden: focus
  // lands on it and its section is what comes into view.
  for (const [nav, path, target, section] of [
    ['Deposit', '/deposit', 'form', '.composer'],
    ['Send', '/send', 'form', '.composer'],
    ['Redeem', '/redeem', 'form', '.composer'],
    ['Receive', '/receive', '.receive h2', '.receive'],
    ['Activity', '/activity', '#activity h2', '#activity'],
  ] as const)
    test(`Enter on the ${nav} link opens its view and moves focus into it`, async ({
      wallet,
      page,
    }) => {
      await wallet.open('funded')
      const link = page.getByRole('link', { name: nav, exact: true })

      // Phones: money views are quick actions on Overview; Activity is in the header menu.
      if (!(await link.isVisible())) await wallet.openMenu()

      await link.press('Enter')
      await expect(page).toHaveURL(new RegExp(`:\\d+${path}$`))
      await expect(page).toHaveTitle(`${nav} – demoUSD`)
      const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
      const focus = page.locator(
        target === 'form' ? (coarse ? '.composer h2' : '#amount') : target,
      )
      await expect(focus).toBeFocused()
      await expect(page.locator(section)).toBeInViewport()
      await expect(
        page
          .getByRole('navigation', { name: 'Wallet', includeHidden: true })
          .getByRole('link', { name: nav, exact: true, includeHidden: true }),
      ).toHaveAttribute('aria-current', 'page')
    })

  test('destination links follow Enter, not Space', async ({ wallet, page }) => {
    await wallet.open('funded', { path: '/activity' })
    await wallet.openMenu()
    const overview = wallet.nav.getByRole('link', { name: 'Overview', exact: true })
    await expect(overview).toHaveAttribute('href', '/')
    await expect(overview).not.toHaveAttribute('role')
    await overview.focus()
    await page.keyboard.press('Space')
    await expect(page).toHaveTitle('Activity – demoUSD')
    await expect(page).toHaveURL(/:\d+\/activity$/)
    await expect(overview).not.toHaveAttribute('aria-current')
    await overview.press('Enter')
    await expect(page).toHaveTitle('Overview – demoUSD')
    await expect(page).toHaveURL(/:\d+\/$/)
  })
})

// Escape ----------------------------------------------------------------------------------------

test.describe('Escape', () => {
  test('closes the details inspector and returns focus to the row that opened it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.tab('Transaction history').click()
    const opener = page.getByRole('tabpanel').locator('.activity-id button').first()
    await opener.press('Enter')
    await expect(wallet.details.locator('.details-head h2')).toBeFocused()
    await page.keyboard.press(tabKey(page))
    await expect(wallet.button('Close details')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect(opener).toBeFocused()
  })

  test('closes the phone menu and returns focus to the Menu button', async ({ wallet, page }) => {
    if ((page.viewportSize()?.width ?? 0) > 864)
      await page.setViewportSize({ width: 390, height: 844 })

    await wallet.open('funded')
    await wallet.openMenu()

    // Opening the menu moves focus to its first destination.
    await expect(wallet.nav.getByRole('link', { name: 'Overview', exact: true })).toBeFocused()
    await wallet.nav.getByRole('link', { name: 'Activity', exact: true }).focus()
    await page.keyboard.press('Escape')
    await expect(wallet.button('Menu')).toHaveAttribute('aria-expanded', 'false')
    await expect(wallet.button('Menu')).toBeFocused()
    await expect(wallet.nav).toBeHidden()
    await expect(page.locator('.menu-backdrop')).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveClass(/\bmenu-open\b/)
    await expect(page).toHaveTitle('Overview – demoUSD')
  })

  test('inside a form keeps the typed values and the form open', async ({ wallet, page }) => {
    await wallet.open('funded')
    await wallet.go('Send')
    await page.locator('#amount').fill('2.5')
    await page.locator('#target').fill('0x8a3f5b1c2d4e6f708192a3b4c5d6e7f8091a2b3c')
    await page.keyboard.press('Escape')
    await expect(page.locator('#amount')).toHaveValue('2.5')
    await expect(page.locator('#target')).toHaveValue('0x8a3f5b1c2d4e6f708192a3b4c5d6e7f8091a2b3c')
    await expect(page.getByRole('heading', { name: 'Send demoUSD', exact: true })).toBeVisible()
  })

  test('on the landing and a review page does nothing destructive', async ({ wallet, page }) => {
    await wallet.open('signed-out')
    await page.keyboard.press('Escape')
    await expect(wallet.button('Sign in with passkey')).toBeEnabled()
    await wallet.open('send-review')
    await wallet.button('Sign with passkey').focus()
    await page.keyboard.press('Escape')
    await expect(wallet.review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeFocused()
  })
})

// Marks drawn by CSS masks ------------------------------------------------------------------------
// The notice's information mark (.notice::before) and the select chevron
// (.control:has(> select)::after) are masks filled with a theme token, so they follow the theme
// like the text beside them. As graphics needed to understand the control, each keeps 3:1
// against what is under it (WCAG 1.4.11) in both themes.

/** A mask pseudo-element's painted colour against the composited background under it. */
async function mark(page: Page, selector: string, pseudo: '::before' | '::after') {
  return page
    .locator(selector)
    .first()
    .evaluate((el, pseudo) => {
      type RGBA = [number, number, number, number]
      const parse = (c: string): RGBA | null => {
        const m = /rgba?\(([^)]+)\)/.exec(c)

        if (!m) return null

        const [r, g, b, a] = m[1]!
          .split(/[\s,/]+/)
          .filter(Boolean)
          .map(Number)
        return [r!, g!, b!, a ?? 1]
      }
      const over = (top: RGBA, under: RGBA): RGBA =>
        [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as RGBA
      const lum = (c: RGBA) => {
        const [r, g, b] = c.slice(0, 3).map((v) => {
          const s = v / 255
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
      }
      const chain: Element[] = []

      for (let p: Element | null = el; p; p = p.parentElement) chain.unshift(p)

      let under: RGBA = [255, 255, 255, 1]

      for (const node of chain) {
        const c = parse(getComputedStyle(node).backgroundColor)

        if (c && c[3] > 0) under = over(c, under)
      }

      const s = getComputedStyle(el, pseudo)
      const fill = parse(s.backgroundColor)
      const painted = fill ? over(fill, under) : under
      const [hi, lo] = [lum(painted), lum(under)].sort((a, b) => b - a)
      return {
        ratio: Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100,
        masked: /url\(/.test(s.maskImage || s.getPropertyValue('-webkit-mask-image')),
        image: s.backgroundImage,
        ownImage: getComputedStyle(el).backgroundImage,
      }
    }, pseudo)
}

test.describe('marks drawn by CSS masks', () => {
  for (const scheme of ['light', 'dark'] as const)
    test(`${scheme}: the notice mark and the select chevron reach 3:1 in the theme's colours`, async ({
      wallet,
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme })
      wallet.allowConsole(/status of 503|503 \(Service Unavailable\)/)
      await wallet.open('funded')
      await wallet.control('outage', { on: true })
      await wallet.checkStatus()
      const note = notice(wallet)
      await expect(note).toContainText('Wallet update unavailable.')
      await expect(page.locator('html')).toHaveAttribute('data-theme', scheme)

      // The wallet's notice: its message as text and an icon-only, named way to dismiss it.
      await expect(note.locator(':scope > span')).toContainText('Wallet update unavailable.')
      await expect(note.getByRole('button')).toHaveCount(1)
      await expect(note.getByRole('button', { name: 'Dismiss message', exact: true })).toBeVisible()
      await expect(note.getByRole('button')).toHaveText('')

      await wallet.go('Deposit')
      await expect(page.locator('#target')).toBeVisible()
      const marks = {
        notice: await mark(page, 'main > p.notice', '::before'),
        chevron: await mark(page, '.control:has(> select)', '::after'),
      }

      for (const [name, m] of Object.entries(marks)) {
        expect(m.masked, `${name}: drawn by a mask`).toBe(true)
        expect(m.image, `${name}: no baked-in image`).toBe('none')
        expect(m.ownImage, `${name}: no background image on the element`).toBe('none')
        expect(m.ratio, `${name}: contrast with what is under it`).toBeGreaterThanOrEqual(3)
      }

      expect(
        await page.locator('#target').evaluate((el) => getComputedStyle(el).backgroundImage),
        'the select draws no arrow of its own',
      ).toBe('none')
      await wallet.control('outage', { on: false })
    })
})
