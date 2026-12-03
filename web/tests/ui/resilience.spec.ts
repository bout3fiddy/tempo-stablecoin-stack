// Resilience: outages, stale and out-of-order snapshots, background polls under a fake clock,
// resizes, reloads and history navigation never lose data, focus, the open details or a draft.
// The session keeps checking with bounded backoff; while a Check status read is out the status
// line says "Checking…" and a second press queues one follow-up read. A read failure says what is
// unavailable and why, once, and never warns about paying again (a read never risks a payment). Finished operations are never asked about again; work
// in flight (the saved instruction and open details) follows each poll, and an operation that
// turns final has the balance re-read at once.
import type { APIResponse, Locator, Page, Route } from '@playwright/test'
import { expect, peers, readWallet, test, textOf, type Wallet } from './fixtures'

const start = new Date('2026-11-01T12:00:00Z')
const unavailable503 = 'Service or demoUSD sponsorship unavailable. Check the saved request later.'
const lastKnown = 'Showing last known wallet data.'
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

type Reads = { started: number; settled: number }

/**
 * Before open(): a paused fake clock (so only Check status or nextRead() polls) and an in-page
 * count of the app's GET /api/wallet calls.
 */
async function fakeClock(page: Page) {
  await page.clock.install({ time: start })
  await page.clock.pauseAt(new Date(start.getTime() + 60_000))
  await page.addInitScript(() => {
    const reads = { started: 0, settled: 0 }
    const original = window.fetch.bind(window)
    Object.assign(window, { walletReads: reads })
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

/** Runs the fake clock until the poll window's next automatic wallet read has settled. */
async function nextRead(page: Page) {
  const target = (await reads(page)).started + 1
  await expect
    .poll(
      async () => {
        const r = await reads(page)

        // Jump only between reads: a long jump during one would fire its AbortSignal.timeout.
        if (r.started < target && r.started === r.settled) await page.clock.fastForward(5_000)

        return r.settled
      },
      { intervals: [50], timeout: 20_000 },
    )
    .toBe(target)
}

/** Counts blurs and detachments of a field, to prove it was never remounted or unfocused. */
async function arm(field: Locator) {
  await field.evaluate((node) => {
    const probe = { blurs: 0, removed: 0 }
    Object.assign(window, { fieldProbe: probe })
    node.addEventListener('blur', () => probe.blurs++)
    new MutationObserver((records) => {
      for (const record of records)
        for (const removed of record.removedNodes) if (removed.contains(node)) probe.removed++
    }).observe(document.body, { childList: true, subtree: true })
  })
}

const probe = (page: Page) =>
  page.evaluate(() => ({
    ...(window as unknown as { fieldProbe: { blurs: number; removed: number } }).fieldProbe,
  }))

async function steady(field: Locator, node: Awaited<ReturnType<Locator['elementHandle']>>) {
  const page = field.page()
  const value = await field.inputValue()
  await expect(field).toBeFocused()
  expect(await field.evaluate((n: HTMLInputElement) => [n.selectionStart, n.selectionEnd])).toEqual(
    [value.length, value.length],
  )
  expect(await node!.evaluate((n) => n.isConnected && n === document.activeElement)).toBe(true)
  expect(await probe(page)).toEqual({ blurs: 0, removed: 0 })
}

const head = async (wallet: Wallet) => Number((await wallet.state()).block)

const historyKeys = async (page: Page) => (await readWallet(page)).history.items.map((i) => i.key)

async function expectHistory(panel: Locator, keys: string[]) {
  expect(keys.length).toBeGreaterThan(0)
  await expect
    .poll(() =>
      panel
        .locator('.activity-row')
        .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-entry'))),
    )
    .toEqual(keys)
}

function screen(page: Page) {
  const balance = page.getByRole('region', { name: 'Balance' })
  const activity = page.getByRole('region', { name: 'Activity', exact: true })
  return {
    note: page.locator('main > p.notice').first(),
    balance,
    amount: balance.getByRole('heading', { level: 2 }),
    stale: balance.getByText('Showing last known data', { exact: true }),
    confirmed: (block: number) =>
      page.getByText(`Last confirmed at block ${block}.`, { exact: true }),
    paused: page.locator('.sync').getByText('Checks paused', { exact: true }),
    live: page.locator('.sync').getByText('Live', { exact: true }),
    lastKnown: page.locator('.sync').getByText('Offline', { exact: true }),
    // A disabled submit says why right under it.
    blocked: page.locator('.form-blocked'),
    historyPanel: activity.locator('[role="tabpanel"]').nth(1),
    pendingPanel: activity.locator('[role="tabpanel"]').nth(0),
  }
}

test.describe('wallet outage', () => {
  test('an outage keeps the last balance and rows, marked stale; recovery clears it', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    const block = await head(wallet)
    await expect(s.note).toHaveText('')
    await wallet.tab('Transaction history').click()
    const keys = await historyKeys(page)
    await expectHistory(s.historyPanel, keys)

    wallet.allowConsole(/status of 503/)
    await wallet.control('outage', { on: true })
    await wallet.advance(30_000) // A newer block exists but cannot be read.
    await expect(s.note).toHaveText(`Wallet update unavailable. ${lastKnown} ${unavailable503}`)
    await expect(s.note.getByRole('button', { name: 'Dismiss message' })).toBeVisible()
    await expect(s.note).not.toContainText('do not pay again')
    await expect(s.stale).toBeVisible()
    await expect(s.lastKnown).toBeVisible()
    await expect(s.live).toHaveCount(0)
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expect(s.confirmed(block)).toBeVisible()
    await expect(page.getByText(`Last confirmed at block ${block}.`, { exact: true })).toBeVisible()
    await expect(s.historyPanel.locator('.activity-note')).toHaveText(
      'Showing wallet history as of the last successful check.',
    )
    await expectHistory(s.historyPanel, keys)
    await expect(s.historyPanel.getByText('Received 12 demoUSD', { exact: true })).toBeVisible()
    await wallet.tab('Pending work').click()
    await expect(s.pendingPanel.locator('.activity-note')).toHaveText(
      'Showing last known pending work.',
    )
    await expect(s.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')

    // Repeated failures change nothing and never zero the balance or empty the lists.
    await wallet.advance(30_000)
    await wallet.checkStatus()
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expect(s.confirmed(block)).toBeVisible()
    await expect(page.getByRole('heading', { name: /^0 demoUSD$/ })).toHaveCount(0)
    await expect(page.locator('.activity-empty', { hasText: /unavailable\.$/ })).toHaveCount(0)
    await expectHistory(s.historyPanel, keys)

    await wallet.control('outage', { on: false })
    await wallet.checkStatus()
    await expect(s.confirmed(block + 60)).toBeVisible()
    await expect(s.note).toHaveText('')
    await expect(s.stale).toHaveCount(0)
    await expect(s.lastKnown).toHaveCount(0)
    await expect(s.live).toBeVisible()
    await expect(page.locator('.activity-note')).toHaveCount(0)
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expectHistory(s.historyPanel, keys)
  })

  test('a first read that fails shows "waiting" and "unavailable", then recovers', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await fakeClock(page)

    // Loading a scenario resets the outage flag, so turn it on as the first wallet read leaves.
    await page.route(
      '**/api/wallet',
      async (route) => {
        await wallet.control('outage', { on: true })
        await route.continue()
      },
      { times: 1 },
    )
    await wallet.open('funded', { ready: 'shell' })
    const s = screen(page)
    await expect(s.note).toHaveText(`Wallet update unavailable. ${unavailable503}`)
    await expect(s.amount).toHaveText('— demoUSD')
    await expect(s.balance).toContainText('Waiting for a finalized balance.')
    await expect(page.getByText(/^Last confirmed at block/)).toHaveCount(0)
    await expect(page.locator('.sync')).not.toContainText(/Block \d/)

    // Nothing was ever read, so nothing claims to be "last known".
    await expect(s.stale).toHaveCount(0)
    await expect(s.lastKnown).toHaveCount(0)
    await expect(s.historyPanel.locator('.activity-empty')).toHaveText([
      'Transaction history unavailable.',
    ])
    await expect(page.locator('.activity-note')).toHaveCount(0)
    await expect(s.pendingPanel.locator('.activity-empty')).toHaveText('Pending work unavailable.')

    // Pending work is unknown, so no new instruction can start, and the form says why under
    // its disabled button.
    await wallet.go('Deposit')
    await expect(wallet.button('Confirm deposit')).toBeDisabled()
    await expect(s.blocked).toHaveCount(1)
    await expect(s.blocked).toBeVisible()
    await expect(s.blocked).toHaveText('Wallet data is unavailable. Payments resume once it loads.')
    await expect(wallet.button('Confirm deposit')).toHaveAttribute(
      'aria-describedby',
      (await s.blocked.getAttribute('id'))!,
    )

    await wallet.checkStatus()
    await expect(s.note).toHaveText(`Wallet update unavailable. ${unavailable503}`)
    await expect(s.amount).toHaveText('— demoUSD')

    await wallet.control('outage', { on: false })
    await wallet.checkStatus()
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expect(s.confirmed(await head(wallet))).toBeVisible()
    await expect(s.note).toHaveText('')
    await expectHistory(s.historyPanel, await historyKeys(page))
    await expect(page.locator('.activity-empty p')).toHaveText(['No pending operations.'])
    await expect(s.blocked).toHaveCount(0)
    await expect(wallet.button('Confirm deposit')).toBeEnabled()
  })

  test('a lost connection reads as one, said once, never as a payment risk', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/Failed to load resource|Failed to fetch|network connection/i)
    await fakeClock(page)
    await wallet.open('send-submitted')
    const s = screen(page)
    const block = await head(wallet)
    const id = await textOf(wallet.operation.locator(':scope > p.mono'))
    const badge = wallet.operation.locator('.operation-head .badge')
    await expect(badge).toHaveText('Submitted, awaiting finality')

    // Both reads fail without an answer from the service.
    await page.route('**/api/wallet', (route) => route.abort('internetdisconnected'))
    await page.route(`**/api/operations/${id}`, (route) => route.abort('internetdisconnected'))
    await wallet.checkStatus()
    await expect(s.note).toContainText('Latest status unavailable.')
    await expect(s.note).toContainText(`Wallet update unavailable. ${lastKnown}`)
    await expect(s.note).toContainText('Check your connection.')
    await expect(s.note).not.toContainText('do not pay again')

    // Each sentence once, however many reads failed for the same reason.
    const sentences = (await textOf(s.note.locator('span'))).split(/(?<=\.)\s+/).filter(Boolean)
    expect(sentences, 'no sentence twice').toEqual([...new Set(sentences)])

    // What was known stays: balance, saved instruction and its status, marked stale.
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expect(s.confirmed(block)).toBeVisible()
    await expect(s.stale).toBeVisible()
    await expect(badge).toHaveText('Submitted, awaiting finality')
    await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(id)

    // Dismissed, it stays away while the same message holds; recovery clears it.
    await s.note.getByRole('button', { name: 'Dismiss message' }).click()
    await expect(s.note).toHaveText('')
    await page.unroute('**/api/wallet')
    await page.unroute(`**/api/operations/${id}`)
    await wallet.checkStatus()
    await expect(s.stale).toHaveCount(0)
    await expect(s.note).toHaveText('')
  })
})

