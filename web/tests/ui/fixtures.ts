// Shared Playwright fixtures for the wallet UI suite.
import { createPrivateKey } from 'node:crypto'
import AxeBuilder from '@axe-core/playwright'
import { test as base, expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { fixedPasskey, fixedWallet, peers } from '../../preview/mock'

export { expect, fixedWallet, peers }

/** First page from the same signed-in preview world as the browser. */
export async function readWallet(page: Page) {
  const response = await page.request.get('/api/wallet', {
    headers: { 'X-Expected-Wallet': fixedWallet },
  })
  expect(response.status()).toBe(200)
  type Row = { id: string; kind: string; state: string }
  type Movement = { block: string; hash: string; direction: string; units: string }
  return (await response.json()) as {
    pending: Row[]
    history: { items: { key: string; request: Row | null; movement: Movement | null }[] }
  }
}

export type Scenario =
  | 'signed-out'
  | 'new-wallet'
  | 'funded'
  | 'long-history'
  | 'deposit-pending'
  | 'deposit-receipt'
  | 'send-review'
  | 'send-hold'
  | 'send-handed-off'
  | 'send-submitted'
  | 'send-receipt'
  | 'send-failed'
  | 'uncertain'
  | 'redeem-review'
  | 'redeem-payout-pending'
  | 'redeem-paid'
  | 'redeem-expired'

export type Passkeys = 'reject' | 'unsupported' | 'virtual' | 'pending'

export type OpenOptions = {

  /** '/' (default) or '/redeem'. */
  path?: string

  /** 'manual' (default) freezes the mock clock until advance(); 'real' lets it run. */
  clock?: 'manual' | 'real'

  /** Fixed start time (ms) for both the mock and the browser clock: deterministic pixels. */
  epoch?: number | undefined

  /** How navigator.credentials behaves. Default 'reject' (user cancels every prompt). */
  passkeys?: Passkeys

  /** What to wait for before returning. Default: the first wallet snapshot or the landing. */
  ready?: 'snapshot' | 'shell' | 'landing' | 'none'
  hash?: string
}

/** A fixed instant for pixel tests: 2026-11-01T12:00:00Z. */
export const EPOCH = Date.UTC(2026, 10, 1, 12)

/** The wallet's destinations: links with their own URLs (web/navigation/router.ts). */
export const destinations = new Set([
  'Overview', 'Activity', 'Profile', 'Deposit', 'Send', 'Receive', 'Redeem',
])

const allowedByDefault = [/status of 401/, /401 \(Unauthorized\)/]

export class Wallet {
  readonly world: string
  private allowed: RegExp[] = [...allowedByDefault]
  readonly errors: string[] = []

  constructor(
    readonly page: Page,
    info: TestInfo,
  ) {
    this.world = `t${info.testId.replace(/[^\w-]/g, '-')}`.slice(0, 80)
    page.on('pageerror', (e) => this.errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error' && !this.allowed.some((r) => r.test(m.text())))
        this.errors.push(`console: ${m.text()}`)
    })
  }

  /** Permit console errors matching this pattern for the rest of the test. */
  allowConsole(pattern: RegExp) {
    this.allowed.push(pattern)
  }

  async open(scenario: Scenario, o: OpenOptions = {}) {
    await stubPasskeys(this.page, o.passkeys ?? 'reject')

    if (o.epoch) await this.page.clock.setFixedTime(new Date(o.epoch))

    const q = new URLSearchParams({
      scenario,
      world: this.world,
      clock: o.clock ?? 'manual',
      toolbar: '0',
      ...(o.epoch && { epoch: String(o.epoch) }),
    })
    await this.page.goto(`${o.path ?? '/'}?${q}${o.hash ?? ''}`)
    await this.ready(o.ready ?? (scenario === 'signed-out' ? 'landing' : 'snapshot'))
  }

  /** Reload the current document (journal and mock world persist). */
  async reload(ready: OpenOptions['ready'] = 'snapshot') {
    await this.page.reload()
    await this.ready(ready)
  }

  async ready(kind: NonNullable<OpenOptions['ready']>) {
    if (kind === 'none') return

    await expect(this.page.locator('main.splash')).toHaveCount(0)

    if (kind === 'landing') await expect(this.button('Create a wallet')).toBeVisible()
    else if (kind === 'shell') await expect(this.page.locator('.app')).toBeVisible()
    else
      // Views with a balance show its block; Activity and Receive show the live status.
      await expect(
        this.page
          .getByText(/^Last confirmed at block \d+\.$/)
          .or(this.page.locator('.sync').getByText('Live', { exact: true }))
          .first(),
      ).toBeVisible()
  }

  /** A control by its exact name: the wallet's destinations are links, the rest buttons. */
  button(name: string) {
    return this.page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
  }

  /** Phones keep navigation and the account in a header menu; open it if it is closed. */
  async openMenu() {
    const toggle = this.button('Menu')

    if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')

      // The panel grows open; measure and tap only once it has settled.
      await this.page.waitForFunction(
        () => !document.querySelector('.sidebar-menu')?.getAnimations().length,
      )
    }
  }

  /** Go to a destination (Overview, Activity or a money view) on any viewport: on phones the
   * money views are also quick actions on Overview, everything else is in the header menu. */
  async go(name: string) {
    if (!(await this.button(name).isVisible())) await this.openMenu()

    await this.button(name).click()
  }

  async signOut() {
    await this.openMenu()
    await this.button('Sign out').click()
  }

  /** The sidebar ("Wallet" navigation). */
  get nav() {
    return this.page.getByRole('navigation', { name: 'Wallet' })
  }

  get operation() {
    return this.page.locator('.operation')
  }

  get review() {
    return this.page.getByRole('region', { name: 'Payment review' })
  }

  get details() {
    return this.page.getByRole('region', { name: 'Operation details' })
  }

  tab(name: 'Pending work' | 'Transaction history') {
    return this.page.getByRole('tab', { name })
  }

  async control(action: string, data?: unknown) {
    const response = await this.page.request.post(`/__preview/${action}`, {
      data: data ?? {},
      failOnStatusCode: false,
    })
    expect(response.status(), `/__preview/${action}`).toBeLessThan(300)
    return response.status() === 204 ? null : ((await response.json()) as Record<string, unknown>)
  }

  async state() {
    return (await (await this.page.request.get('/__preview/state')).json()) as {
      block: string
      prepared: string | null
      journalKey: string
      wallet: string
      signedIn: boolean
    }
  }

  /** Move the mock clock forward (runs scheduled transitions), then ask the app to re-read. */
  async advance(ms: number, refresh = true) {
    await this.control('advance', { ms })

    if (refresh) await this.checkStatus()
  }

  /** Simulates the relay accepting the open prepared operation's signature. */
  async simulateSignature() {
    await this.control('sign')
  }

  /** Click Check status once it is actionable (it is disabled while an action is busy). */
  async checkStatus() {
    const check = this.button('Check status')
    await expect(check).toBeEnabled()
    await check.click()
  }

  /** Assert no uncaught exception or unexpected console error happened so far. */
  expectNoErrors() {
    expect(this.errors, 'unexpected browser errors').toEqual([])
  }
}

