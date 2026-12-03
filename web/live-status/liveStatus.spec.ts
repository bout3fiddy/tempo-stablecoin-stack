// Live wallet status for the whole signed-in session, against the wallet UI suite's mock world
// and a paused browser clock: checks continue past ten reads until a deposit finalizes, back
// off and recover from failures without Check status, keep running in a background tab, check at
// once on tab or network return (one read at a time), and stop for good at sign-out or expiry.
// None of it creates, signs or submits anything.
// Run: npx playwright test -c web/live-status/playwright.config.ts
import type { Page, Route } from '@playwright/test'
import { expect, test, type Wallet } from '../tests/ui/fixtures'
import { cadence, retryDelayMs } from './liveStatus'

const start = new Date('2026-11-01T12:00:00Z')

type Reads = { started: number; settled: number }

/**
 * Before open(): a paused page clock (only fastForward or a trigger starts a check), an in-page
 * count of the app's GET /api/wallet calls, the delays of armed timers of a second or more (the
 * loop's; these journeys arm no others), and a switch for the tab's visibility. Headless pages
 * are always visible, so the switch overrides document.visibilityState and fires the real event.
 */
async function install(page: Page) {
  await page.clock.install({ time: start })
  await page.clock.pauseAt(new Date(start.getTime() + 60_000))
  await page.addInitScript(() => {
    const reads = { started: 0, settled: 0 }
    const armed = new Map<number, number>()
    const setTimer = window.setTimeout.bind(window)
    const clearTimer = window.clearTimeout.bind(window)
    window.setTimeout = ((run: () => void, delayMs?: number) => {
      if (typeof run !== 'function' || !delayMs || delayMs < 1_000) return setTimer(run, delayMs)

      const timer = setTimer(() => {
        armed.delete(timer)
        run()
      }, delayMs)
      armed.set(timer, delayMs)
      return timer
    }) as typeof window.setTimeout
    window.clearTimeout = ((timer?: number) => {
      if (timer !== undefined) armed.delete(timer)

      clearTimer(timer)
    }) as typeof window.clearTimeout

    let hidden = false
    const original = window.fetch.bind(window)
    const visibility = () => (hidden ? 'hidden' : 'visible')
    Object.defineProperty(Document.prototype, 'visibilityState', { get: visibility })
    Object.defineProperty(Document.prototype, 'hidden', { get: () => hidden })
    Object.assign(window, {
      walletReads: reads,
      loopTimers: () => [...armed.values()],
      setPageHidden: (value: boolean) => {
        hidden = value
        document.dispatchEvent(new Event('visibilitychange'))
      },
    })
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input)

      if (new URL(url, location.href).pathname !== '/api/wallet') return original(input, init)

      reads.started++
      const settle = () => {
        reads.settled++
      }
      const response = original(input, init)
      response.then(settle, settle)
      return response
    }
  })
}

const reads = (page: Page) =>
  page.evaluate(() => ({ ...(window as unknown as { walletReads: Reads }).walletReads }))

/** Delays of the armed long timers: [] while a check runs or after cleanup, else one delay. */
const loopTimers = (page: Page) =>
  page.evaluate(() => (window as unknown as { loopTimers: () => number[] }).loopTimers())

const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    ;(window as unknown as { setPageHidden: (v: boolean) => void }).setPageHidden(value)
  }, hidden)

/** Every non-GET API request the page makes: creates, signatures, submissions, logout. */
function recordWrites(page: Page) {
  const writes: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())

    if (url.pathname.startsWith('/api/') && request.method() !== 'GET')
      writes.push(`${request.method()} ${url.pathname}`)
  })
  return writes
}

/** Waits until every started wallet read has settled, so the clock can move safely. */
async function quiet(page: Page, started: number) {
  await expect.poll(() => reads(page)).toEqual({ started, settled: started })
}

/** Waits until the loop has armed its one timer for `delayMs`, then fires it. */
async function fire(page: Page, delayMs: number) {
  await expect.poll(() => loopTimers(page)).toEqual([delayMs])
  await page.clock.fastForward(delayMs)
}

/**
 * Waits for the loop's one timer, moves the paused clock by exactly `delayMs` in two steps and
 * proves the next automatic check starts at that delay, not before. `followUps` counts the reads
 * the check itself sets off (the wallet reads once more when it sees a payment finish).
 */
async function nextCheckAfter(page: Page, delayMs: number, followUps = 0) {
  await expect.poll(() => loopTimers(page)).toEqual([delayMs])
  const before = await reads(page)
  expect(before.started).toBe(before.settled)
  await page.clock.fastForward(delayMs - 100)
  expect((await reads(page)).started).toBe(before.started)
  await page.clock.fastForward(100)
  await quiet(page, before.started + 1 + followUps)
}