test.describe('block order', () => {
  async function watchBlocks(page: Page) {
    await page.evaluate(() => {
      const seen = new Set<string>()
      Object.assign(window, { blocksSeen: seen })
      const record = () => {
        const text = document.body.textContent ?? ''

        for (const m of text.matchAll(/Last confirmed at block \d+\./g)) seen.add(m[0])
      }
      record()
      new MutationObserver(record).observe(document.body, {
        childList: true,
        characterData: true,
        subtree: true,
      })
    })
    return () =>
      page.evaluate(() => [...(window as unknown as { blocksSeen: Set<string> }).blocksSeen])
  }

  test('manual refresh during a read queues a single follow-up, with ordered block updates', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    const block = await head(wallet)
    const seen = await watchBlocks(page)
    const held: { route: Route; response: APIResponse }[] = []
    await page.route('**/api/wallet', async (route) => {
      held.push({ route, response: await route.fetch() })
    })

    await wallet.advance(5_000) // Check status: the read for block + 5 is held.
    await expect.poll(() => held.length).toBe(1)

    // The status line says it is checking; Check status stays pressable.
    await expect(page.locator('.sync')).toContainText('Checking…')
    await expect(s.live).toHaveCount(0)
    await wallet.advance(5_000) // No second in-flight read. The follow-up sees the newer block.
    expect(held.length).toBe(1)
    await held[0]!.route.fulfill({ response: held[0]!.response })
    await expect(s.confirmed(block + 5)).toBeVisible()
    await expect.poll(() => held.length).toBe(2)
    await held[1]!.route.fulfill({ response: held[1]!.response })
    await expect(s.confirmed(block + 10)).toBeVisible()

    // A later read still lands, after the stale response was delivered.
    await page.unroute('**/api/wallet')
    await wallet.advance(5_000)
    await expect(s.confirmed(block + 15)).toBeVisible()
    expect(await seen()).toEqual([
      `Last confirmed at block ${block}.`,
      `Last confirmed at block ${block + 5}.`,
      `Last confirmed at block ${block + 10}.`,
      `Last confirmed at block ${block + 15}.`,
    ])
    await expect(s.note).toHaveText('')
    await expect(s.stale).toHaveCount(0)
    await expect(s.lastKnown).toHaveCount(0)
    await expect(s.live).toBeVisible()
  })

  test('a read that reports an older block keeps the newer balance and says it is stale', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    const block = await head(wallet)
    const earlier = await readWallet(page)
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await wallet.control('pending') // A 1 USD deposit finalizes at block + 10.
    await wallet.advance(10_000)
    await expect(s.confirmed(block + 10)).toBeVisible()
    await expect(s.amount).toHaveText('43.5 demoUSD')
    const keys = await historyKeys(page)
    expect(keys).toHaveLength(earlier.history.items.length + 1)
    const seen = await watchBlocks(page)

    // Replay a valid older balance and history page, both pinned before the deposit.
    await page.route('**/api/wallet', (route) => route.fulfill({ json: earlier }), { times: 1 })
    await wallet.advance(5_000)
    await expect(s.note).toHaveText('Finalized wallet update unavailable.')
    await expect(s.stale).toBeVisible()
    await expect(s.lastKnown).toBeVisible()
    await expect(s.live).toHaveCount(0)
    await expect(s.confirmed(block + 10)).toBeVisible()
    await expect(s.amount).toHaveText('43.5 demoUSD')
    await expect(s.historyPanel.locator('.activity-note')).toHaveText(
      'Showing movements as of the last successful check.',
    )
    await expectHistory(s.historyPanel, keys)
    expect(await seen()).toEqual([`Last confirmed at block ${block + 10}.`])

    // The next consistent read moves forward and clears the stale marks.
    await wallet.advance(5_000)
    await expect(s.confirmed(block + 20)).toBeVisible()
    await expect(s.amount).toHaveText('43.5 demoUSD')
    await expectHistory(s.historyPanel, keys)
    await expect(s.note).toHaveText('')
    await expect(s.stale).toHaveCount(0)
    await expect(s.lastKnown).toHaveCount(0)
    await expect(s.live).toBeVisible()
    await expect(page.locator('.activity-note')).toHaveCount(0)
  })
})