// The same panel states exercise pixels, reflow and the accessibility tree.
export const paymentPanelScreens = {
  'deposit-panel-server-only': async (wallet: Wallet, epoch?: number) => {
    await wallet.open('new-wallet', { epoch })
    const row = await wallet.control('pending')
    await wallet.checkStatus()
    await expect(wallet.page.locator('.balance-meta .badge')).toHaveText('1 pending')
    await wallet.go('Deposit')
    await expect(wallet.page.getByRole('region', { name: 'Pending instruction' })).toContainText(
      String(row!.id),
    )
    await expect(wallet.button('Confirm deposit')).toBeDisabled()
  },
  'send-panel-review': async (wallet: Wallet, epoch?: number) => {
    await wallet.open('send-review', { epoch })
    await wallet.go('Send')
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
  },
  // A finished payment shows on its own view with one close mark (and no form under it).
  'redeem-panel-paid': async (wallet: Wallet, epoch?: number) => {
    await wallet.open('redeem-paid', { epoch, path: '/redeem' })
    await expect(wallet.operation.locator('.receipt')).toContainText('Redemption paid')
    await expect(wallet.button('Dismiss receipt')).toBeEnabled()
  },
}

async function stubPasskeys(page: Page, mode: Passkeys) {
  if (mode === 'virtual') return

  await page.addInitScript((mode) => {
    const w = window as unknown as Record<string, unknown>

    if (mode === 'unsupported') {
      w.PublicKeyCredential = undefined
      return
    }

    if (typeof PublicKeyCredential === 'undefined') {
      w.PublicKeyCredential = class {}
    }

    const proto = (w.PublicKeyCredential as { prototype: Record<string, unknown> }).prototype

    if (typeof proto.toJSON !== 'function') proto.toJSON = () => ({})

    const settle =
      mode === 'pending'
        ? () => new Promise(() => {})
        : () => Promise.reject(new DOMException('The user cancelled.', 'NotAllowedError'))

    // Patch the platform object's methods where it exists; otherwise provide a container.
    if (typeof CredentialsContainer !== 'undefined') {
      for (const name of ['create', 'get'])
        Object.defineProperty(CredentialsContainer.prototype, name, {
          configurable: true,
          value: settle,
        })
    } else {
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: { create: settle, get: settle },
      })
    }
  }, mode)
}

