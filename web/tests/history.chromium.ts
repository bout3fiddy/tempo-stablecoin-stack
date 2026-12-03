// Run: node --import tsx web/tests/history.chromium.ts (requires Playwright Chromium).
// Build the real wallet in memory. Every request is fulfilled or rejected by the fixture;
// no listener, cookie, passkey prompt, live credentials or chain is needed.
import assert from 'node:assert/strict'
import { expect, type Page, type Route } from '@playwright/test'
import { Account } from 'viem/tempo'
import { launch } from '../../tools/local-journey/browser'
import { walletFiles } from './bundle'
import { cadence } from '../live-status/liveStatus'
import { reference } from '../payments/review'
import { mixedWallet } from '../payments/history.test-support'
import { id, m, recipient } from './samples'

// The wallet's destinations are links (each view has its own URL); everything else a button.
const destinations = new Set(['Overview', 'Activity', 'Deposit', 'Send', 'Receive', 'Redeem'])

const origin = 'http://localhost:4173'
const pin = { ...m, decimals: 6, maxFeeUnits: String(m.maxFeeUnits) }
const publicKey = ('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296' +
  '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5') as `0x${string}`
const account = Account.fromWebAuthnP256({ id: 'AA', publicKey }, { rpId: 'localhost' })
const envelope = { owner: account.address, chainId: m.chainId, token: m.token }
const hash = '0x' + 'ab'.repeat(32)
const units = '1000000'
const detail = {
  ...envelope,
  id,
  state: 'finalized',
  terms: { kind: 'redemption', amount: '1.00', alias: 'fake:savings' },
  receipt: {
    reference: reference(m, id, 'redemption'),
    hash,
    units,
    block: '8',
    blockHash: hash,
    feeUnits: '1',
    payer: m.sponsor,
    feeToken: m.token,
    bankReceipt: 'fixture-bank-receipt',
  },
}

function snapshot(block: number) {
  const movement = (direction: string, logIndex: string) => ({
    key: `log:${hash}:${logIndex}`,
    request: null,
    movement: { hash, logIndex, block: '8', direction, units, counterparty: recipient },
  })
  return {
    ...envelope,
    finalized: { block: String(block), balanceUnits: '9000000' },
    pending: [],
    history: {
      block: String(block),
      items: [
        {
          key: `op:${id}`,
          request: {
            id,
            kind: 'redemption',
            units,
            state: 'finalized',
            createdAt: '2026-03-01T00:00:00.000Z',
          },
          movement: null,
        },
        movement('incoming', '1'),
        movement('outgoing', '0'),
      ],
      next: null,
    },
  }
}

// The production wallet, built once per content and shared (web/tests/bundle.ts).
const assets = () => walletFiles({ pin })

async function fixture(page: Page, files: Awaited<ReturnType<typeof assets>>) {
  const reads: Route[] = [],
    writes: string[] = [],
    unexpected: string[] = []
  let navigations = 0
  const newId = crypto.randomUUID()
  const deposit = {
    ...envelope,
    id: newId,
    terms: {
      kind: 'deposit',
      amount: '2.75',
      alias: 'fake:checking',
    },
    state: 'funded',
  }
  // Document loads only: switching views pushes history in the same document.
  page.on('domcontentloaded', () => navigations++)
  await page.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname

    if (url.origin === origin) {
      if (req.method() === 'GET') {
        const body = files.get(path === '/' ? '/index.html' : path)

        if (body !== undefined) {
          const contentType = path.endsWith('.js')
            ? 'text/javascript'
            : path.endsWith('.css')
              ? 'text/css'
              : 'text/html'
          return route.fulfill({ body, contentType })
        }

        if (path === '/favicon.ico') return route.fulfill({ status: 204 })

        if (path === '/api/deployment') return route.fulfill({ json: pin })

        if (path === '/api/identity/session')
          return route.fulfill({
            json: {
              credentialId: 'AA',
              publicKey,
              wallet: account.address,
            },
          })
      }

      if (req.headers()['x-expected-wallet'] === account.address) {
        if (req.method() === 'GET' && path === '/api/wallet') {
          reads.push(route)

          if (reads.length === 1) await route.fulfill({ json: snapshot(10) })

          return // The test releases each subsequent snapshot independently.
        }

        if (req.method() === 'GET' && path === `/api/operations/${id}`)
          return route.fulfill({ json: detail })

        if (req.method() === 'GET' && path === `/api/operations/${newId}`)
          return route.fulfill({ json: deposit })

        if (req.method() === 'POST' && path === '/api/deposits') {
          writes.push(path)
          assert.deepEqual(req.postDataJSON(), { amount: '2.75', alias: 'fake:checking' })
          assert.ok(req.headers()['idempotency-key'])
          return route.fulfill({ json: deposit })
        }
      }
    }

    unexpected.push(`${req.method()} ${path}`)
    return route.abort()
  })
  return {
    async read(index: number) {
      await expect.poll(() => reads.length).toBe(index)
      return reads[index - 1]!
    },
    verify() {
      assert.equal(reads.length, 5, 'No queued wallet poll after session expiry')
      assert.deepEqual(writes, ['/api/deposits'])
      assert.deepEqual(unexpected, [])
      assert.equal(navigations, 1)
    },
  }
}

