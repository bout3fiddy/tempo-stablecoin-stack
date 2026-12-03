// Run: node --import tsx web/tests/blockPoll.chromium.ts (requires Playwright Chromium).
// Automatic block advances must update data without a document navigation, a remount of the field
// being edited or a lost focus. Each check is paired with a positive control that proves the probe
// detects the failure it rules out.
//
// By default the wallet is built in memory. BLOCK_POLL_ORIGIN=http://localhost:3000 instead loads
// that running app's own wallet assets and public GET /api/deployment. Either way every other /api
// request is a fixture: no session cookie, passkey, signature, payment write or chain read occurs.
// The anonymous dashboard uses this checkout's web/admin and a controlled ledger change stream.
import assert from 'node:assert/strict'
import { expect, type Browser, type Locator, type Page, type Route } from '@playwright/test'
import { Account } from 'viem/tempo'
import { launch } from '../../tools/local-journey/browser'
import { walletFiles } from './bundle'
import { localOrigin } from '../../tools/local-journey/safety'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HolderDirectory, Report } from '../../server/admin/report'
import { Backing, HolderDirectoryPage, railStatus } from '../admin/Backing'
import { adminDocument, css, liveScript, tabsScript } from '../admin/page'
import { deployment } from '../deployment'
import { m, recipient } from './samples'

const live = process.env.BLOCK_POLL_ORIGIN
const origin = live ? localOrigin(live) : 'http://localhost:4173'
const start = new Date('2026-03-01T00:00:00Z')
const publicKey = ('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296' +
  '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5') as `0x${string}`
const account = Account.fromWebAuthnP256({ id: 'AA', publicKey }, { rpId: 'localhost' })
const hashAt = (block: number) => '0x' + block.toString(16).padStart(64, '0')

type Files = Map<string, string | Buffer>
type Probe = {
  document: string | null
  same: boolean
  focused: boolean
  blurs: number
  removed: number
  value: string | null
  caret: number | null
  disabled: boolean | null
  watched: Record<string, { texts: string[]; mutations: number }>
}
type ProbeState = Pick<Probe, 'blurs' | 'removed' | 'watched'> & { token: string }

async function assets(): Promise<Files> {
  const pin = { ...m, decimals: 6, maxFeeUnits: String(m.maxFeeUnits) }
  // The production wallet, built once per content and shared (web/tests/bundle.ts).
  const files: Files = await walletFiles({ pin })
  files.set('/api/deployment', JSON.stringify(pin))
  return files
}

// Live mode reads only the public pin, so fixture envelopes match the served bundle.
async function served() {
  const response = await fetch(origin + '/api/deployment', {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  })
  assert.equal(response.status, 200, 'GET /api/deployment on the running app')
  return deployment(await response.json())
}

// Marks this document and the field. A navigation drops the window token; a remount replaces the
// node (losing its token and counting a removal); a lost focus counts a blur.
async function arm(field: Locator, watch: string[] = []) {
  await field.evaluate((node, watch) => {
    const state: ProbeState = { token: crypto.randomUUID(), blurs: 0, removed: 0, watched: {} }
    Object.assign(window, { blockPollProbe: state })
    Object.assign(node, { blockPollProbe: state.token })
    node.addEventListener('blur', () => state.blurs++)
    new MutationObserver((records) => {
      for (const record of records)
        for (const removed of record.removedNodes) if (removed.contains(node)) state.removed++
    }).observe(document, { childList: true, subtree: true })

    for (const selector of watch) {
      const target = document.querySelector(selector)

      if (!target) throw Error('Missing ' + selector)

      const log = { texts: [target.textContent ?? ''], mutations: 0 }
      state.watched[selector] = log
      new MutationObserver(() => {
        log.mutations++
        log.texts.push(target.textContent ?? '')
      }).observe(target, { childList: true, characterData: true, subtree: true })
    }
  }, watch)
}