/**
 * Chromium only: a CDP virtual authenticator holding the mock's fixed passkey (private key 1),
 * so sign-in and transaction signing run the real WebAuthn code paths end to end.
 */
export async function virtualAuthenticator(page: Page, withFixedCredential = true) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })

  if (withFixedCredential) {
    const hex = fixedPasskey.publicKey.slice(2)
    const b64u = (h: string) => Buffer.from(h, 'hex').toString('base64url')
    const key = createPrivateKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        d: b64u(fixedPasskey.privateKey.toString(16).padStart(64, '0')),
        x: b64u(hex.slice(0, 64)),
        y: b64u(hex.slice(64)),
      },
    })
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: Buffer.from(fixedPasskey.credentialId, 'base64url').toString('base64'),
        isResidentCredential: true,
        rpId: 'localhost',
        privateKey: key.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        userHandle: Buffer.from('demousd-test').toString('base64'),
        signCount: 0,
      },
    })
  }

  return {
    async credentials() {
      return (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials
    },
    async userVerified(value: boolean) {
      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: value })
    },
    /** Delete every credential, as a person removing the site's passkeys would. */
    async clear() {
      await cdp.send('WebAuthn.clearCredentials', { authenticatorId })
    },
  }
}

/** axe-core WCAG 2.2 A/AA plus best practices; returns a readable list of violations. */
export async function accessibilityViolations(page: Page, include?: string) {
  let builder = new AxeBuilder({ page }).withTags([
    'wcag2a',
    'wcag2aa',
    'wcag21a',
    'wcag21aa',
    'wcag22aa',
    'best-practice',
  ])

  if (include) builder = builder.include(include)

  const { violations } = await builder.analyze()
  return violations.map(
    (v) =>
      `${v.id} (${v.impact}): ${v.help}\n` +
      v.nodes.map((n) => `  - ${n.target.join(' ')} :: ${n.failureSummary}`).join('\n'),
  )
}

export type LayoutOptions = { ignore?: string[] }