function status(page: Page) {
  const sync = page.locator('.sync')
  return {
    live: sync.getByText('Live', { exact: true }),
    offline: sync.getByText('Offline', { exact: true }),
    unavailable: sync.getByText('Unavailable', { exact: true }),
    paused: sync.getByText('Checks paused', { exact: true }),
  }
}

async function expectLive(page: Page) {
  const s = status(page)
  await expect(s.live).toBeVisible()
  await expect(s.offline).toHaveCount(0)
  await expect(s.unavailable).toHaveCount(0)
  await expect(s.paused).toHaveCount(0)
}

async function expectNothingPrepared(wallet: Wallet) {
  expect((await wallet.state()).prepared).toBeNull()
}

test.describe('live status for the whole session', () => {
  test('checks continue past ten reads until a deposit finalizes, then keep going', async ({
    wallet,
    page,
  }) => {
    await install(page)
    const writes = recordWrites(page)
    await wallet.open('deposit-pending')
    await quiet(page, 1)
    const balance = page.getByRole('region', { name: 'Balance' }).getByRole('heading')
    await expect(wallet.operation).toContainText('Bank credit recorded, mint pending')
    const before = await balance.innerText()

    // Fourteen automatic checks at the visible cadence; the old window paused after ten.
    for (let n = 2; n <= 15; n++) {
      await nextCheckAfter(page, cadence.visibleMs)
      await expectLive(page)
    }

    await expect(page.getByText('Deposit issued')).toHaveCount(0)

    // The mock chain finalizes the deposit; the next automatic check shows it, no click needed:
    // the balance grows and, finished while its owner is on Overview, it leaves nothing there
    // (web/tests/ui/frontend.spec.ts, "a finished payment does not linger").
    await wallet.advance(12_000, false)
    await nextCheckAfter(page, cadence.visibleMs, 1)
    await expect(balance).not.toHaveText(before)
    await expect(page.getByText('No pending operations.')).toBeVisible()
    await expect(wallet.operation).toHaveCount(0)

    // Nothing is pending any more and checks still continue.
    const block = Number((await wallet.state()).block)

    for (let n = 1; n <= 3; n++) {
      await wallet.advance(1_000, false)
      await nextCheckAfter(page, cadence.visibleMs)
      await expect(page.getByText(`Last confirmed at block ${block + n}.`)).toBeVisible()
      await expectLive(page)
    }

    expect(writes).toEqual([])
    await expectNothingPrepared(wallet)
  })

  test('failures back off to a capped delay and recover to Live without Check status', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await install(page)
    const writes = recordWrites(page)
    const s = status(page)

    // The first read fails: nothing was ever read, so the bar says Unavailable, not Live.
    await page.route('**/api/wallet', (route) => route.fulfill({ status: 503 }), { times: 1 })
    await wallet.open('funded', { ready: 'shell' })
    await quiet(page, 1)
    await expect(s.unavailable).toBeVisible()
    await expect(s.live).toHaveCount(0)
    await expect(s.offline).toHaveCount(0)
    await nextCheckAfter(page, retryDelayMs(1))
    await expectLive(page)
    await expect(page.locator('.balance-amount')).toHaveText('42.5 demoUSD')

    // An outage with data on screen: last known data, Offline, and growing but capped delays.
    await wallet.control('outage', { on: true })
    await nextCheckAfter(page, cadence.visibleMs)
    await expect(s.offline).toBeVisible()
    await expect(s.live).toHaveCount(0)

    for (let failures = 2; failures <= 7; failures++) {
      await nextCheckAfter(page, retryDelayMs(failures - 1))
      await expect(s.offline).toBeVisible()
    }

    expect(retryDelayMs(7)).toBe(cadence.retryMaxMs)
    await expect(page.locator('.balance-amount')).toHaveText('42.5 demoUSD')

    // The service returns: the next scheduled retry recovers by itself.
    await wallet.control('outage', { on: false })
    await wallet.advance(1_000, false)
    const block = Number((await wallet.state()).block)
    await nextCheckAfter(page, cadence.retryMaxMs)
    await expect(page.getByText(`Last confirmed at block ${block}.`)).toBeVisible()
    await expectLive(page)
    await expect(page.locator('main > p.notice').first()).toHaveText('')

    // Healthy again: back to the visible cadence, not the retry delay.
    await nextCheckAfter(page, cadence.visibleMs)
    expect(writes).toEqual([])
    await expectNothingPrepared(wallet)
  })

  test('losing the network says Offline at once; its return checks at once', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/ERR_INTERNET_DISCONNECTED|Failed to load resource|Load failed/)
    await install(page)
    const writes = recordWrites(page)
    const s = status(page)
    await wallet.open('funded')
    await quiet(page, 1)
    await expectLive(page)

    await page.context().setOffline(true)
    await expect(s.offline).toBeVisible()
    await expect(s.live).toHaveCount(0)
    expect((await reads(page)).started).toBe(1)

    // Still scheduled while offline; the read fails and the data is marked last known.
    await nextCheckAfter(page, cadence.visibleMs)
    await expect(s.offline).toBeVisible()
    await expect(page.locator('.balance-amount')).toHaveText('42.5 demoUSD')

    // Back online: one read starts with the clock still paused, and the bar returns to Live.
    await wallet.advance(1_000, false)
    const block = Number((await wallet.state()).block)
    await page.context().setOffline(false)
    await quiet(page, 3)
    await expect(page.getByText(`Last confirmed at block ${block}.`)).toBeVisible()
    await expectLive(page)
    await nextCheckAfter(page, cadence.visibleMs)
    expect(writes).toEqual([])
  })

  test('a background tab keeps checking; returning checks once, coalesced with work', async ({
    wallet,
    page,
  }) => {
    await install(page)
    const writes = recordWrites(page)
    await wallet.open('funded')
    await quiet(page, 1)

    // Hidden: the armed check still runs, then checks continue at the background cadence.
    await setHidden(page, true)
    expect((await reads(page)).started).toBe(1)
    await nextCheckAfter(page, cadence.visibleMs)
    await nextCheckAfter(page, cadence.hiddenMs)
    await nextCheckAfter(page, cadence.hiddenMs)

    // Returning reads at once, with the clock still paused.
    await wallet.advance(1_000, false)
    const block = Number((await wallet.state()).block)
    await setHidden(page, false)
    await quiet(page, 5)
    await expect(page.getByText(`Last confirmed at block ${block}.`)).toBeVisible()

    // While a read is held, more triggers start nothing concurrent: one follow-up after it.
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let intercepted = 0
    await page.route('**/api/wallet', async (route) => {
      intercepted++
      await gate
      await route.continue()
    }, { times: 1 })
    await fire(page, cadence.visibleMs)
    await expect.poll(() => intercepted).toBe(1)
    await setHidden(page, true)
    await setHidden(page, false)
    await wallet.checkStatus()
    await setHidden(page, true)
    await setHidden(page, false)
    // Remain inside the HTTP request deadline. A timed-out read would correctly release
    // the queued follow-up, which is not the overlap this assertion is checking.
    await page.clock.fastForward(cadence.visibleMs)
    expect(await reads(page)).toEqual({ started: 6, settled: 5 })
    expect(await loopTimers(page)).toEqual([])
    release()
    await quiet(page, 7)
    await expectLive(page)

    // One timer survives all of that: exactly one check per visible period afterwards.
    await nextCheckAfter(page, cadence.visibleMs)
    await nextCheckAfter(page, cadence.visibleMs)
    expect(writes).toEqual([])
  })

  test('sign-out stops checks for good; a read in flight lands nowhere', async ({
    wallet,
    page,
  }) => {
    await install(page)
    const writes = recordWrites(page)
    await wallet.open('funded')
    await quiet(page, 1)

    const held: Route[] = []
    await page.route('**/api/wallet', (route) => {
      held.push(route)
    })
    await fire(page, cadence.visibleMs)
    await expect.poll(() => held.length).toBe(1)
    await wallet.signOut()
    await expect(wallet.button('Create a wallet')).toBeVisible()

    // The server now answers 401; a live session would report "Session expired".
    await held[0]!.continue()
    await quiet(page, 2)
    await page.clock.fastForward(10 * 60_000)
    await setHidden(page, true)
    await setHidden(page, false)
    expect(await reads(page)).toEqual({ started: 2, settled: 2 })
    expect(await loopTimers(page)).toEqual([])
    await expect(page.getByText(/Session expired/)).toHaveCount(0)
    await expect(wallet.button('Create a wallet')).toBeVisible()
    expect(writes).toEqual(['POST /api/identity/logout'])
  })

  test('an expired session stops checks after its one 401', async ({ wallet, page }) => {
    await install(page)
    const writes = recordWrites(page)
    await wallet.open('funded')
    await quiet(page, 1)

    await wallet.control('expire')
    await nextCheckAfter(page, cadence.visibleMs)
    await expect(page.getByText(/^Session expired\./)).toBeVisible()
    await page.clock.fastForward(10 * 60_000)
    await setHidden(page, true)
    await setHidden(page, false)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    expect(await reads(page)).toEqual({ started: 2, settled: 2 })
    expect(await loopTimers(page)).toEqual([])
    expect(writes).toEqual([])
  })
})