function observe(page: Page, selector: string): Promise<Probe> {
  return page.evaluate((selector) => {
    const state = (window as unknown as { blockPollProbe?: ProbeState }).blockPollProbe
    const node = document.querySelector<HTMLInputElement>(selector)
    const mark = (node as unknown as { blockPollProbe?: string } | null)?.blockPollProbe
    return {
      document: state?.token ?? null,
      same: !!state && mark === state.token,
      focused: !!node && document.activeElement === node,
      blurs: state?.blurs ?? -1,
      removed: state?.removed ?? -1,
      value: node?.value ?? null,
      caret: node?.selectionStart ?? null,
      disabled: node?.disabled ?? null,
      watched: state?.watched ?? {},
    }
  }, selector)
}

function steady(probe: Probe, value: string) {
  assert.ok(probe.document, 'same document: no navigation')
  assert.equal(probe.same, true, 'same field node: no remount')
  assert.equal(probe.removed, 0, 'field never detached')
  assert.equal(probe.focused, true, 'field kept focus')
  assert.equal(probe.blurs, 0, 'field never blurred')
  assert.equal(probe.disabled, false)
  assert.equal(probe.value, value)
  assert.equal(probe.caret, value.length)
}

// Advance the fake clock in small steps until the page's own timer issues the next read.
async function due(page: Page, count: () => number, index: number, step: number) {
  await expect
    .poll(
      async () => {
        if (count() < index) await page.clock.fastForward(step)

        return count()
      },
      { timeout: 15_000 },
    )
    .toBe(index)
}

function navigationCounter(page: Page) {
  let navigations = 0

  // Document loads only: switching views pushes history in the same document.
  page.on('domcontentloaded', () => navigations++)
  return () => navigations
}

// ---------------------------------------------------------------- wallet and redemption

async function walletFixture(page: Page, files: Files | null, token: `0x${string}`) {
  const reads: Route[] = [],
    unexpected: string[] = [],
    scripts = new Set<string>()
  const navigations = navigationCounter(page)
  page.on('response', (response) => {
    const url = new URL(response.url())

    if (url.origin === origin && url.pathname.endsWith('.js'))
      scripts.add(`${url.pathname} ${response.status()}`)
  })
  await page.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname

    if (url.origin === origin && req.method() === 'GET') {
      const api = path.startsWith('/api/')

      // Running app: its own static files and public pin only.
      if (!files && (!api || path === '/api/deployment')) return route.continue()

      if (files) {
        const body = files.get(path === '/' || path === '/redeem' ? '/index.html' : path)

        if (body !== undefined) {
          const contentType = path.endsWith('.js')
            ? 'text/javascript'
            : path.endsWith('.css')
              ? 'text/css'
              : api
                ? 'application/json'
                : 'text/html'
          return route.fulfill({ body, contentType })
        }

        if (path === '/favicon.ico') return route.fulfill({ status: 204 })
      }

      if (path === '/api/identity/session')
        return route.fulfill({ json: { credentialId: 'AA', publicKey, wallet: account.address } })

      if (path === '/api/wallet' && req.headers()['x-expected-wallet'] === account.address) {
        reads.push(route)
        return // Each test step releases its own read.
      }
    }

    unexpected.push(`${req.method()} ${path}`)
    return route.abort()
  })

  // The first page of the unified history: one credit per block from 8, newest first, 25 a page.
  function snapshot(block: number, pending: unknown[] = []) {
    const items: object[] = []

    for (let at = block; at >= 8 && items.length < 26; at--)
      items.push({
        key: `log:${hashAt(at)}:0`,
        request: null,
        movement: {
          hash: hashAt(at),
          logIndex: '0',
          block: String(at),
          direction: 'incoming',
          units: '1000000',
          counterparty: recipient,
        },
      })

    const more = items.length > 25
    const last = block - 24
    return {
      owner: account.address,
      chainId: m.chainId,
      token,
      finalized: { block: String(block), balanceUnits: '9000000' },
      pending,
      history: {
        block: String(block),
        items: items.slice(0, 25),
        next: more ? `1.${last}.0.0.0.00000000-0000-0000-0000-000000000000` : null,
      },
    }
  }

  return {
    navigations,
    scripts,
    count: () => reads.length,
    async read(index: number) {
      await expect.poll(() => reads.length).toBe(index)
      return reads[index - 1]!
    },
    async release(index: number, block: number, pending: unknown[] = []) {
      await (await this.read(index)).fulfill({ json: snapshot(block, pending) })
    },
    verify() {
      assert.deepEqual(unexpected, [], 'no request outside the read-only fixture')
    },
  }
}