/**
 * Geometry checks that catch visual glitches without pixel baselines, measured at rest (page at
 * the top): horizontal page scroll; elements off-screen or above the document start; content
 * spilling out of, clipped by or hanging below its box (overflow from empty decorative
 * pseudo-elements and screen-reader-only text is ignored); empty boxes that still draw
 * something; overlapping text; text clipped by an ancestor or lying under a control; fixed
 * overlays (toasts) that hide content the page cannot scroll out from under them; and targets:
 * overlap, coverage at five probe points, and WCAG 2.5.8 size with its spacing and inline
 * exceptions. `ignore` skips elements inside the given selectors.
 */
/**
 * What layoutIssues reports for a long value that ends in an ellipsis: a `span.hex` is one line
 * that elides by design (web/design/components.css), so its overflow is the elision, not a glitch.
 * The wallet's layout suite checks separately that every elided value says so and shows its start.
 */
export const elidedHex = /^(content wider than box \(\d+ > \d+\):|text clipped by) span\.hex\b/

export async function layoutIssues(page: Page, options: LayoutOptions = {}) {
  return page.evaluate((ignore) => {
    const issues: string[] = []
    const root = document.documentElement
    const vw = root.clientWidth

    // Visually hidden on purpose (the sr-only clip pattern, e.g. the phone page title) or
    // off-screen until focused (the skip link; keyboard tests cover it).
    const hiddenCache = new Map<Element, boolean>()
    const clipped = (el: Element | null): boolean => {
      if (!el || el === root) return false

      const known = hiddenCache.get(el)

      if (known !== undefined) return known

      const s = getComputedStyle(el)
      const own = (s.position === 'absolute' && s.clip !== 'auto') || s.clipPath === 'inset(50%)'
      const result = own || clipped(el.parentElement)
      hiddenCache.set(el, result)
      return result
    }
    const skip = (el: Element) =>

      // [data-decoration]: clipped, aria-hidden artwork that bleeds by design (the landing scene).
      el.closest('svg, [hidden], .skip-link, [data-decoration]') !== null ||
      clipped(el) ||
      ignore.some((s) => el.closest(s))
    const shown = (el: Element) => {
      const r = el.getBoundingClientRect()
      return (
        r.width > 0 &&
        r.height > 0 &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      )
    }
    const name = (el: Element) => {
      const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : ''
      return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${text ? ` "${text}"` : ''}`
    }
    const scrolls = (o: string) => o === 'auto' || o === 'scroll'
    const clips = (o: string) => o === 'hidden' || o === 'clip'
    const inScroller = (el: Element, axis: 'overflowX' | 'overflowY') => {
      for (let p = el.parentElement; p && p !== root; p = p.parentElement)
        if (scrolls(getComputedStyle(p)[axis])) return true

      return false
    }

    // Probing targets scrolls inner scrollers; put them back afterwards.
    const scrolled = [...document.body.querySelectorAll('*')]
      .filter((el) => el.scrollTop || el.scrollLeft)
      .map((el) => [el, el.scrollTop, el.scrollLeft] as const)
    window.scrollTo(0, 0)

    // Only out-of-flow pseudo-elements with visible content can spill without moving real content
    // (in-flow ones push it); empty ones such as the stepper connector are decoration.
    const decorativePseudo = (el: Element) =>
      ['::before', '::after'].every((p) => {
        const s = getComputedStyle(el, p)
        const empty = ['none', 'normal', '""'].includes(s.content)
        return empty || !['absolute', 'fixed'].includes(s.position)
      })

    // Extent of real content: descendant boxes plus text (not screen-reader-only text, which is
    // laid out beyond its 1px clip). The bottom uses boxes only: glyphs of tight line-height
    // headings overhang their line boxes by a pixel or two without being clipped.
    const contents = (el: Element) => {
      const real = [...el.querySelectorAll('*')].filter((d) => !clipped(d))
      const boxes = real.map((d) => d.getBoundingClientRect()).filter((r) => r.width && r.height)
      const text = [el, ...real].flatMap((d) =>
        [...d.childNodes].flatMap((n) => {
          if (n.nodeType !== Node.TEXT_NODE) return []

          const range = document.createRange()
          range.selectNodeContents(n)
          return [...range.getClientRects()].filter((r) => r.width > 0)
        }),
      )
      const all = [...boxes, ...text]
      return {
        left: Math.min(...all.map((r) => r.left)),
        right: Math.max(...all.map((r) => r.right)),
        bottom: Math.max(...boxes.map((r) => r.bottom)),
      }
    }
    const area = (a: DOMRect, b: DOMRect) =>
      Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
      Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))

    if (root.scrollWidth > vw + 1)
      issues.push(`page scrolls horizontally (${root.scrollWidth} > ${vw})`)

    const all = [...document.body.querySelectorAll('*')].filter((el) => !skip(el) && shown(el))

    for (const el of all) {
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)

      if (
        (r.right > vw + 1 || r.left < -1) &&
        !inScroller(el, 'overflowX') &&
        s.position !== 'fixed'
      )
        issues.push(
          `outside viewport x=[${Math.round(r.left)},${Math.round(r.right)}]: ${name(el)}`,
        )

      if (r.top + scrollY < -1 && !inScroller(el, 'overflowY'))
        issues.push(`above the document start: ${name(el)}`)

      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) || s.display === 'inline') continue

      const left = r.left + el.clientLeft
      const top = r.top + el.clientTop
      const over = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1
      const inner = over ? contents(el) : null
      const spillsX = !!inner && (inner.right > left + el.clientWidth + 1 || inner.left < left - 1)
      const spillsY = !!inner && inner.bottom > top + el.clientHeight + 1

      if (
        !scrolls(s.overflowX) &&
        el.scrollWidth > el.clientWidth + 1 &&
        el.clientWidth > 0 &&
        (spillsX || !decorativePseudo(el))
      )
        issues.push(`content wider than box (${el.scrollWidth} > ${el.clientWidth}): ${name(el)}`)

      if (el.scrollHeight > el.clientHeight + 1 && !scrolls(s.overflowY) && spillsY)
        issues.push(
          `content ${clips(s.overflowY) ? 'clipped vertically' : 'spills below its box'} ` +
            `(${el.scrollHeight} > ${el.clientHeight}): ${name(el)}`,
        )
    }

    // Empty boxes that still draw something (e.g. a padded, bordered live region with no text
    // peeking out behind a card). Decorative dots are the only intended empty shapes.
    const drawn = (s: CSSStyleDeclaration) =>
      (parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== 'none') ||
      s.boxShadow !== 'none' ||
      s.backgroundImage !== 'none' ||
      !/rgba\(0, 0, 0, 0\)|transparent/.test(s.backgroundColor)

    for (const el of all)
      if (
        !el.children.length &&
        !(el.textContent ?? '').trim() &&
        !['INPUT', 'SELECT', 'TEXTAREA', 'IMG', 'BR'].includes(el.tagName) &&
        !el.matches('.sync-dot') &&
        drawn(getComputedStyle(el))
      )
        issues.push(`empty box still drawn: ${name(el)}`)

    // Text runs at rest: overlapping each other, clipped by an ancestor, or under a control. Only
    // the part an inner scroller leaves visible counts; fixed overlays are checked separately.
    const controls = all.filter((el) =>
      el.matches(
        'a[href], button, input, select, textarea, summary, [role="tab"], ' +
          '[tabindex]:not([tabindex="-1"]):not([role="tabpanel"])',
      ),
    )

    // An inline link wrapped over two lines has a bounding box that covers the text around it.
    const boxes = (el: Element) =>
      getComputedStyle(el).display === 'inline'
        ? [...el.getClientRects()]
        : [el.getBoundingClientRect()]
    const overlay = (el: Element | null) => {
      for (let p = el; p && p !== root; p = p.parentElement)
        if (getComputedStyle(p).position === 'fixed') return p

      return null
    }
    const visiblePart = (el: Element, r: DOMRect) => {
      let [x0, y0, x1, y1] = [r.left, r.top, r.right, r.bottom]

      for (let p: Element | null = el; p && p !== root; p = p.parentElement) {
        const s = getComputedStyle(p)

        if (s.overflowX === 'visible' && s.overflowY === 'visible') continue

        const b = p.getBoundingClientRect()
        x0 = Math.max(x0, b.left + p.clientLeft)
        y0 = Math.max(y0, b.top + p.clientTop)
        x1 = Math.min(x1, b.left + p.clientLeft + p.clientWidth)
        y1 = Math.min(y1, b.top + p.clientTop + p.clientHeight)
      }

      return new DOMRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0))
    }
    const textRuns = () => {
      const runs: { node: Text; r: DOMRect; v: DOMRect; fixed: Element | null }[] = []
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)

      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n as Text
        const parent = t.parentElement

        if (!parent || !t.data.trim() || skip(parent) || !shown(parent)) continue

        const range = document.createRange()
        range.selectNodeContents(t)

        for (const r of range.getClientRects())
          if (r.width > 1 && r.height > 1)
            runs.push({ node: t, r, v: visiblePart(parent, r), fixed: overlay(parent) })
      }

      return runs
    }
    const runs = textRuns()

    // Line boxes of tight display headings overlap by design; glyph cores colliding is the bug.
    const core = (r: DOMRect) =>
      new DOMRect(r.left, r.top + r.height * 0.2, r.width, r.height * 0.6)

    for (const [i, a] of runs.entries()) {
      const words = a.node.data.trim().slice(0, 30)

      for (const b of runs.slice(i + 1))
        if (a.node !== b.node && a.fixed === b.fixed && area(core(a.v), core(b.v)) > 4)
          issues.push(`text overlaps: "${words}" / "${b.node.data.trim().slice(0, 30)}"`)

      for (let p = a.node.parentElement; p && p !== root; p = p.parentElement) {
        const s = getComputedStyle(p)
        const box = p.getBoundingClientRect()
        const x0 = box.left + p.clientLeft
        const y0 = box.top + p.clientTop
        const outX = clips(s.overflowX) && (a.r.left < x0 - 1 || a.r.right > x0 + p.clientWidth + 1)
        const outY =
          clips(s.overflowY) && (a.r.top < y0 - 1 || a.r.bottom > y0 + p.clientHeight + 1)

        if (outX || outY) issues.push(`text clipped by ${name(p)}: "${words}"`)
      }

      for (const control of controls)
        if (
          !control.contains(a.node) &&
          overlay(control) === a.fixed &&
          boxes(control).some((r) => area(a.v, r) > 4)
        )
          issues.push(`text under a control: "${words}" / ${name(control)}`)
    }

    // A fixed overlay may cover content only while the page can scroll it out from underneath:
    // a bottom toast is checked with the page scrolled to its end, a top bar at the start.
    for (const o of all.filter((el) => overlay(el) === el && !overlay(el.parentElement))) {
      window.scrollTo(0, o.getBoundingClientRect().top > innerHeight / 2 ? root.scrollHeight : 0)
      const box = o.getBoundingClientRect()

      for (const run of textRuns())
        if (!run.fixed && area(run.v, box) > 4)
          issues.push(`${name(o)} always hides text "${run.node.data.trim().slice(0, 30)}"`)

      for (const control of controls)
        if (!overlay(control) && area(control.getBoundingClientRect(), box) > 1)
          issues.push(`${name(o)} always hides ${name(control)}`)
    }

    window.scrollTo(0, 0)

    // Targets: WCAG 2.5.8 size (with its spacing and inline exceptions), overlap, coverage.
    const targets = controls.map((el) => {
      const r = el.getBoundingClientRect()
      return { el, r, x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    const small = targets.filter((t) => t.r.width < 24 || t.r.height < 24)
    const circleHits = (x: number, y: number, r: DOMRect) =>
      Math.max(r.left - x, 0, x - r.right) ** 2 + Math.max(r.top - y, 0, y - r.bottom) ** 2 < 144

    for (const t of small) {
      const inline = getComputedStyle(t.el).display === 'inline'
      const others = targets.filter((o) => !o.el.contains(t.el) && !t.el.contains(o.el))
      const spaced =
        others.every((o) => !circleHits(t.x, t.y, o.r)) &&
        small.every((o) => o === t || Math.hypot(o.x - t.x, o.y - t.y) >= 24)

      if (!inline && !spaced)
        issues.push(
          `target under 24×24 without spacing (${Math.round(t.r.width)}×` +
            `${Math.round(t.r.height)}): ${name(t.el)}`,
        )
    }

    for (const [i, a] of targets.entries())
      for (const b of targets.slice(i + 1))
        if (
          !a.el.contains(b.el) &&
          !b.el.contains(a.el) &&
          boxes(a.el).some((x) => boxes(b.el).some((y) => area(x, y) > 1))
        )
          issues.push(`controls overlap: ${name(a.el)} / ${name(b.el)}`)

    const probes = [
      [0.5, 0.5],
      [0.25, 0.25],
      [0.75, 0.25],
      [0.25, 0.75],
      [0.75, 0.75],
    ] as const

    for (const { el } of targets) {
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()

      for (const [fx, fy] of probes) {
        const x = r.left + r.width * fx
        const y = r.top + r.height * fy

        if (x < 0 || y < 0 || x >= vw || y >= innerHeight) continue

        const hit = document.elementFromPoint(x, y)

        if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
          issues.push(`control covered by ${name(hit)}: ${name(el)}`)
          break
        }
      }
    }

    window.scrollTo(0, 0)

    for (const [el, top, left] of scrolled) el.scrollTo(left, top)

    return [...new Set(issues)]
  }, options.ignore ?? [])
}

export async function expectNoLayoutIssues(page: Page, options?: LayoutOptions) {
  expect(await layoutIssues(page, options), 'layout glitches').toEqual([])
}

/**
 * The key that moves focus to the next control. Desktop Safari (and Playwright's WebKit) moves
 * Tab between form fields only; Option+Tab reaches every control, as a Safari user with "Press
 * Tab to highlight each item" would.
 */
export const tabKey = (page: Page) =>
  page.context().browser()?.browserType().name() === 'webkit' ? 'Alt+Tab' : 'Tab'

export type FocusStop = {
  id: number
  label: string
  region: 'skip' | 'sidebar' | 'main' | 'aside' | 'other'
  inView: boolean
  obscured: boolean
  clip: { x: number; y: number; width: number; height: number } | null
}

/**
 * Walks the tab order (or, with `backwards`, Shift+Tab) from the start (end) of the document
 * until focus leaves it or returns to the first stop. Reports a stop whose indicator changes no
 * pixels around the control (`pixels`), focus off-screen or hidden under another element (WCAG
 * 2.4.11, after the engine's scroll-to-focus settles), and a revisit before the end (a trap).
 * `complete` is false when the walk stopped at `max` stops before the end.
 */
export async function keyboardWalk(
  page: Page,
  options: { backwards?: boolean; pixels?: boolean; max?: number } = {},
) {
  const { backwards = false, pixels = true, max = 200 } = options
  const key = `${backwards ? 'Shift+' : ''}${tabKey(page)}`

  // Blurring keeps the sequential-focus starting point where focus was, so start from a
  // temporary focusable at the very start (or end) of the document.
  await page.evaluate((backwards) => {
    const start = document.createElement('span')
    start.tabIndex = 0
    start.dataset.walkStart = ''

    if (backwards) document.body.append(start)
    else document.body.prepend(start)

    start.focus()
  }, backwards)
  const read = () =>
    page.evaluate((): FocusStop | null => {
      const el = document.activeElement

      if (!el || el === document.body || el === document.documentElement) return null

      const w = window as unknown as { walkIds?: WeakMap<Element, number>; walkNext?: number }
      w.walkIds ??= new WeakMap()

      if (!w.walkIds.has(el)) w.walkIds.set(el, (w.walkNext = (w.walkNext ?? 0) + 1))

      const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim()
      const r = el.getBoundingClientRect()
      const cx = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1)
      const cy = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1)
      const hit = document.elementFromPoint(cx, cy)
      const inView = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth
      const [x0, y0] = [Math.max(0, r.left - 6), Math.max(0, r.top - 6)]
      const [x1, y1] = [Math.min(innerWidth, r.right + 6), Math.min(innerHeight, r.bottom + 6)]
      return {
        id: w.walkIds.get(el)!,
        label: `${el.tagName.toLowerCase()} "${name.replace(/\s+/g, ' ').slice(0, 40)}"`,
        region: el.closest('.skip-link')
          ? 'skip'
          : el.closest('.sidebar')
            ? 'sidebar'
            : el.closest('aside, .inspector')
              ? 'aside'
              : el.closest('main')
                ? 'main'
                : 'other',
        inView,
        obscured: inView && !(hit && (hit === el || el.contains(hit) || hit.contains(el))),
        clip: x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null,
      }
    })
  const stops: FocusStop[] = []
  const issues: string[] = []

  for (let i = 0; i < max; i++) {
    await page.keyboard.press(key)

    if (!i) await page.evaluate(() => document.querySelector('[data-walk-start]')?.remove())

    let stop = await read()

    // Engines bring the newly focused control into view asynchronously (iOS animates it).
    if (stop && (!stop.inView || stop.obscured)) {
      await page
        .waitForFunction(
          () => {
            const el = document.activeElement!
            const r = el.getBoundingClientRect()
            const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1)
            const y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1)
            const hit = document.elementFromPoint(x, y)
            return (
              r.bottom > 0 &&
              r.top < innerHeight &&
              !!hit &&
              (hit === el || el.contains(hit) || hit.contains(el))
            )
          },
          undefined,
          { timeout: 2_000 },
        )
        .catch(() => null)
      stop = await read()
    }

    if (!stop || stop.id === stops[0]?.id) return { stops, issues, complete: true }

    if (stops.some((s) => s.id === stop.id)) {
      issues.push(`keyboard trap: back at ${stop.label} before the end of the page`)
      return { stops, issues, complete: true }
    }

    stops.push(stop)

    if (!stop.inView) issues.push(`focus off-screen: ${stop.label}`)
    else if (stop.obscured) issues.push(`focus hidden under another element: ${stop.label}`)

    if (pixels && stop.clip) {
      const focused = await page.screenshot({ clip: stop.clip, caret: 'hide' })
      const active = await page.evaluateHandle(() => document.activeElement)
      await active.evaluate((el) => (el as HTMLElement).blur())
      const blurred = await page.screenshot({ clip: stop.clip, caret: 'hide' })
      await active.evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }))

      if (focused.equals(blurred)) issues.push(`no visible focus indicator: ${stop.label}`)
    }
  }

  // More stops than `max`: not a trap (a trap revisits a stop), just a long page.
  return { stops, issues, complete: false }
}

/**
 * Every keyboard stop shows a visible focus indicator (pixels change around the control), stays
 * on screen and unobscured, and focus never gets trapped. See `keyboardWalk`.
 */
export async function focusIndicatorIssues(page: Page, maxStops = 80) {
  return (await keyboardWalk(page, { max: maxStops })).issues
}

/** A per-test isolated wallet (own mock world). Fails the test on uncaught browser errors. */
export const test = base.extend<{ wallet: Wallet }>({
  wallet: async ({ page }, use, info) => {
    const wallet = new Wallet(page, info)
    await use(wallet)
    wallet.expectNoErrors()
  },
})

export const textOf = async (l: Locator) => ((await l.innerText()) ?? '').trim()