test.describe('background polls', () => {
  test('typing a deposit while reads land (ok, 503, ok) keeps focus, caret and node', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    const block = await head(wallet)
    await wallet.go('Deposit')
    const amount = page.locator('#amount')
    await expect(amount).toHaveValue('')
    await amount.fill('2')
    const node = await amount.elementHandle()
    await arm(amount)

    await wallet.advance(1_000, false)
    await nextRead(page)
    await expect(s.confirmed(block + 1)).toBeVisible()
    await page.keyboard.type('.')
    await steady(amount, node)

    await wallet.control('outage', { on: true })
    await nextRead(page)
    await expect(s.note).toContainText('Wallet update unavailable.')
    await page.keyboard.type('7')
    await steady(amount, node)

    await wallet.control('outage', { on: false })
    await wallet.advance(1_000, false)
    await nextRead(page)
    await expect(s.confirmed(block + 2)).toBeVisible()
    await expect(s.note).toHaveText('')
    await page.keyboard.type('5')
    await expect(amount).toHaveValue('2.75')
    await steady(amount, node)
    await expect(wallet.button('Confirm deposit')).toBeEnabled()
    await expect(page.locator('#target')).toHaveValue('fake:checking')
  })

  test('typing a recipient while held reads are released keeps the draft and focus', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    const block = await head(wallet)
    await wallet.go('Send')

    // Forms start empty: enter the amount first, then type the recipient while reads land.
    await expect(page.locator('#amount')).toHaveValue('')
    await page.locator('#amount').fill('1')
    const recipient = page.locator('#target')
    await recipient.fill(peers.ada.slice(0, 2))
    const node = await recipient.elementHandle()
    await arm(recipient)
    const held: Route[] = []
    await page.route('**/api/wallet', (route) => {
      held.push(route)
    })

    // Type while each read is in flight, then let it land.
    for (const [i, chunk] of [peers.ada.slice(2, 22), peers.ada.slice(22)].entries()) {
      await wallet.advance(1_000, false)
      await nextReadStarted(page, held, i + 1)
      await page.keyboard.type(chunk)
      await held[i]!.continue()
      await expect(s.confirmed(block + i + 1)).toBeVisible()
      await steady(recipient, node)
    }

    await expect(recipient).toHaveValue(peers.ada)
    await expect(page.locator('#amount')).toHaveValue('1')
    await expect(wallet.button('Prepare for review')).toBeEnabled()
  })

  test('open details and the saved receipt stay open, focused and unchanged across polls', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)

    // A finished instruction shows on its own view (and only there), in place of the form.
    await wallet.open('send-receipt', { path: '/send' })
    const s = screen(page)
    const block = await head(wallet)
    const saved = page.locator('.operation .receipt')
    await expect(saved.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await wallet.tab('Transaction history').click()
    const savedId = await textOf(wallet.operation.locator(':scope > p.mono'))
    expect(savedId).toMatch(uuid)
    const row = s.historyPanel.locator('[data-entry]', {
      has: page.getByText('Sent 2 demoUSD', { exact: true }),
    })
    const opener = row.locator('.activity-id button')
    const id = await textOf(opener)
    expect(id).toMatch(uuid)
    expect(id).not.toBe(savedId)
    await opener.click()
    const heading = wallet.details.getByRole('heading', { name: 'Transfer 2 demoUSD' })
    await expect(heading).toBeFocused()
    await expect.poll(() => new URL(page.url()).search).toBe(`?details=${id}`)
    const node = await heading.elementHandle()

    // Both operations are final: polls never ask about either again.
    const asked: string[] = []
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/api/operations/')) asked.push(r.url())
    })

    for (let i = 1; i <= 3; i++) {
      await wallet.advance(1_000, false)
      await nextRead(page)
      await expect(s.confirmed(block + i)).toBeVisible()
      await expect(heading).toBeFocused()
      await expect(wallet.details.locator(':scope > p.mono')).toHaveText(id)
      await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(savedId)
      await expect(opener).toHaveAttribute('aria-expanded', 'true')
    }

    expect(asked, 'finished operations are not read again').toEqual([])
    expect(await node!.evaluate((n) => n.isConnected && n === document.activeElement)).toBe(true)
    await expect(wallet.details.locator(':scope > p.mono')).toHaveText(id)
    await expect(wallet.details.locator('.receipt')).toContainText('Transfer credited')
    await expect(wallet.details.locator('a[href*="/tx/"]')).toHaveCount(1)
    await expect(saved.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await expect(wallet.operation).toHaveCount(1)
    await expect(page.locator('.composer')).toHaveCount(0)
    await expect(
      wallet.operation.getByRole('button', { name: 'Dismiss receipt', exact: true }),
    ).toHaveCount(1)
  })

  test('open details of work in flight follow each poll; once final they are read no more', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    const { id } = (await wallet.control('pending')) as { id: string }
    await wallet.checkStatus()
    await s.pendingPanel.getByRole('button', { name: id, exact: true }).click()
    const badge = wallet.details.locator('.badge').first()
    const heading = wallet.details.getByRole('heading', { level: 2 }).first()
    await expect(heading).toHaveText('Deposit 1.00 USD')
    await expect(heading).toBeFocused()
    await expect(badge).toHaveText('Bank credit recorded, mint pending')
    const asked: string[] = []
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === `/api/operations/${id}`) asked.push(r.url())
    })

    // Each automatic poll re-reads the open details while the deposit is moving.
    await wallet.advance(4_000, false)
    await nextRead(page)
    await expect(badge).toHaveText('Submitted, awaiting finality')
    await expect(heading).toBeFocused()
    expect(asked.length).toBeGreaterThan(0)

    await wallet.advance(6_000, false)
    await nextRead(page)

    // Narrow: the finished entry left Pending work; its details follow it to its history row.
    if (page.viewportSize()!.width <= 1248) await wallet.tab('Transaction history').click()

    await expect(badge).toHaveText('Finalized')
    await expect(wallet.details.locator('.receipt')).toContainText('Deposit issued')
    await expect(s.amount).toHaveText('43.5 demoUSD')

    // Final: no further reads of it, however many polls follow.
    const before = asked.length

    for (let i = 0; i < 3; i++) await nextRead(page)

    expect(asked.length).toBe(before)
    await expect(badge).toHaveText('Finalized')
    await expect(wallet.details.locator(':scope > p.mono')).toHaveText(id)
  })

  test('a saved payment that turns final has the balance re-read at once', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('deposit-pending', { path: '/deposit' })
    const s = screen(page)
    const badge = wallet.operation.locator('.operation-head .badge')
    await expect(badge).toHaveText('Bank credit recorded, mint pending')
    await expect.poll(async () => (await reads(page)).settled).toBe(1)

    // A step that is not final: Check status reads the wallet once. The clock is paused, so no
    // timer can start a read.
    let before = await reads(page)
    await wallet.advance(5_000)
    await expect(badge).toHaveText('Submitted, awaiting finality')
    await expect.poll(() => reads(page)).toEqual({
      started: before.started + 1,
      settled: before.settled + 1,
    })

    // Final: the balance the payment changed is read straight away, not a poll later.
    before = await reads(page)
    await wallet.advance(7_000)
    await expect(badge).toHaveText('Finalized')
    await expect.poll(() => reads(page)).toEqual({
      started: before.started + 2,
      settled: before.settled + 2,
    })
    await expect(s.amount).toHaveText('67.5 demoUSD')
    await expect(wallet.operation.locator('.receipt')).toContainText('Deposit issued')
  })

  test('automatic checks keep reading after ten; manual refresh remains available', async ({
    wallet,
    page,
  }) => {
    await fakeClock(page)
    await wallet.open('funded')
    const s = screen(page)
    await expect.poll(async () => (await reads(page)).settled).toBe(1)
    await expect(s.live).toBeVisible()

    for (let n = 2; n <= 12; n++) {
      await nextRead(page)
      expect(await reads(page)).toEqual({ started: n, settled: n })
      await expect(s.live).toBeVisible()
      await expect(s.paused).toHaveCount(0)
    }

    await expect(s.amount).toHaveText('42.5 demoUSD')
    await wallet.button('Check status').click()
    await expect(s.live).toBeVisible()
    await expect(s.paused).toHaveCount(0)
    await expect.poll(async () => (await reads(page)).settled).toBe(13)
    await nextRead(page)
    expect((await reads(page)).settled).toBe(14)
  })
})