async function exercise(page: Page, f: Awaited<ReturnType<typeof fixture>>) {
  const button = (name: string) =>
    page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
  const tab = (name: string) => page.getByRole('tab', { name })
  await page.clock.install({ time: new Date('2026-03-01T00:00:00Z') })
  await page.clock.pauseAt(new Date('2026-03-01T00:01:00Z'))
  await page.goto(origin)
  await button('Deposit').click()
  const amount = page.getByLabel('Amount in USD', { exact: true })
  await amount.fill('2.')
  const field = await amount.elementHandle()
  assert.ok(field)
  await page.clock.fastForward(cadence.visibleMs)
  const poll = await f.read(2)
  await amount.pressSequentially('75')
  const confirm = button('Confirm deposit')
  await expect(confirm).toBeEnabled()
  await poll.fulfill({ status: 503 })
  await expect(page.getByText(/Wallet update unavailable/)).toBeVisible()
  await expect(amount).toBeFocused()
  await expect(amount).toHaveValue('2.75')
  await expect(page.getByText('Last confirmed at block 10.')).toBeVisible()

  await button('Check status').click()
  const first = await f.read(3)
  const pending = tab('Pending work'),
    history = tab('Transaction history')
  await pending.focus()
  await pending.press('ArrowRight')
  await expect(history).toBeFocused()
  await expect(history).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('Received 1 demoUSD')).toBeVisible()
  await expect(page.getByText('Sent 1 demoUSD')).toBeVisible()
  await button(id).click()
  const receipt = page.getByRole('region', { name: 'Operation details' })
  await expect(receipt.getByRole('heading', { name: 'Redemption paid' })).toBeVisible()
  await expect(receipt.locator('a[href*="/tx/"]')).toHaveAttribute(
    'href',
    `${m.explorer}/tx/${hash}`,
  )
  await history.press('Home')
  await expect(pending).toBeFocused()
  await expect(receipt).toBeVisible()
  await pending.press('End')
  await expect(history).toBeFocused()
  await button('Check status').click()
  // The manual refresh queues one follow-up instead of racing the in-flight read.
  await amount.focus()
  await first.fulfill({ json: snapshot(12) })
  await expect(page.getByText('Last confirmed at block 12.')).toBeVisible()
  await expect(amount).toBeFocused()
  await expect(history).toHaveAttribute('aria-selected', 'true')
  const followUp = await f.read(4)
  await followUp.fulfill({ json: snapshot(11) })
  await page.waitForLoadState('networkidle')
  await expect(page.getByText('Last confirmed at block 12.')).toBeVisible()
  assert.ok(await field.evaluate((node) => node === document.querySelector('#amount')))
  await expect(amount).toHaveValue('2.75')
  await expect(receipt).toBeVisible()

  await button('Check status').click()
  const expiring = await f.read(5)
  await confirm.click()
  await expect(page.locator('.operation')).toContainText('Bank credit recorded, mint pending')
  await expiring.fulfill({ status: 401 })
  await expect(button('Sign in with passkey')).toBeVisible()
  await page.clock.fastForward(cadence.hiddenMs * 2)
  await page.waitForLoadState('networkidle')
  await expect(history).toHaveCount(0)
  await expect(page.getByText('Last confirmed at block 99.')).toHaveCount(0)
  f.verify()
}