type WalletFixture = Awaited<ReturnType<typeof walletFixture>>

// One automatic block advance: wait for the page's own timer, type while the read is in flight,
// then release the next finalized block.
async function walletAdvance(
  page: Page,
  f: WalletFixture,
  index: number,
  block: number,
  keys: string,
) {
  await due(page, f.count, index, 1000)
  await page.keyboard.type(keys) // Lands only if the field still owns focus.
  await f.release(index, block)
}

async function open(browser: Browser, path: string, files: Files | null, token: `0x${string}`) {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const f = await walletFixture(page, files, token)
  await page.clock.install({ time: start })
  await page.clock.pauseAt(new Date(start.getTime() + 60_000))
  await page.goto(origin + path)
  await f.release(1, 10)
  return { page, f }
}

async function wallet(browser: Browser, files: Files | null, token: `0x${string}`) {
  const { page, f } = await open(browser, '/', files, token)
  const destinations = new Set(['Overview', 'Activity', 'Deposit', 'Send', 'Receive', 'Redeem'])
  const button = (name: string) =>
    page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
  const notice = page.locator('main > p.notice').first() // The wallet's, not the app shell's.
  await expect(page.getByText('Last confirmed at block 10.')).toBeVisible()
  await button('Deposit').click()
  const amount = page.getByLabel('Amount in USD', { exact: true })
  await amount.fill('2.')
  await expect(amount).toBeFocused()
  await arm(amount)

  await walletAdvance(page, f, 2, 11, '7')
  await expect(page.getByText('Last confirmed at block 11.')).toBeVisible()
  steady(await observe(page, '#amount'), '2.7')

  await walletAdvance(page, f, 3, 12, '5')
  await expect(page.getByText('Last confirmed at block 12.')).toBeVisible()
  await expect(notice).toHaveText('')
  steady(await observe(page, '#amount'), '2.75')
  await expect(button('Confirm deposit')).toBeEnabled()
  assert.equal(f.navigations(), 1, 'only the initial document load')

  // Positive control: closing and reopening the form remounts the field in the same document.
  await button('Back').click()
  await button('Deposit').click()
  const remounted = await observe(page, '#amount')
  assert.ok(remounted.document, 'remount is not a navigation')
  assert.equal(remounted.same, false, 'probe detects a replaced field')
  assert.ok(remounted.removed >= 1, 'probe detects the detached field')
  assert.equal(remounted.value, '', 'a remount loses the draft')
  assert.equal(f.navigations(), 1)
  f.verify()
  await page.close()
  return f.scripts
}

