// Geometry gate for every wallet screen state at every viewport and engine (@layout), using the
// shared layoutIssues (fixtures.ts): no horizontal scroll, nothing off-screen, spilled, clipped,
// overlapping, covered or drawn empty. Explicit checks add reflow at 320px and 1600px+, long
// values (eliding span.hex, the wrapping wallet address), the reserved details column on wide
// screens, sticky panels, field-to-action spacing and the blocked-submit reason, the skip link,
// the details inspector, reduced motion, the landing showcase, and on phones the header menu
// (backdrop, scroll lock), quick actions and touch sizes.
import type { Locator, Page, TestInfo } from '@playwright/test'
import {
  expect,
  elidedHex,
  layoutIssues,
  paymentPanelScreens,
  peers,
  test,
  type LayoutOptions,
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

// Geometry helpers ------------------------------------------------------------------------------

/**
 * Issue strings layoutIssues reports for what is by design, in its own wording: a `span.hex`
 * clipping its one-line text with an ellipsis (its box, not its full text run, is what takes
 * space; longValues checks those values fit and stay whole), and a fixed toast passing over a
 * control at one scroll position (layoutIssues separately checks that the page can scroll
 * content out from under every fixed overlay).
 */
async function byDesign(page: Page) {
  return page.evaluate(() => {
    const out: string[] = []
    const name = (el: Element) => {
      const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : ''
      return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${text ? ` "${text}"` : ''}`
    }
    const hidden = (el: Element | null): boolean => {
      for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
        const s = getComputedStyle(p)

        if ((s.position === 'absolute' && s.clip !== 'auto') || s.clipPath === 'inset(50%)')
          return true
      }

      return false
    }
    const decorativePseudo = (el: Element) =>
      ['::before', '::after'].every((p) => {
        const s = getComputedStyle(el, p)
        return ['none', 'normal', '""'].includes(s.content) || !['absolute', 'fixed'].includes(s.position)
      })
    const elided = [...document.querySelectorAll<HTMLElement>('.hex')].filter(
      (h) => h.scrollWidth > h.clientWidth + 1,
    )

    // Containers whose only spill is elided hex text (and decorative pseudo-elements).
    for (const el of document.body.querySelectorAll('*')) {
      if (el.scrollWidth <= el.clientWidth + 1 || !el.clientWidth) continue

      if (!elided.some((h) => el.contains(h) && h !== el)) continue

      const s = getComputedStyle(el)

      if (['auto', 'scroll'].includes(s.overflowX) || !decorativePseudo(el)) continue

      const r = el.getBoundingClientRect()
      const left = r.left + el.clientLeft
      const right = left + el.clientWidth
      const real = [...el.querySelectorAll('*')].filter((d) => !hidden(d))
      const rects = real.map((d) => d.getBoundingClientRect()).filter((b) => b.width && b.height)

      for (const d of [el, ...real]) {
        if (d.closest('.hex')) continue

        for (const n of d.childNodes) {
          if (n.nodeType !== Node.TEXT_NODE) continue

          const range = document.createRange()
          range.selectNodeContents(n)
          rects.push(...[...range.getClientRects()].filter((b) => b.width > 0))
        }
      }

      if (rects.every((b) => b.right <= right + 1 && b.left >= left - 1))
        out.push(`content wider than box (${el.scrollWidth} > ${el.clientWidth}): ${name(el)}`)
    }

    // The elided text itself, measured whole, is "clipped" by itself and any clipping ancestor.
    for (const h of elided)
      for (let p: Element | null = h; p && p !== document.documentElement; p = p.parentElement)
        out.push(`text clipped by ${name(p)}: "${h.textContent!.trim().slice(0, 30)}"`)

    // A fixed toast's controls over in-flow controls at the current scroll position.
    const fixed = (el: Element) => {
      for (let p: Element | null = el; p; p = p.parentElement)
        if (getComputedStyle(p).position === 'fixed') return true

      return false
    }
    const controls = [...document.querySelectorAll('a[href], button, input, select, textarea')]
    const floating = controls.filter(fixed)

    for (const a of floating)
      for (const b of controls.filter((c) => !fixed(c))) {
        out.push(`controls overlap: ${name(a)} / ${name(b)}`)
        out.push(`controls overlap: ${name(b)} / ${name(a)}`)
      }

    return out
  })
}

/** layoutIssues less what is by design (byDesign), and, while the phone menu is open, the page
 * under its backdrop (covered and pointer-inert on purpose; `funded` measures it closed). */
async function glitches(page: Page, options: LayoutOptions = {}) {
  const menuOpen = await page.evaluate(() =>
    document.documentElement.classList.contains('menu-open'),
  )
  const ignore = [...(options.ignore ?? []), ...(menuOpen ? ['.main-panel', '.menu-backdrop'] : [])]
  const issues = await layoutIssues(page, { ignore })
  const expected = new Set(await byDesign(page))
  return issues.filter((issue) => !expected.has(issue) && !elidedHex.test(issue))
}

async function expectNoGlitches(page: Page, options?: LayoutOptions) {
  expect(await glitches(page, options), 'layout glitches').toEqual([])
}

/** Whether a real pointer at the element's centre would reach it. */
const hitTestable = (l: Locator) =>
  l.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!hit && (hit === el || el.contains(hit))
  })

/**
 * Where every full 42-char address and 66-char hash (or reference) is shown, and whether it fits.
 * A `span.hex` is one line that ends in an ellipsis when space runs out: its text and name stay
 * the whole value, and its box stays inside its block and the viewport. The wallet's own
 * `p.address` wraps whole instead: every line inside its box, nothing clipped. Any other text
 * holding a full value must wrap inside its box, never truncate.
 */
async function longValues(page: Page) {
  return page.evaluate(() => {
    const issues: string[] = []
    const counts = { address: 0, hash: 0, elided: 0 }
    const vw = document.documentElement.clientWidth
    const full = /^0x(?:[\da-fA-F]{40}|[\da-fA-F]{64})$/
    const count = (value: string) => counts[value.length === 66 ? 'hash' : 'address']++
    const shown = (el: Element) =>
      !el.closest('.sr-only, [hidden]') &&
      el.checkVisibility({ visibilityProperty: true }) &&
      el.getBoundingClientRect().width > 0
    const blockOf = (el: Element) =>
      el.parentElement!.closest('dd, p, li, td, div, section') ?? el.parentElement!
    const inside = (r: DOMRect, b: DOMRect) => r.left >= b.left - 0.5 && r.right <= b.right + 0.5
    const at = (value: string, el: Element) =>
      `${value.slice(0, 10)}… in ${blockOf(el).tagName.toLowerCase()}.${blockOf(el).classList[0] ?? ''}`

    for (const hex of document.querySelectorAll<HTMLElement>('.hex')) {
      if (!shown(hex) || hex.closest('.address')) continue

      const value = hex.title
      const where = at(value, hex)

      if (!full.test(value)) continue

      count(value)

      if (hex.textContent !== value || hex.innerText !== value)
        issues.push(`${where}: text is not the whole value`)

      if (getComputedStyle(hex).whiteSpace !== 'nowrap') issues.push(`${where}: wraps`)

      const r = hex.getBoundingClientRect()

      if (r.left < -0.5 || r.right > vw + 0.5) issues.push(`${where} leaves the viewport`)

      if (!inside(r, blockOf(hex).getBoundingClientRect())) issues.push(`${where} spills its box`)

      // Elided values say so with an ellipsis, and still show their start.
      if (hex.scrollWidth > hex.clientWidth + 1) {
        counts.elided++

        if (getComputedStyle(hex).textOverflow !== 'ellipsis')
          issues.push(`${where} is cut without an ellipsis`)

        if (hex.clientWidth < 40) issues.push(`${where} shows almost nothing (${hex.clientWidth}px)`)
      }
    }

    for (const p of document.querySelectorAll<HTMLElement>('p.address')) {
      if (!shown(p)) continue

      // The wallet's address, or a payment link's URL: either wraps whole.
      const value = p.innerText.replace(/\s/g, '')
      const where = at(value, p)

      if (full.test(value)) count(value)
      else if (/^0x/i.test(value)) {
        issues.push(`p.address holds "${value.slice(0, 20)}", not a whole address`)
        continue
      }
      const box = p.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(p)

      for (const r of [...range.getClientRects()].filter((r) => r.width > 0)) {
        if (r.left < -0.5 || r.right > vw + 0.5) issues.push(`${where} leaves the viewport`)

        if (!inside(r, box)) issues.push(`${where} spills its box`)
      }

      for (const el of [p, ...p.querySelectorAll('*')]) {
        const s = getComputedStyle(el)

        if (s.display !== 'inline' && (el.scrollWidth > el.clientWidth + 1 || s.textOverflow === 'ellipsis'))
          issues.push(`${where} is clipped by ${el.tagName.toLowerCase()}.${el.classList[0] ?? ''}`)
      }
    }

    // Any other full value in plain text wraps inside its box and is never truncated.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)

    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n as Text
      const parent = t.parentElement

      if (!parent || parent.closest('.hex, p.address') || !shown(parent)) continue

      for (const m of t.data.matchAll(/0x[\da-fA-F]{64}|0x[\da-fA-F]{40}(?![\da-fA-F])/g)) {
        const value = m[0]
        count(value)
        const range = document.createRange()
        range.setStart(t, m.index)
        range.setEnd(t, m.index + value.length)
        const where = at(value, parent)
        const b = blockOf(parent).getBoundingClientRect()

        for (const r of [...range.getClientRects()].filter((r) => r.width > 0)) {
          if (r.left < -0.5 || r.right > vw + 0.5) issues.push(`${where} leaves the viewport`)

          if (!inside(r, b)) issues.push(`${where} spills its box`)
        }

        for (let p: Element | null = parent; p; p = p.parentElement) {
          const s = getComputedStyle(p)

          if (s.textOverflow === 'ellipsis' || s.webkitLineClamp !== 'none')
            issues.push(`${where} can be truncated by ${p.tagName.toLowerCase()}`)
        }
      }
    }

    return { issues: [...new Set(issues)], counts }
  })
}

/** Line boxes used by each rendering of `text` (1 = never broken across lines). */
async function linesOf(page: Page, text: string) {
  return page.evaluate((text) => {
    const result: number[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)

    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n as Text
      const i = t.data.indexOf(text)

      if (i < 0 || !t.parentElement?.checkVisibility() || t.parentElement.closest('.sr-only'))
        continue

      const range = document.createRange()
      range.setStart(t, i)
      range.setEnd(t, i + text.length)
      result.push(new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size)
    }

    return result
  }, text)
}

/**
 * Resize, render two frames (ResizeObserver-driven sizes, such as the space reserved under the
 * toasts and the phone header height, apply at the next frame), then let transitions the new
 * media queries start (the phone menu collapsing) end.
 */
async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height })
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  )
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity,
      ),
  )
}

// Forcing a viewport on the tablet and laptop projects (plain Chromium) repeats `chromium`.
const duplicateEngine = (info: TestInfo) => ['tablet', 'laptop'].includes(info.project.name)

// Every state, at the project's viewport -------------------------------------------------------

test.describe('every screen state', { tag: '@layout' }, () => {
  for (const [name, open] of Object.entries(screens))
    test(`${name}: no layout glitches`, async ({ wallet, page }) => {
      await open(wallet)
      await expectNoGlitches(page)
    })
})

// Reflow ---------------------------------------------------------------------------------------

test.describe('reflow at 320px and on wide screens', { tag: '@layout' }, () => {
  for (const [name, open] of Object.entries(screens))
    test(`${name}: no glitches at 320px, 1600px and 2560px`, async ({ wallet, page, isMobile }) => {
      test.skip(duplicateEngine(test.info()), 'same engine as chromium at a forced width')
      await open(wallet)
      const widths = isMobile ? [320] : [320, 1600, 2560]
      const found: Record<string, string[]> = {}

      for (const width of widths) {
        await resize(page, width, width < 400 ? 568 : 1000)
        found[`${width}px`] = await glitches(page)
      }

      expect(found).toEqual(Object.fromEntries(widths.map((w) => [`${w}px`, []])))
    })
})

// Long values ----------------------------------------------------------------------------------

test.describe('long values fit: elided or wrapped, never overflowing', { tag: '@layout' }, () => {
  test('a full history page: all 25 rows fit the panel with nothing clipped', async ({
    wallet,
    page,
  }) => {
    await wallet.open('long-history')
    await wallet.tab('Transaction history').click()
    const panel = page.getByRole('tabpanel')
    await expect(panel.locator('.activity-row')).toHaveCount(25)
    await expectNoGlitches(page)
    const spills = await panel.evaluate((panel) => {
      const box = panel.getBoundingClientRect()
      return [...panel.querySelectorAll('.activity-row')].flatMap((row, i) => {
        const r = row.getBoundingClientRect()
        const inside = [...row.querySelectorAll('*')].every((child) => {
          const c = child.getBoundingClientRect()
          return !c.width || (c.left >= r.left - 0.5 && c.right <= r.right + 0.5)
        })
        return r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && inside ? [] : [i]
      })
    })
    expect(spills, 'rows spilling the panel').toEqual([])
  })

  const values: Record<string, { address: boolean; hash: boolean }> = {
    receive: { address: true, hash: false },
    'receive-link': { address: true, hash: true },
    funded: { address: true, hash: false },
    'history-tab': { address: true, hash: false },
    'send-review': { address: true, hash: false },
    'send-hold': { address: true, hash: false },
    'send-receipt': { address: true, hash: true },
    'deposit-receipt': { address: true, hash: true },
    'redeem-review': { address: true, hash: true },
    'redeem-paid': { address: true, hash: true },
    'details-finalized': { address: true, hash: true },
    'details-failed': { address: true, hash: false },
    'redeem-view-review': { address: true, hash: true },
  }

  for (const [name, expected] of Object.entries(values))
    test(`${name}: 42-char addresses and 66-char references stay whole inside their boxes`, async ({
      wallet,
      page,
    }) => {
      await screens[name]!(wallet)
      const elided: Record<string, number> = {}

      for (const width of [0, 320]) {
        if (width) await resize(page, width, 568)

        const { issues, counts } = await longValues(page)
        expect(issues, `at ${width || 'project'} width`).toEqual([])
        expect(counts.address > 0, 'full addresses rendered').toBe(expected.address)
        expect(counts.hash > 0, 'full 32-byte values rendered').toBe(expected.hash)
        elided[width] = counts.elided
      }

      // A phone-width column cannot hold a 66-char hash on one line: the elision is exercised.
      if (expected.hash) expect(elided[320], 'values elided at 320px').toBeGreaterThan(0)
    })

  test('the wallet’s own address wraps whole on Overview and Receive at 320px', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')

    for (const view of ['Overview', 'Receive']) {
      if (view !== 'Overview') await wallet.go(view)

      await resize(page, 320, 568)
      const address = page.locator('p.address').filter({ visible: true })
      await expect(address).toHaveCount(1)
      const lines = await address.evaluate((p) => {
        const range = document.createRange()
        range.selectNodeContents(p)
        return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size
      })
      expect((await address.innerText()).replace(/\s/g, '')).toMatch(/^0x[\da-fA-F]{40}$/)
      expect(lines, `${view}: the address wraps rather than elides`).toBeGreaterThan(1)
      await resize(page, 1280, 800)
    }
  })

  const unbrokenAmounts =
    '6-decimal amounts never break across lines in review, activity, receipt and balance'
  test(unbrokenAmounts, async ({ wallet, page }) => {
    const unbroken = async (text: string, at: string) => {
      const lines = await linesOf(page, text)
      expect(lines.length, `${at}: renderings of ${text}`).toBeGreaterThan(0)
      expect(lines, `${at}: line boxes per rendering of ${text}`).toEqual(lines.map(() => 1))
    }
    await wallet.open('funded')
    await wallet.go('Send')
    await page.locator('#amount').fill('1.123456')
    await page.locator('#target').fill(peers.ada)
    await wallet.button('Prepare for review').click()
    await expect(wallet.review.locator('.figure')).toHaveText('1.123456 demoUSD')
    await unbroken('1.123456', 'review')
    await wallet.simulateSignature()
    await wallet.advance(8_000)
    await expect(
      page.getByRole('heading', { name: '41.376544 demoUSD', exact: true }),
    ).toBeVisible()
    await expect(page.locator('.operation .receipt .figure')).toHaveText('1.123456 demoUSD')
    await expectNoGlitches(page)

    for (const width of [0, 320]) {
      if (width) await resize(page, width, 568)

      await unbroken('1.123456', `receipt at ${width || 'project'} width`)
      await unbroken('41.376544', `balance at ${width || 'project'} width`)
    }
  })

  for (const [nav, title] of [
    ['Deposit', 'Deposit USD'],
    ['Send', 'Send demoUSD'],
    ['Redeem', 'Redeem to USD'],
  ] as const)
    test(`${title}: a typed 79-character amount stays inside the field and form`, async ({
      wallet,
      page,
    }) => {
      await openForm(wallet, undefined, nav, title)

      if (nav === 'Send') await page.locator('#target').fill(peers.ada)

      const amount = page.locator('#amount')
      await amount.clear()
      await amount.pressSequentially('9'.repeat(85))
      await expect(amount).toHaveValue('9'.repeat(79))
      await wallet.button(nav === 'Deposit' ? 'Confirm deposit' : 'Prepare for review').click()
      await expect(page.getByRole('alert')).toHaveText('That amount is too large.')
      await expectNoGlitches(page)

      for (const width of [0, 320]) {
        if (width) await resize(page, width, 568)

        const fit = await amount.evaluate((input) => {
          const vw = document.documentElement.clientWidth
          const control = input.closest('.control')!.getBoundingClientRect()
          const form = input.closest('.composer')!.getBoundingClientRect()
          const affix = input
            .parentElement!.querySelector('.control-affix')!
            .getBoundingClientRect()
          const i = input.getBoundingClientRect()
          return {
            inputInControl: i.left >= control.left && i.right <= control.right,
            controlInForm: control.left >= form.left && control.right <= form.right,
            controlOnScreen: control.left >= 0 && control.right <= vw,
            affixVisible:
              affix.width > 0 && affix.left >= i.right - 0.5 && affix.right <= control.right,
          }
        })
        expect(fit, `at ${width || 'project'} width`).toEqual({
          inputInControl: true,
          controlInForm: true,
          controlOnScreen: true,
          affixVisible: true,
        })
      }
    })

  test('a full 42-character recipient is always readable: in the field or in its echo', async ({
    wallet,
    page,
  }) => {
    await openForm(wallet, undefined, 'Send', 'Send demoUSD')
    const target = page.locator('#target')
    const echo = page.locator('.field-echo')
    await target.fill(peers.ada)

    for (const width of [0, 320]) {
      if (width) await resize(page, width, 568)

      // A 16px field (no iOS focus zoom) cannot hold 42 mono characters on a phone; the grouped
      // echo under it must then show every character, unclipped.
      const fits = await target.evaluate((input) => input.scrollWidth <= input.clientWidth)

      if (!fits) {
        await expect(echo, `echo shown at ${width || 'project'} width`).toBeVisible()
        expect((await echo.innerText()).replace(/\s/g, '')).toBe(peers.ada)
        expect(
          await echo.evaluate((n) => n.scrollWidth <= n.clientWidth),
          `echo unclipped at ${width || 'project'} width`,
        ).toBe(true)
      }
    }
  })
})

// Reserved details column ------------------------------------------------------------------------
// Above 78rem the page keeps a column for details whether or not they are open, so opening a
// receipt never moves the content; at and below it details open under their row instead.

const wideFrom = 78 * 16

test.describe('the details column', { tag: '@layout' }, () => {
  for (const width of [1024, wideFrom, wideFrom + 2, 1600, 2560])
    test(`at ${width}px: ${width > wideFrom ? 'reserved, so opening details moves nothing' : 'folded, details open under their row'}`, async ({
      wallet,
      page,
      isMobile,
    }) => {
      test.skip(isMobile || duplicateEngine(test.info()), 'desktop engines only')
      await resize(page, width, 900)
      await wallet.open('funded', { path: '/activity' })
      await wallet.tab('Transaction history').click()
      const measure = () =>
        page.evaluate(() => {
          const box = (selector: string) => {
            const r = document.querySelector(selector)!.getBoundingClientRect()
            return { left: r.left, top: r.top, width: r.width }
          }
          return {
            columns: getComputedStyle(document.querySelector('.dashboard')!)
              .gridTemplateColumns.split(' ')
              .filter(Boolean).length,
            page: box('.main-inner'),
            title: box('.topbar h1'),
            content: box('.dashboard > .stack'),
            list: box('#activity'),
          }
        })
      const closed = await measure()
      expect(closed.columns, 'dashboard columns while closed').toBe(width > wideFrom ? 2 : 1)
      await page.getByRole('tabpanel').locator('.activity-id button').first().click()
      await expect(wallet.details).toBeVisible()
      const open = await measure()

      if (width > wideFrom) {
        expect(open, 'nothing moves when details open').toEqual(closed)
        await expect(page.locator('.dashboard > .inspector').locator('.details')).toBeVisible()

        // The title bar shares the content column's left edge.
        expect(Math.abs(closed.title.left - closed.content.left)).toBeLessThanOrEqual(0.5)
      } else {
        expect(open.columns).toBe(1)
        await expect(page.locator('.activity-inline .details')).toBeVisible()
      }

      await expectNoGlitches(page)
    })
})

// Sticky panels ---------------------------------------------------------------------------------

/**
 * Scrolls the page top to bottom. A sticky left sidebar must never overlap or cover the main
 * panel, the sticky details inspector must never cover the activity column, and a sticky phone
 * header must stay a compact bar (content passing under a top bar is expected; focus landing
 * under it is checked by the keyboard walk in a11y.spec.ts).
 */
async function stickyCoverage(page: Page) {
  return page.evaluate(() => {
    const issues: string[] = []
    const sidebar = document.querySelector('.sidebar')!
    const content = document.querySelector('.main-inner')!
    const stack = document.querySelector('.dashboard > .stack')
    const inspector = document.querySelector('.dashboard.has-details .inspector')
    const max = document.documentElement.scrollHeight - innerHeight
    const steps = Math.max(1, Math.ceil(max / (innerHeight / 3)))
    const probe = (area: DOMRect, cover: Element, at: string, what: string) => {
      for (let x = Math.max(area.left, 0) + 2; x < Math.min(area.right, innerWidth); x += 24)
        for (let y = Math.max(area.top, 0) + 2; y < Math.min(area.bottom, innerHeight); y += 24) {
          const hit = document.elementFromPoint(x, y)

          if (hit && cover.contains(hit)) {
            issues.push(`${at}: ${what} at (${Math.round(x)}, ${Math.round(y)})`)
            return
          }
        }
    }

    for (let i = 0; i <= steps; i++) {
      const y = Math.round((max * i) / steps)
      window.scrollTo(0, y)
      const at = `scrollY ${y}`
      const s = sidebar.getBoundingClientRect()
      const c = content.getBoundingClientRect()
      const sticky = getComputedStyle(sidebar).position === 'sticky'
      const topBar = s.width >= innerWidth - 1

      if (sticky && topBar && s.height > innerHeight * 0.15)
        issues.push(`${at}: sticky header takes ${Math.round(s.height)}px of ${innerHeight}px`)
      else if (sticky && !topBar) {
        if (s.right > c.left + 0.5) issues.push(`${at}: sidebar overlaps the main panel`)

        if (s.top < -0.5 || s.bottom > innerHeight + 0.5) issues.push(`${at}: sidebar leaves view`)

        probe(c, sidebar, at, 'sidebar covers the main panel')
      }

      if (stack && inspector && getComputedStyle(inspector).position === 'sticky') {
        const a = inspector.getBoundingClientRect()
        const l = stack.getBoundingClientRect()

        if (a.left < l.right - 0.5) issues.push(`${at}: inspector overlaps the activity column`)

        probe(l, inspector, at, 'inspector covers the activity column')
      }
    }

    window.scrollTo(0, 0)
    return issues
  })
}

test.describe('sticky panels', { tag: '@layout' }, () => {
  for (const name of ['funded', 'send-receipt', 'details-finalized', 'redeem-panel-paid'])
    test(`${name}: the sidebar, phone header and inspector never cover content`, async ({
      wallet,
      page,
      isMobile,
    }) => {
      await screens[name]!(wallet)
      const widths = isMobile || duplicateEngine(test.info()) ? [0] : [0, 1024, 1280, 1600]

      for (const width of widths) {
        if (width) await resize(page, width, 800)

        expect(await stickyCoverage(page), `at ${width || 'project'} width`).toEqual([])
      }
    })
})

// Field to action ------------------------------------------------------------------------------
// A form's action row sits 16px (--space-4) under the bottom of its last field group, whatever
// that group ends with (control, echo, wrapped error or hint), and nothing in a field group sits
// further than 8px (--space-2) from the part above it, so labels, hints and errors read as
// attached to their own field. Measured on the rendered boxes, never on class names.

const fieldToActionPx = 16
const attachedPx = 8

/** Rendered text lines of a block (a hint, or an error callout less its padding). */
function lineCount(block: Locator) {
  return block.evaluate((el) => {
    const style = getComputedStyle(el)
    const text =
      el.getBoundingClientRect().height -
      parseFloat(style.paddingTop) -
      parseFloat(style.paddingBottom)
    return Math.round(text / parseFloat(style.lineHeight))
  })
}

/** The submit button's distance below its form's last field group, and the field gaps. */
function formGeometry(submit: Locator) {
  return submit.evaluate((button) => {
    const fields = [...(button.closest('form')?.querySelectorAll(':scope > .field') ?? [])]
    const last = fields.at(-1)

    if (!last) throw new Error('the submit button is not under a field group')

    const boxes = (field: Element) =>
      [...field.children].map((c) => c.getBoundingClientRect()).filter((r) => r.height > 0)

    // The largest vertical gap between consecutive parts of any field group.
    const gaps = fields.flatMap((field) => {
      const parts = boxes(field)
      return parts.slice(1).map((part, i) => part.top - parts[i]!.bottom)
    })
    const fieldBottom = Math.max(...boxes(last).map((r) => r.bottom))
    return {
      toActions: button.getBoundingClientRect().top - fieldBottom,
      widestInField: Math.max(...gaps),
    }
  })
}

test.describe('field to action', { tag: '@layout' }, () => {
  test('Receive: 16px from the expiry select to Create, a wrapped error attached', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Receive')
    const create = wallet.button('Create payment link')
    const expiry = page.locator('.control', { has: page.locator('#request-expiry') })
    const form = page.locator('form', { has: create })
    await page.locator('#request-amount').fill('ten')
    await create.click()
    await expect(form.getByRole('alert')).toHaveText(
      'Enter a number such as 10.50, without signs or letters.',
    )

    for (const width of [0, 320]) {
      if (width) await resize(page, width, 640)

      const at = `at ${width || 'project'} width`
      const select = (await expiry.boundingBox())!
      const button = (await create.boundingBox())!
      expect(button.y - (select.y + select.height), `${at}: select to button`).toBeCloseTo(
        fieldToActionPx,
        0,
      )

      const geometry = await formGeometry(create)
      expect(geometry.toActions, `${at}: last field to button`).toBeCloseTo(fieldToActionPx, 0)
      expect(geometry.widestInField, `${at}: parts of a field`).toBeLessThanOrEqual(
        attachedPx + 0.5,
      )

      const alert = form.getByRole('alert')
      const error = (await alert.boundingBox())!
      const amount = page.locator('.control', { has: page.locator('#request-amount') })
      const control = (await amount.boundingBox())!
      expect(error.y - (control.y + control.height), `${at}: error under its field`).toBeCloseTo(
        attachedPx,
        0,
      )

      if (width) expect(await lineCount(alert), `${at}: error lines`).toBeGreaterThan(1)
    }
  })

  for (const [nav, title, submit] of [
    ['Deposit', 'Deposit USD', 'Confirm deposit'],
    ['Send', 'Send demoUSD', 'Prepare for review'],
    ['Redeem', 'Redeem to USD', 'Prepare for review'],
  ] as const)
    test(`${title}: the actions keep 16px under the last field, hints and errors attached`, async ({
      wallet,
      page,
    }) => {
      await openForm(wallet, undefined, nav, title)
      const action = wallet.button(submit)

      // Send: a refused recipient adds a wrapped error above the last field's hint.
      if (nav === 'Send') {
        await page.locator('#amount').fill('1')
        await page.locator('#target').fill('0x1234')
        await action.click()
        const target = page.locator('.field', { has: page.locator('#target') })
        await expect(target.getByRole('alert')).toHaveText(/Tempo address/)
      }

      for (const width of [0, 320]) {
        if (width) await resize(page, width, 640)

        const at = `at ${width || 'project'} width`
        const geometry = await formGeometry(action)
        expect(geometry.toActions, `${at}: last field to button`).toBeCloseTo(fieldToActionPx, 0)
        expect(geometry.widestInField, `${at}: parts of a field`).toBeLessThanOrEqual(
          attachedPx + 0.5,
        )

        // On a narrow phone the recipient's refusal and hint both wrap above the actions.
        if (width && nav === 'Send') {
          const target = page.locator('.field', { has: page.locator('#target') })
          expect(await lineCount(target.getByRole('alert')), `${at}: error lines`).toBeGreaterThan(
            1,
          )
          expect(
            await lineCount(target.locator('.field-hint')),
            `${at}: hint lines`,
          ).toBeGreaterThan(1)
        }
      }
    })

  // A disabled submit says why right under its actions row; the field-to-action gap is unchanged.
  for (const [scenario, path, submit, reason] of [
    ['new-wallet', '/send', 'Prepare for review', 'You need a finalized balance to send or redeem.'],
    ['send-review', '/deposit', 'Confirm deposit', /^Your transfer of .+ is still open\./],
    ['deposit-pending', '/redeem', 'Prepare for review', /^Your deposit of .+ is still open\./],
  ] as const)
    test(`${scenario} ${path}: the blocked reason sits under the actions, once, at every width`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(scenario, { path })
      const action = wallet.button(submit)
      await expect(action).toBeDisabled()
      const blocked = page.locator('.form-blocked')
      await expect(blocked).toContainText(reason)
      await expect(action).toHaveAccessibleDescription(reason)

      for (const width of [0, 320]) {
        if (width) await resize(page, width, 640)

        const at = `at ${width || 'project'} width`
        await expect(blocked.filter({ visible: true }), at).toHaveCount(1)
        const geometry = await formGeometry(action)
        expect(geometry.toActions, `${at}: last field to button`).toBeCloseTo(fieldToActionPx, 0)
        const place = await blocked.evaluate((el) => {
          const actions = el.closest('form')!.querySelector('.form-actions')!.getBoundingClientRect()
          const card = el.closest('.composer')!.getBoundingClientRect()
          const r = el.getBoundingClientRect()
          return {
            gap: r.top - actions.bottom,
            inCard: r.left >= card.left - 0.5 && r.right <= card.right + 0.5 && r.bottom <= card.bottom,
            onScreen: r.left >= 0 && r.right <= document.documentElement.clientWidth,
          }
        })
        expect(place.gap, `${at}: under the actions`).toBeGreaterThanOrEqual(0)
        expect(place.gap, `${at}: attached to the actions`).toBeLessThanOrEqual(fieldToActionPx)
        expect(place.inCard, `${at}: inside the form card`).toBe(true)
        expect(place.onScreen, `${at}: on screen`).toBe(true)
        await expectNoGlitches(page)
      }
    })
})

// Skip link ------------------------------------------------------------------------------------

test.describe('skip link', { tag: '@layout' }, () => {

  // The skip link sits above the sticky phone header, and the page title it lands on is visible
  // and clear of that header on every viewport.
  for (const name of ['funded', 'redeem-form', 'not-found', 'deployment-mismatch'])
    test(`${name}: the skip link is fully on screen when focused and lands on the heading`, async ({
      wallet,
      page,
    }) => {
      await screens[name]!(wallet)
      const skip = page.getByRole('button', { name: 'Skip to content' })
      await skip.focus()
      await expect(skip).toBeInViewport({ ratio: 1 })
      expect(await hitTestable(skip), 'nothing covers the focused skip link').toBe(true)
      await page.keyboard.press('Enter')
      const title = page.getByRole('heading', { level: 1 })
      await expect(title).toBeFocused()
      await expect(title).toBeVisible()
      await expect(title).toBeInViewport({ ratio: 1 })
      expect(await hitTestable(title), 'the focused title is not under the header').toBe(true)
    })
})

// Details inspector ----------------------------------------------------------------------------

test.describe('details inspector', { tag: '@layout' }, () => {
  for (const width of [0, 320, 1024, 1280, 1600]) {
    const name = `stays usable when opened from the last history row at ${width || 'project'} width`
    test(name, async ({ wallet, page, isMobile }) => {
      test.skip(!!width && (isMobile || duplicateEngine(test.info())), 'desktop engines only')
      await wallet.open('funded')

      if (width) await resize(page, width, 800)

      await wallet.tab('Transaction history').click()
      const opener = page.getByRole('tabpanel').locator('.activity-row').last().getByRole('button')
      await opener.click()
      const details = wallet.details
      const title = details.locator('.details-head h2')
      await expect(title).toBeFocused()
      await expect(title).toBeInViewport()
      const close = wallet.button('Close details')
      await expect(close).toBeInViewport()
      expect(await hitTestable(close), 'Close details is clickable').toBe(true)
      const link = details.getByRole('link', { name: /View on Tempo Explorer/ })
      await link.scrollIntoViewIfNeeded()
      await expect(link).toBeInViewport()
      expect(await hitTestable(link), 'the end of the inspector is reachable').toBe(true)
      await expectNoGlitches(page)
      await title.focus()
      await page.keyboard.press('Escape')
      await expect(details).toHaveCount(0)
      await expect(opener).toBeFocused()
      await expect(opener, 'restored focus is on screen').toBeInViewport()
    })
  }
})

// Motion ---------------------------------------------------------------------------------------

/** Every transition or animation longer than 10ms, on elements and their pseudo-elements. */
async function motion(page: Page) {
  return page.evaluate(() => {
    const longest = (list: string) => Math.max(...list.split(',').map((v) => parseFloat(v) || 0))
    const found: string[] = []

    if (getComputedStyle(document.documentElement).scrollBehavior === 'smooth')
      found.push('smooth scrolling')

    for (const el of document.querySelectorAll('*'))
      for (const pseudo of [null, '::before', '::after']) {
        const s = getComputedStyle(el, pseudo)

        // Durations only: a delayed instant change (visibility after a collapse) is not motion.
        const seconds = Math.max(
          longest(s.transitionDuration),
          s.animationName === 'none' ? 0 : longest(s.animationDuration),
        )

        if (seconds > 0.01)
          found.push(`${el.tagName.toLowerCase()}.${el.classList[0]}${pseudo ?? ''}`)
      }

    for (const a of document.getAnimations())
      if (Number(a.effect?.getComputedTiming().duration) > 10) found.push('running animation')

    return [...new Set(found)]
  })
}

test.describe('reduced motion', { tag: '@layout' }, () => {
  for (const name of ['signed-out', 'funded', 'menu-open', 'details-finalized', 'redeem-form'])
    test(`${name}: nothing animates when prefers-reduced-motion is set`, async ({
      wallet,
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await screens[name]!(wallet)
      await page.locator('.btn:visible').first().hover()
      expect(await motion(page)).toEqual([])

      // The same page does animate without the preference, so the check above measures something.
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      expect((await motion(page)).length, 'transitions without the preference').toBeGreaterThan(0)
    })
})

// Landing --------------------------------------------------------------------------------------

test.describe('landing', { tag: '@layout' }, () => {
  for (const width of [0, 320, 1024, 1600])
    test(`showcase statement fits its content at ${width || 'project'} width`, async ({
      wallet,
      page,
      isMobile,
    }) => {
      test.skip(!!width && (isMobile || duplicateEngine(test.info())), 'desktop engines only')
      await wallet.open('signed-out')

      if (width) await resize(page, width, 900)

      const issues = await page.evaluate(() => {
        const out: string[] = []
        const panel = document.querySelector('.showcase')!.getBoundingClientRect()
        const area = (a: DOMRect, b: DOMRect) =>
          Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
          Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))

        for (const row of document.querySelectorAll('.statement-row')) {
          const r = row.getBoundingClientRect()
          const name = row.firstElementChild?.textContent ?? '?'

          if (r.left < panel.left - 0.5 || r.right > panel.right + 0.5)
            out.push(`${name}: row leaves the showcase`)

          const parts = [...row.children].map((c) => {
            const range = document.createRange()
            range.selectNodeContents(c)
            return range.getBoundingClientRect()
          })

          for (const [i, a] of parts.entries()) {
            if (a.width && (a.left < r.left - 0.5 || a.right > r.right + 0.5))
              out.push(`${name}: text spills the row`)

            for (const b of parts.slice(i + 1))
              if (area(a, b) > 1) out.push(`${name}: parts overlap in "${row.textContent}"`)
          }
        }

        // The headline stays clear of the drawn scene (on phones it is for readers only).
        const scene = document.querySelector('.landing-art')!.getBoundingClientRect()
        const title = document.querySelector('.showcase h2')!.getBoundingClientRect()

        if (area(scene, title) > 1) out.push('headline overlaps the scene')

        return [...new Set(out)]
      })
      expect(issues).toEqual([])
      await expectNoGlitches(page)
    })
})

// Phone header, menu and quick actions -----------------------------------------------------------

test.describe('phone navigation', { tag: '@layout' }, () => {
  const phone = async (page: Page) => {
    if ((page.viewportSize()?.width ?? 0) > 864) await resize(page, 390, 844)
  }
  const destinations = ['Overview', 'Activity', 'Profile', 'Deposit', 'Send', 'Receive', 'Redeem']

  test('the header menu holds every destination at full size, over a backdrop', async ({
    wallet,
    page,
  }) => {
    await phone(page)

    // Activity has no quick actions, so every name in the open menu is unique on the page.
    await wallet.open('funded', { path: '/activity' })
    const toggle = wallet.button('Menu')
    const backdrop = page.locator('.menu-backdrop')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(wallet.nav).toBeHidden()
    await expect(backdrop).toHaveCount(0)
    await wallet.openMenu()

    // Focus moves to the first destination; every destination is a link in the menu.
    await expect(wallet.nav.getByRole('link', { name: 'Overview', exact: true })).toBeFocused()
    await expect(wallet.nav.getByRole('link')).toHaveText(destinations)
    await expect(wallet.nav.getByRole('link', { name: 'Activity', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    )
    const items = [
      ...destinations.map((name) => wallet.nav.getByRole('link', { name, exact: true })),
      wallet.button('Sign out'),
    ]

    for (const item of items) {
      await expect(item).toBeInViewport({ ratio: 1 })
      const box = (await item.boundingBox())!

      // Phone menu rows meet the 44px touch target, like the quick actions.
      expect(box.height, 'touch target height').toBeGreaterThanOrEqual(44)
      expect(await hitTestable(item)).toBe(true)
    }

    // The backdrop takes the page below the menu (a tap there closes it), and the page holds
    // still behind it.
    await expect(backdrop).toHaveAttribute('aria-hidden', 'true')
    const held = await page.evaluate(() => {
      const root = document.documentElement
      const header = document.querySelector('.sidebar')!.getBoundingClientRect()
      const below = header.bottom < innerHeight - 8
      const hit = document.elementFromPoint(innerWidth / 2, innerHeight - 4)
      const scrim = document.querySelector('.menu-backdrop')!.getBoundingClientRect()
      return {
        below,
        underMenu: !below || !!hit?.closest('.menu-backdrop'),
        fullScreen: scrim.top <= 0 && scrim.left <= 0 && scrim.bottom >= innerHeight,
        locked: root.classList.contains('menu-open') && getComputedStyle(root).overflowY === 'hidden',
      }
    })
    expect(held).toMatchObject({ underMenu: true, fullScreen: true, locked: true })
    await expectNoGlitches(page)

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(wallet.nav).toBeHidden()
    await expect(backdrop).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveClass(/\bmenu-open\b/)
  })

  test('Overview shows its title and four full-size quick-action links under the balance', async ({
    wallet,
    page,
  }) => {
    await phone(page)
    await wallet.open('funded')

    // The page title is visible on phones too, below the header.
    const title = page.getByRole('heading', { level: 1 })
    await expect(title).toHaveText('Overview')
    await expect(title).toBeInViewport({ ratio: 1 })
    expect(await hitTestable(title), 'the title is not under the header').toBe(true)

    const row = page.getByRole('navigation', { name: 'Move money' })
    const links = row.getByRole('link')
    await expect(links).toHaveText(['Deposit', 'Send', 'Receive', 'Redeem'])
    expect(await links.evaluateAll((els) => els.map((el) => el.getAttribute('href')))).toEqual([
      '/deposit',
      '/send',
      '/receive',
      '/redeem',
    ])
    const geometry = await links.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect()
        const range = document.createRange()
        range.selectNodeContents(el)
        const text = range.getBoundingClientRect()
        return {
          top: Math.round(r.top),
          big: r.width >= 44 && r.height >= 44,
          label: text.left >= r.left && text.right <= r.right && text.bottom <= r.bottom,
          onScreen: r.left >= 0 && r.right <= document.documentElement.clientWidth,
        }
      }),
    )
    expect(new Set(geometry.map((g) => g.top)).size, 'one row').toBe(1)
    expect(
      geometry.every((g) => g.big),
      '44×44 touch targets',
    ).toBe(true)
    expect(
      geometry.every((g) => g.label),
      'labels inside their links',
    ).toBe(true)
    expect(
      geometry.every((g) => g.onScreen),
      'all on screen',
    ).toBe(true)
  })

  test('inline row controls keep a 24px target and fields 16px text', async ({ wallet, page }) => {
    await phone(page)
    await wallet.open('funded', { path: '/activity' })
    await wallet.tab('Transaction history').click()
    const controls = await page
      .getByRole('tabpanel')
      .locator('.activity-meta .btn-link, .activity-end .btn-link, .activity-meta a.mono')
      .evaluateAll((els) =>
        els
          .map((el) => ({
            name: (el.textContent ?? '').trim().slice(0, 24),
            height: el.getBoundingClientRect().height,
          }))
          .filter((c) => c.height > 0),
      )
    expect(controls.length, 'inline row controls measured').toBeGreaterThan(0)
    expect(controls.filter((c) => c.height < 24)).toEqual([])

    // Under 16px, iOS zooms the page into a focused field.
    for (const name of ['Deposit', 'Send', 'Receive', 'Redeem']) {
      await wallet.go(name)
      const small = await page.evaluate(() =>
        [...document.querySelectorAll('main input, main select, main textarea')]
          .filter((e) => (e as HTMLElement).offsetParent)
          .map((e) => [e.id, parseFloat(getComputedStyle(e).fontSize)] as const)
          .filter(([, size]) => size < 16),
      )
      expect(small, name).toEqual([])
    }
  })
})