/** Moves the fake clock until the poll window's next read reaches the held routes. */
async function nextReadStarted(page: Page, held: Route[], count: number) {
  await expect
    .poll(
      async () => {
        const r = await reads(page)

        if (r.started < count + 1 && r.started === r.settled) await page.clock.fastForward(5_000)

        return held.length
      },
      { intervals: [50], timeout: 20_000 },
    )
    .toBe(count)
}

test.describe('viewport, reload and history', () => {
  test('resizing between 1440, 768 and 390 with a form open keeps draft, focus, node', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Send')
    const recipient = page.locator('#target')
    await recipient.fill(peers.ada.slice(0, 10))
    const node = await recipient.elementHandle()
    await arm(recipient)
    const sizes = [
      [768, 1024],
      [390, 844],
      [1440, 900],
      [390, 844],
    ] as const

    for (const [i, [width, height]] of sizes.entries()) {
      await page.setViewportSize({ width, height })
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      await expect(recipient).toBeVisible()
      await steady(recipient, node)
      await page.keyboard.type(peers.ada.slice(10 + i * 8, 18 + i * 8))
    }

    await expect(recipient).toHaveValue(peers.ada)
    await steady(recipient, node)
    await expect(wallet.button('Prepare for review')).toBeEnabled()
  })

  test('a reload keeps the saved instruction, its ID, review and Pending work row', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review')
    const id = await textOf(page.locator('.operation > p.mono'))
    expect(id).toMatch(uuid)
    await expect(wallet.review).toBeVisible()
    await wallet.reload()
    await expect(page.locator('.operation > p.mono')).toHaveText(id)
    await expect(wallet.operation.getByRole('heading', { level: 2 }).first()).toHaveText(
      'Transfer 5 demoUSD',
    )
    await expect(wallet.review).toBeVisible()
    await expect(wallet.tab('Pending work')).toHaveAttribute('aria-selected', 'true')
    const row = page.locator('[role="tabpanel"]').nth(0).locator('.activity-row')
    await expect(row).toHaveCount(1)
    await expect(row.locator('code')).toHaveText(id)
    await expect(row.locator('.badge')).toHaveText('Awaiting signature')
  })

  test('a deposit confirmed in this session survives a reload under the same ID', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Deposit')
    await page.locator('#amount').fill('12.34')
    await wallet.button('Confirm deposit').click()
    const title = wallet.operation.getByRole('heading', { level: 2 }).first()
    await expect(title).toHaveText('Deposit 12.34 USD')
    await expect(wallet.operation).toContainText('Bank credit recorded, mint pending')
    const mono = page.locator('.operation > p.mono')
    await expect(mono).toHaveText(uuid)
    const id = await textOf(mono)

    await wallet.reload()
    await expect(mono).toHaveText(id)
    await expect(title).toHaveText('Deposit 12.34 USD')
    await expect(wallet.operation).toContainText('Bank credit recorded, mint pending')

    // One saved deposit, listed once: the reload did not create or duplicate anything.
    const rows = page.locator('[role="tabpanel"]').nth(0).locator('.activity-row')
    await expect(rows).toHaveCount(1)
    await expect(rows.locator('code')).toHaveText(id)
    await expect(wallet.tab('Pending work')).toHaveAccessibleName('Pending work (1 open)')
  })

  test('a reload shows the last balance as updating until the first read lands', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const s = screen(page)
    const block = await head(wallet)
    await expect(s.confirmed(block)).toBeVisible()
    const held: Route[] = []
    await page.route('**/api/wallet', (route) => {
      held.push(route)
    })
    await wallet.reload('shell')
    await expect.poll(() => held.length).toBeGreaterThan(0)

    // The cached figure, labelled as not yet confirmed by this load; never "Last confirmed".
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expect(s.balance).toContainText(`Confirmed at block ${block}. Updating…`)
    await expect(page.getByText(/^Last confirmed at block/)).toHaveCount(0)
    await expect(s.stale).toHaveCount(0)

    // A read the reload cancelled is already handled; release the rest.
    await page.unroute('**/api/wallet')
    await Promise.all(held.map((route) => route.continue().catch(() => {})))
    await expect(s.confirmed(block)).toBeVisible()
    await expect(s.amount).toHaveText('42.5 demoUSD')
    await expect(s.balance).not.toContainText('Updating…')
  })

  test('Back and Forward across views and page loads keep the app, its views and a draft', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const h1 = page.getByRole('heading', { level: 1 })
    const redeem = page.getByRole('region', { name: 'Redeem to USD' })
    const balance = page.getByRole('heading', { name: '42.5 demoUSD', exact: true })
    const path = () => new URL(page.url()).pathname
    const length = await page.evaluate(() => history.length)

    // Choosing a view adds one history entry each.
    await wallet.go('Activity')
    await expect(h1).toHaveText('Activity')
    await expect.poll(path).toBe('/activity')
    await wallet.go('Overview')
    await expect(h1).toHaveText('Overview')
    await expect.poll(path).toBe('/')
    expect(await page.evaluate(() => history.length)).toBe(length + 2)

    // A typed address loads the Redeem view as a new document; Back and Forward cross it.
    await page.goto('/redeem')
    await wallet.ready('snapshot')
    await expect(h1).toHaveText('Redeem')
    await expect(redeem.locator('#amount')).toBeVisible()
    await page.goBack()
    await expect.poll(path).toBe('/')
    await expect(balance).toBeVisible()
    await expect(h1).toHaveText('Overview')
    await page.goForward()
    await expect.poll(path).toBe('/redeem')
    await expect(redeem.getByRole('button', { name: 'Prepare for review' })).toBeEnabled()

    // Within one document: a typed amount survives leaving the view and returning by Back.
    await page.evaluate(() => Object.assign(window, { sameDocument: true }))
    await redeem.locator('#amount').fill('3')
    await wallet.go('Activity')
    await expect.poll(path).toBe('/activity')
    await expect(h1).toHaveText('Activity')
    await page.goBack()
    await expect.poll(path).toBe('/redeem')
    await expect(redeem.locator('#amount')).toHaveValue('3')
    await page.goForward()
    await expect.poll(path).toBe('/activity')
    await expect(h1).toHaveText('Activity')
    await expect(wallet.tab('Pending work')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('No pending operations.')).toBeVisible()
    await wallet.tab('Transaction history').click()
    await expect(wallet.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('Received 12 demoUSD', { exact: true })).toBeVisible()
    expect(
      await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument),
      'Back and Forward between views never reload the app',
    ).toBe(true)
  })
})