async function redemption(browser: Browser, files: Files | null, token: `0x${string}`) {
  const { page, f } = await open(browser, '/redeem', files, token)
  const form = page.getByRole('region', { name: 'Redeem to USD' })
  const prepare = form.getByRole('button', { name: 'Prepare for review', exact: true })
  const status = page.locator('main > p.notice').first() // The wallet's, not the app shell's.
  await expect(prepare).toBeEnabled()
  await form.getByLabel('Bank account').selectOption('fake:savings')
  const amount = form.getByLabel('Amount in demoUSD')
  await amount.fill('3.')
  await expect(amount).toBeFocused()
  await arm(amount)

  // A later timer read proves the earlier read was consumed, and an empty status proves it was
  // accepted rather than reported as unavailable.
  await walletAdvance(page, f, 2, 11, '0')
  await due(page, f.count, 3, 1000)
  await expect(status).toHaveText('')
  steady(await observe(page, '#amount'), '3.0')
  await page.keyboard.type('0')
  await f.release(3, 12)
  await due(page, f.count, 4, 1000)
  await expect(status).toHaveText('')
  steady(await observe(page, '#amount'), '3.00')
  await expect(form.getByLabel('Bank account')).toHaveValue('fake:savings')
  await expect(prepare).toBeEnabled()

  // A third finalized block that opens other work visibly disables Prepare and says why,
  // proving this view applies snapshots, while the field keeps its draft.
  const work = { id: crypto.randomUUID(), kind: 'deposit', state: 'funded', units: '1000000' }
  await f.release(4, 13, [work])
  await expect(prepare).toBeDisabled()
  await expect(form.getByText('Wait for your pending payment to finish.')).toBeVisible()
  steady(await observe(page, '#amount'), '3.00')
  assert.equal(f.navigations(), 1, 'only the initial document load')
  f.verify()

  // Positive control: a reload is a real document navigation, and the probe sees it.
  await page.reload()
  await expect.poll(() => f.navigations()).toBe(2)
  const navigated = await observe(page, '#amount')
  assert.equal(navigated.document, null, 'probe detects a new document')
  f.verify()
  await page.close()
  return f.scripts
}

// ---------------------------------------------------------------- operator live report

// A clean report at one block; `cash` moves the figures so a change can be told from a new block.
function reportAt(block: number, cash = 31_451): Report {
  const supply = String(cash * 10_000)
  return {
    state: 'available',
    pin: { number: String(block), hash: hashAt(block) as `0x${string}` },
    chainId: m.chainId,
    token: m.token,
    explorerBase: 'https://explore.testnet.tempo.xyz',
    head: String(block + 2),
    lag: '2',
    sources: [],
    sourceCounts: { total: '0', open: '0', openListed: 0, discrepancies: '0' },
    observations: [],
    holdings: [{ wallet: recipient, role: 'user', units: supply }],
    sourcesNext: null,
    truncated: { sources: false, observations: false, holdings: false },
    cashCents: String(cash),
    postPinDebitCents: '0',
    fundedCents: '0',
    unpaidCents: '0',
    unclaimedCents: '0',
    exceptionCount: '0',
    supplyUnits: supply,
    liabilityUnits: supply,
    differenceUnits: '0',
    externalLiabilityUnits: supply,
    unattributedUnits: '0',
    feeUnits: '0',
    issues: [],
    lp: {
      poolId: hashAt(1) as `0x${string}`,
      shares: '1',
      totalShares: '2',
      owner: recipient,
      validatorToken: m.sponsor,
    },
  }
}

const backing = (r: Report) => renderToStaticMarkup(createElement(Backing, { report: r }))