/**
 * A three-page mixed wallet on a phone: page through older records, open a receipt by keyboard
 * on page 2, and check it sits directly under its row, survives resizes and collapse, keeps the
 * deposit draft and focus, and that a poll with new records never shifts the older page.
 */
async function narrowPaging(page: Page, files: Awaited<ReturnType<typeof assets>>) {
  const feed = mixedWallet(account.address, recipient, 60)
  const unexpected: string[] = []
  const pages: string[] = []
  await page.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname

    if (url.origin !== origin || req.method() !== 'GET') {
      unexpected.push(`${req.method()} ${path}`)
      return route.abort()
    }

    const body = files.get(path === '/' ? '/index.html' : path)

    if (body !== undefined)
      return route.fulfill({
        body,
        contentType: path.endsWith('.js')
          ? 'text/javascript'
          : path.endsWith('.css')
            ? 'text/css'
            : 'text/html',
      })

    if (path === '/favicon.ico') return route.fulfill({ status: 204 })

    if (path === '/api/deployment') return route.fulfill({ json: pin })

    if (path === '/api/identity/session')
      return route.fulfill({ json: { credentialId: 'AA', publicKey, wallet: account.address } })

    if (req.headers()['x-expected-wallet'] === account.address) {
      if (path === '/api/wallet')
        return route.fulfill({
          json: {
            ...envelope,
            finalized: { block: String(feed.head), balanceUnits: '9000000' },
            pending: [],
            history: feed.page(),
          },
        })

      if (path === '/api/wallet/history') {
        const before = url.searchParams.get('before')
        pages.push(before ?? '')
        return route.fulfill({ json: { ...envelope, ...feed.page(before) } })
      }
    }

    unexpected.push(`${req.method()} ${path}`)
    return route.abort()
  })

  const button = (name: string) =>
    page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
  const panel = page.locator('[role="tabpanel"]:not([hidden])')
  await page.goto(origin)
  await expect(page.getByText(`Last confirmed at block ${feed.head}.`)).toBeVisible()
  await button('Deposit').click()
  const amount = page.getByLabel('Amount in USD', { exact: true })
  await amount.fill('3.5')
  await page.getByRole('tab', { name: 'Transaction history' }).click()
  await expect(panel.locator('[data-entry]')).toHaveCount(25)
  const firstPage = await panel
    .locator('[data-entry]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-entry')))
  assert.deepEqual(
    firstPage,
    feed.page().items.map((i) => i.key),
  )

  await button('Older').click()
  await expect(page.getByRole('heading', { name: /Older entries, page 2/ })).toBeFocused()
  const second = feed.page(feed.page().next)
  await expect(panel.locator('[data-entry]').first()).toHaveAttribute(
    'data-entry',
    second.items[0]!.key,
  )

  // Keyboard: open a movement's receipt on page 2; it renders directly under that row.
  const target = second.items.find((i, n) => n > 3 && !i.request)!
  const row = panel.locator(`[data-entry="${target.key}"]`)
  const open = row.getByRole('button', { name: /^Details, / })
  await open.focus()
  await page.keyboard.press('Enter')
  const receipt = page.getByRole('region', { name: 'Movement details' })
  await expect(receipt).toBeVisible()
  await expect(open).toHaveAttribute('aria-expanded', 'true')
  await expect(receipt.getByRole('heading')).toBeFocused()
  const below = async () =>
    row.evaluate((el) => {
      const next = el.nextElementSibling
      const region = next?.querySelector('[aria-label="Movement details"]')
      return (
        !!next?.classList.contains('activity-inline') &&
        !!region &&
        region.getBoundingClientRect().top - el.getBoundingClientRect().bottom < 64
      )
    })
  assert.equal(await below(), true)
  await expect(receipt.locator('a[href*="/tx/"]')).toHaveAttribute(
    'href',
    `${m.explorer}/tx/${target.movement!.hash}`,
  )
  await receipt.getByRole('button', { name: 'Copy transaction hash' }).click()
  await expect(receipt.getByText('Transaction hash copied.')).toBeVisible()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), target.movement!.hash)

  // Wide: the same receipt moves beside the list with focus; narrow again: back under its row.
  await receipt.getByRole('heading').focus()
  await page.setViewportSize({ width: 1280, height: 900 })
  await expect(page.locator('.inspector [aria-label="Movement details"]')).toBeVisible()
  await expect(page.locator('.activity-inline')).toHaveCount(0)
  await expect(receipt.getByRole('heading')).toBeFocused()
  await page.setViewportSize({ width: 390, height: 844 })

  // The media-query change re-renders asynchronously; until it does, the focused heading is still
  // the wide one. Wait for the receipt to leave the inspector and settle under its row first.
  await expect(page.locator('.activity-inline [aria-label="Movement details"]')).toBeVisible()
  await expect(page.locator('.inspector [aria-label="Movement details"]')).toHaveCount(0)
  await expect.poll(below, 'receipt not directly under its row').toBe(true)
  await expect(receipt.getByRole('heading')).toBeFocused()
  assert.equal(await below(), true)
  await expect(amount).toHaveValue('3.5')

  // Pending work hides the row and its receipt through a poll; back on history the receipt is
  // under its row again on the same page, and the tab keeps keyboard focus.
  const historyTab = page.getByRole('tab', { name: 'Transaction history' })
  const pendingTab = page.getByRole('tab', { name: 'Pending work' })
  await historyTab.focus()
  await historyTab.press('Home')
  await expect(pendingTab).toBeFocused()
  await expect(receipt).toHaveCount(0)
  const poll = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/wallet')
  await button('Check status').click()
  await poll
  await expect(receipt).toHaveCount(0)
  await pendingTab.focus()
  await page.keyboard.press('End')
  await expect(historyTab).toBeFocused()
  await expect(receipt).toBeVisible()
  await expect(open).toHaveAttribute('aria-expanded', 'true')
  assert.equal(await below(), true)
  await expect(page.getByRole('heading', { name: /Older entries, page 2/ })).toBeVisible()
  await receipt.getByRole('heading').focus()

  // Escape returns focus to the row's control; pressing it again toggles open and closed.
  await page.keyboard.press('Escape')
  await expect(receipt).toHaveCount(0)
  await expect(open).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(receipt).toBeVisible()
  await open.click()
  await expect(receipt).toHaveCount(0)
  await expect(open).toHaveAttribute('aria-expanded', 'false')
  await expect(open).toBeFocused()
  await expect(amount).toHaveValue('3.5')

  // New records arrive: page 2 does not move; the arrivals are announced with a way back.
  for (let b = 5001; b <= 5003; b++) feed.movement(b, 0, 'incoming', 7n)

  await button('Check status').click()
  await expect(panel.getByText(/3 new entries since this page opened/)).toBeVisible()
  await expect(panel.locator('[data-entry]').first()).toHaveAttribute(
    'data-entry',
    second.items[0]!.key,
  )
  await expect(panel.locator('[data-entry]')).toHaveCount(25)

  // Older until the end, then back to the newest page, which leads with the arrivals.
  await button('Older').click()
  await expect(page.getByRole('heading', { name: /Older entries, page 3/ })).toBeFocused()
  await expect(panel.getByText(/End of history\./)).toBeVisible()
  await expect(button('Older')).toHaveCount(0) // No disabled no-op pager buttons.
  await button('Newest').click()
  await expect(panel.locator('[data-entry]').first()).toHaveAttribute(
    'data-entry',
    feed.items[0]!.key,
  )
  await expect(amount).toHaveValue('3.5')
  assert.deepEqual(unexpected, [])
  assert.ok(pages.length >= 3 && pages.every(Boolean), 'older pages are read by cursor only')
}

// The in-memory build and the browser launch are independent, and so are the two scenarios: each
// has its own browser context, request routes and fixture state, and Playwright gives every page
// its own focus. Run them side by side; the first failure still fails the check.
const [files, browser] = await Promise.all([assets(), launch(origin)])

try {
  await Promise.all([
    (async () => {
      const page = await browser.newPage({ serviceWorkers: 'block' })
      await exercise(page, await fixture(page, files))
    })(),
    (async () => {
      const phone = await browser.newContext({
        serviceWorkers: 'block',
        viewport: { width: 390, height: 844 },
        permissions: ['clipboard-read', 'clipboard-write'],
      })
      await narrowPaging(await phone.newPage(), files)
    })(),
  ])
  console.log('Wallet history, paging, narrow receipt and nonblocking snapshot regression passed.')
} finally {
  await browser.close()
}