// 150 holders at whatever block the page asks for: two directory pages of up to 100.
const directoryHolders = Array.from(
  { length: 150 },
  (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}` as `0x${string}`,
)

function directoryAt(query: URLSearchParams, latest: number) {
  const [number, hash] = query.get('at')!.split('.') as [string, `0x${string}`]
  const after = query.get('after')
  const rest = directoryHolders.filter((w) => !after || w > after)
  const shown = rest.slice(0, 100)
  const page: HolderDirectory = {
    state: 'available',
    pin: { number, hash },
    latest: { number: String(latest), hash: hashAt(latest) as `0x${string}` },
    total: String(directoryHolders.length),
    offset: String(directoryHolders.length - rest.length),
    holdings: shown.map((wallet) => ({ wallet, role: 'external', units: '10000' })),
    next: rest.length > shown.length ? shown.at(-1)! : null,
    supplyUnits: '1500000',
  }
  return renderToStaticMarkup(createElement(HolderDirectoryPage, { page, after }))
}

// The served console (this checkout's Backing, tabs.js and live.js) on fixture responses. Each
// /admin/events request is held and answered with one ledger event when the test chooses.
async function adminFixture(page: Page) {
  const streams: Route[] = [],
    reports: Route[] = [],
    directory: string[] = [],
    unexpected: string[] = []
  const state = { latest: 100 }

  // Tabs replace the URL hash by design; count document loads, not URL changes.
  let loads = 0
  page.on('domcontentloaded', () => loads++)
  const first = reportAt(100)
  const files: Record<string, [string, string]> = {
    '/admin': [adminDocument(backing(first), railStatus(first), false), 'text/html'],
    '/admin/page.css': [css, 'text/css'],
    '/admin/tabs.js': [tabsScript, 'text/javascript'],
    '/admin/live.js': [liveScript, 'text/javascript'],
  }
  await page.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname

    if (url.origin === origin && req.method() === 'GET') {
      const file = files[path]

      if (file) return route.fulfill({ body: file[0], contentType: file[1] })

      if (path === '/favicon.ico') return route.fulfill({ status: 204 })

      if (path === '/admin/events') return void streams.push(route)

      if (path === '/admin/report') return void reports.push(route)

      if (path === '/admin/holders') {
        directory.push(url.search)
        const body = directoryAt(url.searchParams, state.latest)
        return route.fulfill({ body, contentType: 'text/html' })
      }
    }

    unexpected.push(`${req.method()} ${path}`)
    return route.abort()
  })
  return {
    streams,
    reports,
    directory,
    state,
    loads: () => loads,

    // One ledger event on the oldest held stream; the browser reconnects after it ends.
    async event(version: string) {
      await expect.poll(() => streams.length).toBeGreaterThan(0)
      await streams.shift()!.fulfill({
        contentType: 'text/event-stream',
        body: `retry: 1\nevent: ledger\ndata: ${version}\n\n`,
      })
    },
    verify() {
      assert.deepEqual(unexpected, [], 'no request outside the fixture')
    },
  }
}

// The marked node is still the focused, attached element of the same document.
function kept(probe: Probe) {
  assert.ok(probe.document, 'same document: no navigation')
  assert.equal(probe.same, true, 'same node: no remount')
  assert.equal(probe.removed, 0, 'never detached')
  assert.equal(probe.focused, true, 'kept focus')
  assert.equal(probe.blurs, 0, 'never blurred')
}

async function admin(browser: Browser) {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const f = await adminFixture(page)
  const asOf = page.locator('.as-of strong')
  const live = page.locator('[data-live]')
  const tab = page.getByRole('tab', { name: 'Balance sheet', exact: true })
  await page.clock.install({ time: start })
  await page.clock.pauseAt(new Date(start.getTime() + 60_000))
  await page.goto(origin + '/admin')
  await expect(page.getByRole('link', { name: 'Sign out', exact: true })).toHaveAttribute('href', '/')
  await expect(asOf).toHaveText('100')

  // The operator opens a balance sheet line and leaves keyboard focus on its tab.
  await tab.click()
  await page.locator('#line-supply > summary').click()
  await tab.focus()
  await arm(tab, ['[data-region="asof"]'])

  // Fetch report `index`, advancing the page clock until the page's own throttle lets it go.
  async function report(index: number) {
    await due(page, () => f.reports.length, index, 1000)
    return f.reports[index - 1]!
  }

  const html = (r: Report) => ({ body: backing(r), contentType: 'text/html' })

  // A new block alone: the regions swap in place, quietly, and the tab keeps focus.
  await f.event('v101')
  await (await report(1)).fulfill(html(reportAt(101)))
  await expect(asOf).toHaveText('101')
  kept(await observe(page, '#tab-sheet'))
  await expect(page.locator('#line-supply')).toHaveAttribute('open', '')
  await expect(live).toHaveText('')

  // Changed figures are announced; a positive control for the quiet case above.
  await f.event('v102')
  await (await report(2)).fulfill(html(reportAt(102, 31_551)))
  await expect(asOf).toHaveText('102')
  await expect(live).toHaveText('Updated to block 102.')
  kept(await observe(page, '#tab-sheet'))

  // A failed fetch leaves the page as it was; the next block recovers.
  await f.event('v103')
  await (await report(3)).fulfill({ status: 503, json: { error: 'Operator report unavailable' } })
  await f.event('v104')
  await (await report(4)).fulfill(html(reportAt(104, 31_551)))
  await expect(asOf).toHaveText('104')
  const steadyTab = await observe(page, '#tab-sheet')
  kept(steadyTab)
  assert.ok(
    steadyTab.watched['[data-region="asof"]']!.texts.every((t) => !t.includes('103')),
    'a failed fetch changes nothing',
  )

  // Focus inside a swapped region returns to the same control in the new markup.
  await page.locator('#line-supply > summary').focus()
  await f.event('v105')
  await (await report(5)).fulfill(html(reportAt(105, 31_551)))
  await expect(asOf).toHaveText('105')
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches('#line-supply > summary')),
    true,
    'focus restored inside the swapped region',
  )
  await expect(page.locator('#line-supply')).toHaveAttribute('open', '')
  assert.equal(f.loads(), 1, 'only the initial document load')

  // Holder directory: one page at a time at the report's block. A live update keeps the page,
  // says the report moved on, and keeps focus on the same control.
  const rows = page.locator('[data-directory-wallet]')
  await page.getByRole('tab', { name: 'Holders', exact: true }).click()
  await page.getByRole('link', { name: 'Browse all holders', exact: true }).click()
  await expect(page.locator('#holder-directory-title')).toBeFocused()
  await expect(rows).toHaveCount(100)
  await expect(page.getByText('Holders 1–100 of 150, by address.', { exact: false })).toBeVisible()
  await page.getByRole('link', { name: 'Next holders', exact: true }).click()
  await expect(rows).toHaveCount(50)
  await expect(page.getByText('End of holders.', { exact: true })).toBeVisible()
  const firstHolders = page.getByRole('link', { name: 'First holders', exact: true })
  await firstHolders.focus()
  f.state.latest = 106
  await f.event('v106')
  await (await report(6)).fulfill(html(reportAt(106, 31_551)))
  await expect(asOf).toHaveText('106')
  await expect(page.getByText('this list stays at block 105', { exact: false })).toBeVisible()
  await expect(rows).toHaveCount(50)
  await expect(rows.first()).toHaveAttribute('data-directory-wallet', directoryHolders[100]!)
  await expect(firstHolders).toBeFocused()
  assert.ok(
    f.directory.length >= 3 && f.directory.every((q) => q.startsWith(`?at=105.${hashAt(105)}`)),
    'every directory read stays at the block it was opened at',
  )
  assert.equal(f.loads(), 1, 'only the initial document load')

  // Hidden documents neither listen nor fetch; on return one fetch finds the session expired.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.fastForward(60_000)
  assert.equal(f.reports.length, 6, 'no fetch while hidden')
  await page.evaluate(() => {
    delete (document as unknown as { hidden?: boolean }).hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await (await report(7)).fulfill({ status: 401, json: { error: 'Operator session required' } })
  await expect(live).toHaveText('Signed out. Reload to sign in.')
  assert.equal(f.loads(), 1, 'only the initial document load')
  f.verify()
  await page.close()
}

const files = live ? null : await assets()
const token = live ? (await served()).token : m.token
const browser = await launch(origin)

try {
  const scripts = new Set([
    ...(await wallet(browser, files, token)),
    ...(await redemption(browser, files, token)),
  ])
  await admin(browser)
  console.log(`Wallet assets: ${live ? origin : 'in-memory build'}; ${[...scripts].join(', ')}`)
  console.log('Wallet, redemption and operator block poll regression passed.')
} finally {
  await browser.close()
}
