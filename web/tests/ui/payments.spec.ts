// End-to-end payments through the saved-instruction card (.operation): deposit, send and redeem
// from the forms to finalized receipts on their own view (closed by Dismiss receipt or leaving),
// cancelling an unsigned review, passkey cancellation and real WebAuthn signing, quote revisions,
// handed-off/uncertain/terminal scenarios, journal recovery after reloads and lost responses,
// refusals, stale signatures and a second tab on the same wallet.
import type { BrowserContext, Locator, Page, Route } from '@playwright/test'
import { getAddress, zeroAddress, zeroHash, type Address } from 'viem'
import { Addresses, ReceivePolicyReceipt } from 'viem/tempo'
import { deployment } from '../../deployment'
import { reference } from '../../payments/review'
import { pin } from '../../preview/mock'
import {
  EPOCH,
  expect,
  fixedWallet,
  peers,
  readWallet,
  test,
  virtualAuthenticator,
  type Scenario,
  type Wallet,
} from './fixtures'

const m = deployment(pin)
const guard = getAddress(Addresses.receivePolicyGuard)
const pathUsd = getAddress('0x20c0000000000000000000000000000000000000')
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
const explorerTx = /^https:\/\/explore\.testnet\.tempo\.xyz\/tx\/0x[\da-f]{64}$/

const copy = {
  cancelled: 'Verification cancelled. No signature was submitted. Review remains open.',
  funded: 'Bank credit recorded. Tokens arrive once the mint is final.',
  minting: 'Minting. Tokens arrive once it is final.',
  signed: 'Signed. Your balance updates after finality.',
  burned: 'Burned. The bank payout is pending; do not redeem again.',
  notSent: 'Not sent. Your balance did not change.',
  depositFailed:
    'The mint did not complete. Your bank credit stays recorded; do not deposit again.',
  deliveryUncertain: 'Signature delivery is uncertain. Do not sign again.',
  outcomeUncertain: 'Outcome not confirmed yet. Do not pay again; Demo Issuer is reconciling it.',
  quoteChanged: 'Quote changed. Review the updated terms before signing.',
  staleQuote: 'Quote changed. No signature accepted. Review the new quote.',
  lost: 'Could not verify the result. Check the saved request; do not pay again.',
  recover: 'Not confirmed yet. Use “Check status” to recover this request.',
  hold: 'Signing blocked: the policy would hold these funds instead of crediting the recipient.',
  unavailable: 'Service or demoUSD sponsorship unavailable. Check the saved request later.',
  conflict: 'Conflicting request. Keep the original operation for reconciliation.',
  cancelSigned: 'This payment was already signed, so it can’t be cancelled. Check status.',
  readFailed: 'Latest status unavailable.',
  blockedReview: 'Nothing will be sent. Cancel this review to start a new one.',
  countdown: /^Not signed yet\. You can leave and come back; unsigned, it expires in \d+:\d\d\.$/,
}

/** The disabled-submit explanation while another kind's payment is open. */
const stillOpen = (kind: string, amount: string) =>
  `Your ${kind} of ${amount} is still open. Finish or cancel it first.`

/** The sponsored review's fee line. */
const sponsored = (fee: string, amount: string) =>
  `Demo Issuer pays the network fee (up to ${fee} demoUSD). You spend exactly ${amount} demoUSD.`

// ── helpers ─────────────────────────────────────────────────────────────────────────────────

type Call = { method: string; path: string; raw: string | null; headers: Record<string, string> }

/** Every /api request the page issues, in order (also routed, fulfilled or aborted ones). */
function recordApi(page: Page) {
  const calls: Call[] = []
  page.on('request', (r) => {
    const url = new URL(r.url())

    if (url.pathname.startsWith('/api/'))
      calls.push({
        method: r.method(),
        path: url.pathname,
        raw: r.postData(),
        headers: r.headers(),
      })
  })
  return {
    calls,
    creates: () =>
      calls.filter(
        (c) => c.method === 'POST' && /^\/api\/(deposits|transfers|redemptions)$/.test(c.path),
      ),
    signatures: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/signature')),
    cancels: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/cancel')),
    reads: (id: string) =>
      calls.filter((c) => c.method === 'GET' && c.path === `/api/operations/${id}`),
    snapshots: (from = 0) =>
      calls.slice(from).filter((c) => c.method === 'GET' && c.path === '/api/wallet'),
  }
}

/** Where in `calls` a read of operation `id` first answered with a terminal state (-1: not yet). */
async function terminalRead(page: Page, id: string, calls: Call[]) {
  const seen = { at: -1 }
  await page.route(`**/api/operations/${id}`, async (route) => {
    const response = await route.fetch()
    const op = (await response.json()) as { state: string }

    if (seen.at < 0 && ['finalized', 'failed', 'expired'].includes(op.state)) seen.at = calls.length

    await route.fulfill({ response, json: op })
  })
  return seen
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function card(wallet: Wallet) {
  const root = wallet.operation
  return {
    root,
    title: root.locator('.operation-title'),
    badge: root.locator('.operation-head .badge'),
    id: root.locator(':scope > p.mono'),
    idLabel: root.locator('.operation-id-label'),
    message: root.locator(':scope > .operation-message'),
    callout: root.locator(':scope > .callout'),
    steps: root.getByRole('list', { name: 'Progress' }).getByRole('listitem'),
    receipt: root.locator('.receipt'),
  }
}

type Step = 'done' | 'active' | 'uncertain' | 'error' | 'todo'
const spoken: Record<Step, string> = {
  done: ' (complete)',
  active: ' (in progress)',
  uncertain: ' (uncertain)',
  error: ' (stopped)',
  todo: '',
}

/**
 * Exact step labels (with their spoken status), classes, and which step is current (by default
 * the first one that is not done; null when none is).
 */
async function expectSteps(
  items: Locator,
  steps: [string, Step][],
  at: number | null = steps.findIndex(([, s]) => s !== 'done'),
) {
  await expect(items).toHaveText(steps.map(([label, s]) => label + spoken[s]))

  for (const [i, [, s]] of steps.entries()) {
    await expect(items.nth(i)).toHaveClass(`step is-${s}`)

    if (i === at) await expect(items.nth(i)).toHaveAttribute('aria-current', 'step')
    else await expect(items.nth(i)).not.toHaveAttribute('aria-current')
  }
}

const fact = (root: Locator, label: string) =>
  root
    .getByText(label, { exact: true })
    .locator('xpath=ancestor-or-self::dt[1]/following-sibling::dd[1]')

const note = (page: Page) => page.locator('main > p.notice').first()
const balance = (page: Page, amount: string) =>
  page.getByRole('heading', { name: `${amount} demoUSD`, exact: true })

/** The "N pending" badge beside the balance: moving work only, never an unsigned review. */
const pendingBadge = (page: Page) => page.locator('.balance-meta .badge', { hasText: /pending$/ })

/** The unsigned review's Cancel (beside Sign with passkey). */
const cancelButton = (wallet: Wallet) => wallet.button('Cancel')

const form = (page: Page) => page.locator('.composer')
const submit = (page: Page) => form(page).locator('button[type="submit"]')

type Money = 'Deposit' | 'Send' | 'Redeem'

/** Visit a money view: its form refuses to start and says why right under its button. */
async function expectBlocked(wallet: Wallet, view: Money, reason: string) {
  await wallet.go(view)
  await expect(wallet.page.getByRole('heading', { level: 1 })).toHaveText(view)
  await expect(submit(wallet.page)).toBeDisabled()
  await expect(wallet.page.locator('.form-blocked > span')).toHaveText(reason)
}

/** The form on screen can start a payment: nothing blocks its button. */
async function expectFree(page: Page) {
  await expect(submit(page)).toBeEnabled()
  await expect(page.locator('.form-blocked')).toHaveCount(0)
}

/** Buttons that would only duplicate closing a finished payment; the card never has them. */
const duplicates = /^(Done|OK|New (deposit|transfer|redemption))$/

/** A finished payment on its own view: one icon-only Dismiss receipt, no form under it. */
async function expectFinished(wallet: Wallet) {
  const dismiss = wallet.button('Dismiss receipt')
  await expect(dismiss).toHaveCount(1)
  await expect(wallet.operation.locator('.operation-head').getByRole('button')).toHaveAccessibleName(
    'Dismiss receipt',
  )
  await expect(dismiss).toHaveText('')
  await expect(wallet.page.getByRole('button', { name: duplicates })).toHaveCount(0)
  await expect(form(wallet.page)).toHaveCount(0)
}

/** Dismiss receipt closes the verified-terminal entry and leaves this view's form, empty and
 * focused (its heading on touch screens, so no keyboard pops up). */
async function dismissReceipt(wallet: Wallet, view: Money) {
  const { page } = wallet
  await wallet.button('Dismiss receipt').click()
  await expect(wallet.operation).toHaveCount(0)
  await expect.poll(() => journal(wallet)).toBeNull()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(view)
  await expect(page.locator('#amount')).toHaveValue('')
  await expect(touch() ? form(page).locator('h2') : page.locator('#amount')).toBeFocused()
  await expectFree(page)
}

/** Nothing to close yet: the payment is still in flight (or was never bound). */
async function expectInFlight(wallet: Wallet) {
  await expect(wallet.button('Dismiss receipt')).toHaveCount(0)
  await expect(wallet.page.getByRole('button', { name: duplicates })).toHaveCount(0)
}

type Quote = { quoteId: string; validBefore: string; feeCeilingUnits: string }
type OperationDto = { id: string; state: string; quote?: Quote }

async function readOperation(page: Page, id: string) {
  const r = await page.request.get(`/api/operations/${id}`, {
    headers: { 'X-Expected-Wallet': fixedWallet },
  })
  expect(r.status()).toBe(200)
  return (await r.json()) as OperationDto
}

type JournalEntry = { key: string; id?: string; handedOff: boolean; terms: unknown }

async function journal(wallet: Wallet, page = wallet.page) {
  const { journalKey } = await wallet.state()
  const raw = await page.evaluate((k) => localStorage.getItem(k), journalKey)
  return raw === null ? null : (JSON.parse(raw) as JournalEntry)
}

/** Counts navigator.credentials.get calls (passkey prompts) on a stubbed page. */
async function countPrompts(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { prompts: number }
    const credentials = navigator.credentials
    const get = credentials.get.bind(credentials)
    w.prompts = 0
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        ...credentials,
        get: (options?: CredentialRequestOptions) => {
          w.prompts++
          return get(options)
        },
      },
    })
  })
  return () => page.evaluate(() => (window as unknown as { prompts: number }).prompts)
}

/** Records every text the wallet's status line shows, even one that is replaced right away. */
async function recordNotes(page: Page) {
  await page.evaluate(() => {
    const shown: string[] = ((window as unknown as { shown: string[] }).shown = [])
    const notice = document.querySelector('main > p.notice')!
    new MutationObserver(() => shown.push(notice.textContent ?? '')).observe(notice, {
      childList: true,
      characterData: true,
      subtree: true,
    })
  })
  return () => page.evaluate(() => (window as unknown as { shown: string[] }).shown)
}

/** A finalized guard hold for a transfer from the fixed wallet (ClaimReceiptV1 witness). */
const heldDelivery = (recipient: Address) => ({
  outcome: 'held',
  entered: recipient,
  master: recipient,
  actualAddress: guard,
  logIndex: '2',
  blockedReceipt: ReceivePolicyReceipt.encode({
    version: 1,
    kind: 'transfer',
    originator: fixedWallet,
    recipient,
    token: m.token,
    recoveryAuthority: zeroAddress,
    blockedAt: 1n,
    blockedNonce: 2n,
    blockedReason: 'receivePolicy',
    memo: zeroHash,
  }),
})

/** Rewrites GET /api/operations/:id responses (the mock still decides everything else). */
async function rewriteOperations(page: Page, change: (op: Record<string, any>) => void) {
  await page.route(/\/api\/operations\/[\da-f-]{36}$/, async (route) => {
    const response = await route.fetch()
    const op = (await response.json()) as Record<string, any>
    change(op)
    await route.fulfill({ response, json: op })
  })
}

// The review states the quote's deadline in the reader's locale and time zone (each engine
// words a medium date differently: "Nov 1, 2026, 12:05:00 PM" or "Nov 1, 2026 at 12:05:00 PM").
const validUntil = (page: Page, quote: Quote) =>
  page.evaluate(
    (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }),
    Number(quote.validBefore) * 1000,
  )

/** Touch screens focus a form's heading, not its field (no surprise keyboard). */
const touch = () => test.info().project.name.startsWith('phone')

// Forms start empty: every amount is typed.
async function startDeposit(wallet: Wallet, amount = '10.00') {
  await wallet.go('Deposit')
  await wallet.page.getByLabel('Amount in USD').fill(amount)
  await wallet.button('Confirm deposit').click()
}

async function startSend(wallet: Wallet, recipient: string = peers.ben, amount = '1') {
  await wallet.go('Send')
  await wallet.page.getByLabel('Recipient address').fill(recipient)
  await wallet.page.getByLabel('Amount in demoUSD').fill(amount)
  await wallet.button('Prepare for review').click()
}

async function startRedeem(wallet: Wallet, amount = '3.00') {
  await wallet.go('Redeem')
  await wallet.page.getByLabel('Amount in demoUSD').fill(amount)
  await wallet.button('Prepare for review').click()
}

async function boundId(wallet: Wallet) {
  const { id, idLabel } = card(wallet)
  await expect(id).toHaveText(uuid)
  await expect(id).not.toHaveClass(/sr-only/)
  await expect(idLabel).toHaveText('ID')
  return (await id.innerText()).trim()
}

async function expectNoPaid(page: Page, wallet: Wallet) {
  await expect(page.getByText('Redemption paid')).toHaveCount(0)
  await expect(wallet.operation).not.toContainText(/\bpaid\b/i)
}

/** Opens another tab on the same wallet whose automatic checks never fire on their own. */
async function quietTab(context: BrowserContext) {
  const other = await context.newPage()
  const errors: string[] = []
  other.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  other.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
  })
  await other.clock.install()
  await other.clock.pauseAt(Date.now() + 1_000)
  await other.goto('/')
  await expect(other.getByText(/^Last confirmed at block \d+\.$/)).toBeVisible()
  return { other, errors }
}

// ── deposit ─────────────────────────────────────────────────────────────────────────────────

test.describe('deposit from the form', () => {
  test('bank credit, mint and Deposit issued receipt remain under the original ID', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('funded')
    await startDeposit(wallet, '10.00')
    const c = card(wallet)
    const id = await boundId(wallet)
    await expect(c.root).toHaveCount(1)
    await expect(c.title).toBeFocused()
    await expect(c.title).toHaveAttribute('tabindex', '-1')
    await expect(c.badge).toHaveAttribute('role', 'status')
    await expect(c.root.locator('.eyebrow')).toHaveCount(0)
    await expect(c.title).toHaveText('Deposit 10.00 USD')
    await expect(c.badge).toHaveText('Bank credit recorded, mint pending')
    await expectSteps(c.steps, [
      ['Bank credit', 'done'],
      ['Mint on Tempo', 'active'],
      ['Finalized', 'todo'],
    ])
    await expect(c.message).toHaveText(copy.funded)
    await expect(c.receipt).toHaveCount(0)
    await expectInFlight(wallet)
    await expect(page.getByText('Deposit issued')).toHaveCount(0)
    await expect(balance(page, '42.5')).toBeVisible()
    await expect(pendingBadge(page)).toHaveText('1 pending')

    // While its saved instruction shows, the view's own form is hidden.
    await expect(form(page)).toHaveCount(0)

    // The activity row is keyed by the operation ID immediately.
    const pendingRow = page.getByRole('tabpanel').locator('.activity-row')
    await expect(wallet.tab('Pending work')).toHaveAttribute('aria-selected', 'true')
    await expect(pendingRow).toHaveCount(1)
    await expect(pendingRow).toContainText('Deposit 10.00 USD')
    await expect(pendingRow.locator('code')).toHaveText(id)
    await expect(pendingRow.locator('.badge')).toHaveText('Bank credit recorded, mint pending')

    // Every other form refuses to start, saying why under its button.
    await expectBlocked(wallet, 'Send', stillOpen('deposit', '10.00 USD'))
    await expectBlocked(wallet, 'Redeem', stillOpen('deposit', '10.00 USD'))
    await wallet.go('Deposit')
    await expect(c.id).toHaveText(id)

    await wallet.advance(4_000)
    await expect(c.badge).toHaveText('Submitted, awaiting finality')
    await expectSteps(c.steps, [
      ['Bank credit', 'done'],
      ['Mint on Tempo', 'active'],
      ['Finalized', 'todo'],
    ])
    await expect(c.message).toHaveText(copy.minting)
    await expect(page.getByText('Deposit issued')).toHaveCount(0)
    await expect(balance(page, '42.5')).toBeVisible()
    await expectInFlight(wallet)

    await wallet.advance(6_000)
    await expect(c.badge).toHaveText('Finalized')
    const r = c.receipt
    await expect(r.getByRole('heading', { name: 'Deposit issued', exact: true })).toBeVisible()
    await expect(r.locator('.figure')).toHaveText('10 demoUSD')
    await expect(fact(r, 'Bank account')).toHaveText('Checking')
    await expect(fact(r, 'Actual credited address')).toHaveText(fixedWallet)
    await expect(fact(r, 'Bank receipt')).toHaveText(uuid)
    await expect(fact(r, 'Actual fee')).toHaveText('0.003184 pathUSD')
    await expect(fact(r, 'Fee token')).toHaveText(pathUsd)
    await expect(fact(r, 'Fee payer')).toHaveText(/^Demo Issuer 0x[\da-fA-F]{40}$/)
    await expect(fact(r, 'Reference')).toHaveText(reference(m, id, 'deposit'))
    await expect(fact(r, 'Finalized block')).toHaveText(/^\d+$/)
    await expect(r.locator('a[href*="/tx/"]')).toHaveCount(1)
    await expect(r.locator('a[href*="/tx/"]')).toHaveAttribute('href', explorerTx)
    await expectSteps(c.steps, [
      ['Bank credit', 'done'],
      ['Mint on Tempo', 'done'],
      ['Finalized', 'done'],
    ])
    await expect(c.message).toHaveCount(0)
    await expect(balance(page, '52.5')).toBeVisible()
    await expect(pendingBadge(page)).toHaveCount(0)
    await expectFinished(wallet)

    const block = (await fact(r, 'Finalized block').innerText()).trim()
    await wallet.tab('Transaction history').click()
    const latest = page.getByRole('tabpanel').locator('.activity-row').first()
    await expect(latest).toContainText('Received 10 demoUSD')
    await expect(latest).toContainText(`Minted by Demo Issuer Block ${block}`)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Deposit')
    await expect(wallet.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tabpanel').getByRole('button', { name: id })).toBeVisible()

    // The receipt stays (journal included) while the owner is on its view...
    await expect(c.id).toHaveText(id)
    expect(await journal(wallet)).toMatchObject({ id })

    // ...and Dismiss receipt closes the verified-terminal entry, leaving an empty form.
    await dismissReceipt(wallet, 'Deposit')
    await expect(balance(page, '52.5')).toBeVisible()
    expect(api.creates()).toHaveLength(1)
  })
})

// ── send ────────────────────────────────────────────────────────────────────────────────────

test.describe('send from the form', () => {
  test('review facts, a cancelled passkey keeps review open, then Transfer credited', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('funded')
    const prompts = await countPrompts(page)
    await startSend(wallet)
    const c = card(wallet)
    const id = await boundId(wallet)
    await expect(c.title).toHaveText('Transfer 1 demoUSD')
    await expect(c.badge).toHaveText('Awaiting signature')
    await expectSteps(c.steps, [
      ['Review and sign', 'active'],
      ['Submitted', 'todo'],
      ['Delivered', 'todo'],
    ])

    // An unsigned review is not pending work.
    await expect(pendingBadge(page)).toHaveCount(0)
    await expect(form(page)).toHaveCount(0)

    const review = wallet.review
    const { quote } = await readOperation(page, id)
    await expect(review.getByRole('heading')).toHaveText(['Review transfer'])
    await expect(review.getByRole('heading')).toHaveJSProperty('tagName', 'H3')
    await expect(review.locator('.eyebrow')).toHaveCount(0)
    await expect(review.locator('.figure-label')).toHaveText('You send')
    await expect(review.locator('.figure')).toHaveText('1 demoUSD')
    await expect(fact(review, 'Network')).toHaveText('Tempo Moderato (42431)')
    await expect(fact(review, 'Token contract')).toHaveText(m.token)
    await expect(fact(review, 'Entered recipient')).toHaveText(peers.ben)
    await expect(fact(review, 'Valid until')).toHaveText(await validUntil(page, quote!))
    await expect(review.locator('.callout')).toHaveText(sponsored('0.0024', '1'))
    await expect(review.locator('.field-hint')).toHaveText(copy.countdown)
    await expect(review).not.toContainText('→')
    await expect(review).not.toContainText(/simulation/i)
    await expect(fact(review, 'Controller')).toHaveCount(0)
    await expect(fact(review, 'You receive')).toHaveCount(0)
    await expect(review.locator('.button-row').getByRole('button')).toHaveText([
      'Sign with passkey',
      'Cancel',
    ])
    await expect(wallet.button('Sign with passkey')).toHaveCount(1)
    await expect(wallet.button('Review updated quote')).toHaveCount(0)

    // The default passkey cancels: nothing is handed off and the same review stays open.
    await wallet.button('Sign with passkey').click()
    await expect(note(page)).toHaveText(copy.cancelled)
    await expect(note(page).getByRole('button', { name: 'Dismiss message' })).toBeVisible()
    expect(await prompts()).toBe(1)
    await expect(review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(cancelButton(wallet)).toBeEnabled()
    await expect(c.badge).toHaveText('Awaiting signature')
    await expect(c.id).toHaveText(id)
    expect(api.signatures()).toEqual([])
    expect(api.cancels()).toEqual([])
    expect(await journal(wallet)).toMatchObject({ id, handedOff: false })

    await wallet.simulateSignature()
    await wallet.checkStatus()
    await expect(c.badge).toHaveText('Queued for submission')
    await expect(review).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(c.message).toHaveText(copy.signed)
    await expect(pendingBadge(page)).toHaveText('1 pending')

    // "Review remains open" is stale once the operation has moved on.
    await expect(note(page)).toHaveText('')
    await expect(note(page).getByRole('button')).toHaveCount(0)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Submitted', 'active'],
      ['Delivered', 'todo'],
    ])

    await wallet.advance(2_000)
    await expect(c.badge).toHaveText('Submitted, awaiting finality')
    await expect(c.message).toHaveText(copy.signed)
    await expect(page.getByText('Transfer credited')).toHaveCount(0)
    await expect(balance(page, '42.5')).toBeVisible()
    await expectInFlight(wallet)

    await wallet.advance(5_000)
    await expect(c.badge).toHaveText('Finalized')
    const r = c.receipt
    await expect(r.getByRole('heading', { name: 'Transfer credited', exact: true })).toBeVisible()
    await expect(c.badge).toHaveClass('badge badge-success')
    await expect(r.locator('.figure')).toHaveText('1 demoUSD')
    await expect(fact(r, 'Entered recipient')).toHaveText(peers.ben)
    await expect(fact(r, 'Actual credited address')).toHaveText(peers.ben)
    await expect(fact(r, 'Actual fee')).toHaveText('0.001873 demoUSD')
    await expect(fact(r, 'Fee token')).toHaveText(m.token)
    await expect(fact(r, 'Fee payer')).toHaveText(`Demo Issuer ${m.sponsor}`)
    await expect(fact(r, 'Reference')).toHaveText(reference(m, id, 'transfer'))
    await expect(fact(r, 'Bank receipt')).toHaveCount(0)
    await expect(r.locator('a[href*="/tx/"]')).toHaveAttribute('href', explorerTx)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Submitted', 'done'],
      ['Delivered', 'done'],
    ])
    await expect(balance(page, '41.5')).toBeVisible()
    await expectFinished(wallet)

    const block = (await fact(r, 'Finalized block').innerText()).trim()
    await wallet.tab('Transaction history').click()
    const latest = page.getByRole('tabpanel').locator('.activity-row').first()
    await expect(latest).toContainText('Sent 1 demoUSD')
    await expect(latest).toContainText(`To ${peers.ben} Block ${block}`)
    await expect(c.id).toHaveText(id)
    expect(await journal(wallet)).toMatchObject({ id, handedOff: false })

    // Leaving the view closes the finished transfer; Activity keeps its receipt.
    await wallet.go('Activity')
    await expect(wallet.operation).toHaveCount(0)
    await expect.poll(() => journal(wallet)).toBeNull()
    await wallet.tab('Transaction history').click()
    await expect(page.getByRole('tabpanel').getByRole('button', { name: id })).toBeVisible()
    await wallet.go('Send')
    await expect(wallet.operation).toHaveCount(0)
    await expect(page.getByLabel('Amount in demoUSD')).toHaveValue('')
    await expectFree(page)
    expect(api.creates()).toHaveLength(1)
    expect(api.signatures()).toEqual([])
  })

  test('while the passkey prompt is open, Sign keeps focus and ignores repeats', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('send-review', { passkeys: 'pending' })
    const prompts = await countPrompts(page)
    const sign = wallet.button('Sign with passkey')
    await sign.focus()
    await page.keyboard.press('Enter')
    await expect(sign).toHaveAttribute('aria-disabled', 'true')
    await expect(sign).not.toHaveAttribute('disabled')
    await expect(sign).toBeFocused()
    await expect.poll(prompts).toBe(1)
    await page.keyboard.press('Enter')
    await page.keyboard.press('Space')
    await expect(sign).toBeFocused()
    expect(await prompts()).toBe(1)

    // The repeats never reached the payment session ("Another payment action…").
    await expect(note(page)).toHaveText('')
    await expect(wallet.button('Check status')).toBeDisabled()

    // A review being signed cannot be cancelled from under the prompt.
    await expect(cancelButton(wallet)).toBeDisabled()
    expect(api.signatures()).toEqual([])
    expect(api.cancels()).toEqual([])
    expect(await journal(wallet)).toMatchObject({ handedOff: false })

    // No other payment can start meanwhile.
    await expectBlocked(wallet, 'Deposit', stillOpen('transfer', '5 demoUSD'))
    expect(api.creates()).toEqual([])
  })

  test('after a cancelled prompt, focus stays on Sign with passkey', async ({ wallet, page }) => {
    await wallet.open('send-review')
    const sign = wallet.button('Sign with passkey')
    await sign.focus()
    await page.keyboard.press('Enter')
    await expect(note(page)).toHaveText(copy.cancelled)
    await expect(sign).not.toHaveAttribute('aria-disabled')
    await expect(sign).toBeFocused()
  })

  test('a quote that changes before signing stops the prompt and asks for a new review', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('send-review')
    const prompts = await countPrompts(page)
    const review = wallet.review
    await expect(review.locator('.callout')).toHaveText(sponsored('0.0024', '5'))
    await wallet.control('requote')
    await wallet.button('Sign with passkey').click()
    await expect(note(page)).toHaveText(copy.quoteChanged)
    await expect(review.getByRole('status')).toHaveText(copy.quoteChanged)
    await expect(review.locator('.callout-accent')).toHaveText(sponsored('0.0025', '5'))
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(wallet.button('Review updated quote')).toBeEnabled()
    expect(await prompts()).toBe(0)
    expect(api.signatures()).toEqual([])
  })
})

// ── redeem ──────────────────────────────────────────────────────────────────────────────────

test.describe('redeem from the form', () => {
  test('review names controller, burn reference and what you sign; burned is never shown as paid', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await startRedeem(wallet, '3.00')
    const c = card(wallet)
    const id = await boundId(wallet)
    const ref = reference(m, id, 'redemption')
    await expect(c.title).toHaveText('Redemption 3 demoUSD')
    await expect(c.badge).toHaveText('Awaiting signature')
    await expectSteps(c.steps, [
      ['Review and sign', 'active'],
      ['Burn', 'todo'],
      ['Bank payout', 'todo'],
    ])

    const review = wallet.review
    const { quote } = await readOperation(page, id)
    await expect(review.getByRole('heading', { name: 'Review redemption' })).toBeVisible()
    await expect(review.locator('.figure-label')).toHaveText('You burn')
    await expect(review.locator('.figure')).toHaveText('3 demoUSD')
    await expect(fact(review, 'Network')).toHaveText('Tempo Moderato (42431)')
    await expect(fact(review, 'Token contract')).toHaveText(m.token)
    await expect(fact(review, 'You receive')).toHaveText('3.00 USD')
    await expect(fact(review, 'Payout account')).toHaveText('Checking')
    await expect(fact(review, 'What you sign')).toHaveText(
      'Approve exactly 3 demoUSD for Demo Issuer’s redemption contract and redeem it, in one ' +
        'transaction.',
    )
    await expect(fact(review, 'Atomic calls')).toHaveCount(0)
    await expect(fact(review, 'Controller')).toHaveText(m.controller)
    await expect(fact(review, 'Burn reference')).toHaveText(ref)
    await expect(fact(review, 'Valid until')).toHaveText(await validUntil(page, quote!))
    await expect(fact(review, 'Entered recipient')).toHaveCount(0)
    await expect(review.locator('.callout')).toHaveText(sponsored('0.0024', '3'))
    await expect(review.locator('.field-hint')).toHaveText(copy.countdown)
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(cancelButton(wallet)).toBeEnabled()
    await expectNoPaid(page, wallet)

    await wallet.simulateSignature()
    await wallet.checkStatus()
    await expect(c.badge).toHaveText('Queued for submission')
    await expect(c.message).toHaveText(copy.signed)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Burn', 'active'],
      ['Bank payout', 'todo'],
    ])
    await expectNoPaid(page, wallet)

    await wallet.advance(2_000)
    await expect(c.badge).toHaveText('Submitted, awaiting finality')
    await expectNoPaid(page, wallet)
    await expect(balance(page, '42.5')).toBeVisible()

    await wallet.advance(4_000)
    await expect(c.badge).toHaveText('Burned, payout pending')
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Burn', 'done'],
      ['Bank payout', 'active'],
    ])
    await expect(c.message).toHaveText(copy.burned)
    await expect(c.receipt).toHaveCount(0)
    await expectInFlight(wallet)
    await expect(balance(page, '39.5')).toBeVisible()
    await expectNoPaid(page, wallet)
    await expectBlocked(wallet, 'Deposit', stillOpen('redemption', '3 demoUSD'))
    await wallet.go('Redeem')
    await expect(c.id).toHaveText(id)
    await wallet.tab('Transaction history').click()
    const { history } = await readWallet(page)
    const entry = history.items.find((item) => item.request?.id === id)
    expect(entry).toMatchObject({
      key: `op:${id}`,
      request: { kind: 'redemption', state: 'burned' },
      movement: { units: '3000000', direction: 'outgoing' },
    })
    const { block, hash } = entry!.movement!
    const burn = page.getByRole('tabpanel').locator(`[data-entry="op:${id}"]`)
    await expect(burn.locator('strong')).toHaveText('Sent 3 demoUSD')
    await expect(burn).toContainText(`Redeemed through the Demo Issuer controller Block ${block}`)
    await expect(burn.locator('.badge')).toHaveText('Burned, payout pending')

    await wallet.advance(6_000)
    await expect(c.badge).toHaveText('Finalized')
    const r = c.receipt
    await expect(r.getByRole('heading', { name: 'Redemption paid', exact: true })).toBeVisible()
    await expect(burn.locator('.badge')).toHaveText('Finalized')
    await expect(fact(r, 'Finalized block')).toHaveText(block)
    await expect(r.locator('a[href*="/tx/"]')).toHaveAttribute(
      'href',
      `https://explore.testnet.tempo.xyz/tx/${hash}`,
    )
    await expect(r.locator('.figure')).toHaveText('3 demoUSD')
    await expect(fact(r, 'Bank account')).toHaveText('Checking')
    await expect(fact(r, 'Bank receipt')).toHaveText(uuid)
    await expect(fact(r, 'Actual fee')).toHaveText('0.002316 demoUSD')
    await expect(fact(r, 'Fee payer')).toHaveText(`Demo Issuer ${m.sponsor}`)
    await expect(fact(r, 'Reference')).toHaveText(ref)
    await expect(fact(r, 'Actual credited address')).toHaveCount(0)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Burn', 'done'],
      ['Bank payout', 'done'],
    ])
    await expect(balance(page, '39.5')).toBeVisible()
    await expect(c.id).toHaveText(id)
    await expectFinished(wallet)

    // Overview never shows a finished payment: going there closes it.
    await wallet.go('Overview')
    await expect(wallet.operation).toHaveCount(0)
    await expect.poll(() => journal(wallet)).toBeNull()
    await expect(balance(page, '39.5')).toBeVisible()
  })

  test('/redeem opens the Redeem view; it reviews, burns and pays out through the same journal', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/redeem' })
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Redeem')
    const redeem = page.getByRole('region', { name: 'Redeem to USD' })
    const amount = redeem.getByLabel('Amount in demoUSD')
    await expect(amount).toHaveValue('')
    await expect(redeem.getByLabel('Bank account')).toHaveValue('fake:checking')
    await expectFree(page)
    await amount.fill('2')
    await redeem.getByRole('button', { name: 'Prepare for review', exact: true }).click()
    const c = card(wallet)
    const id = await boundId(wallet)
    expect(id).toBe((await journal(wallet))?.id)
    await expect(redeem).toHaveCount(0)
    await expect(c.title).toHaveText('Redemption 2 demoUSD')
    await expect(c.badge).toHaveText('Awaiting signature')
    await expect(fact(wallet.review, 'Burn reference')).toHaveText(reference(m, id, 'redemption'))
    await expect(fact(wallet.review, 'You receive')).toHaveText('2.00 USD')
    expect(await journal(wallet)).toMatchObject({
      id,
      handedOff: false,
      terms: { kind: 'redemption', amount: '2', alias: 'fake:checking' },
    })

    await wallet.simulateSignature()
    await wallet.checkStatus()
    await expect(c.badge).toHaveText('Queued for submission')
    await wallet.advance(6_000)
    await expect(c.badge).toHaveText('Burned, payout pending')
    await expect(c.message).toHaveText(copy.burned)
    await expectNoPaid(page, wallet)
    await expectInFlight(wallet)

    await wallet.advance(6_000)
    await expect(c.badge).toHaveText('Finalized')
    await expect(c.receipt.getByRole('heading')).toHaveText('Redemption paid')
    await expectFinished(wallet)
    expect(await journal(wallet)).toMatchObject({ id })

    // Dismiss receipt closes it and shows an empty form, ready for the next one.
    await dismissReceipt(wallet, 'Redeem')
    await expect(amount).toHaveValue('')
  })
})

// ── cancelling an unsigned review ───────────────────────────────────────────────────────────

test.describe('cancel an unsigned review', () => {
  test('Cancel expires the review on the server, closes the journal and returns the form', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('redeem-review', { path: '/redeem' })
    const prompts = await countPrompts(page)
    const id = await boundId(wallet)
    await expect(form(page)).toHaveCount(0)
    await expect(wallet.review.locator('.button-row').getByRole('button')).toHaveText([
      'Sign with passkey',
      'Cancel',
    ])
    await cancelButton(wallet).click()

    // The form comes back with the cancelled terms as its draft.
    await expect(wallet.operation).toHaveCount(0)
    const redeem = page.getByRole('region', { name: 'Redeem to USD' })
    await expect(redeem.getByLabel('Amount in demoUSD')).toHaveValue('20.00')
    await expect(redeem.getByLabel('Bank account')).toHaveValue('fake:checking')
    await expect(
      touch() ? redeem.locator('h2') : redeem.getByLabel('Amount in demoUSD'),
    ).toBeFocused()
    await expectFree(page)
    await expect(note(page)).toHaveText('')
    expect(await journal(wallet)).toBeNull()

    // Exactly one cancellation, for this operation, bound to this wallet; nothing was signed.
    const [cancel, ...extra] = api.cancels()
    expect(extra).toEqual([])
    expect(cancel!.path).toBe(`/api/operations/${id}/cancel`)
    expect(cancel!.headers['x-expected-wallet']).toBe(fixedWallet)
    expect(api.signatures()).toEqual([])
    expect(await prompts()).toBe(0)
    expect((await readOperation(page, id)).state).toBe('expired')

    // The cancelled request keeps its ID in history, as Expired.
    await wallet.tab('Transaction history').click()
    const row = page.getByRole('tabpanel').locator(`[data-entry="op:${id}"]`)
    await expect(row.locator('.badge')).toHaveText('Expired')

    // Nothing else is blocked by it any more.
    await wallet.go('Deposit')
    await page.getByLabel('Amount in USD').fill('1.00')
    await expectFree(page)
  })

  test('Cancel on Overview closes the review there; the Send form keeps what was entered', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
    await boundId(wallet)
    await cancelButton(wallet).click()
    await expect(wallet.operation).toHaveCount(0)
    await expect.poll(() => journal(wallet)).toBeNull()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
    await wallet.go('Send')
    await expect(page.getByLabel('Amount in demoUSD')).toHaveValue('5')
    await expect(page.getByLabel('Recipient address')).toHaveValue(peers.ada)
    await expectFree(page)
  })

  test('a double-click on Cancel sends one cancellation', async ({ wallet, page }) => {
    const api = recordApi(page)
    await wallet.open('send-review', { path: '/send' })
    const id = await boundId(wallet)
    const release = deferred()
    await page.route(`**/api/operations/${id}/cancel`, async (route) => {
      await release.promise
      await route.continue()
    })
    const cancel = cancelButton(wallet)
    await cancel.dblclick()
    await expect(cancel).toBeDisabled()
    await expect(wallet.button('Sign with passkey')).toHaveAttribute('aria-disabled', 'true')
    release.resolve()
    await expect(wallet.operation).toHaveCount(0)
    await expect(page.getByLabel('Amount in demoUSD')).toHaveValue('5')
    await expect(note(page)).toHaveText('')
    expect(api.cancels()).toHaveLength(1)
    expect(api.signatures()).toEqual([])
    expect(await journal(wallet)).toBeNull()
  })

  test('a review signed meanwhile is not cancelled: the refusal shows, then its submitted state', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 409/)
    const api = recordApi(page)
    await wallet.open('send-review', { path: '/send' })
    const c = card(wallet)
    const id = await boundId(wallet)
    const notes = await recordNotes(page)

    // The relay accepts a signature for this operation (another device or tab) before Cancel.
    await wallet.simulateSignature()
    await cancelButton(wallet).click()
    await expect.poll(notes).toContain(copy.cancelSigned)
    await expect(c.badge).toHaveText('Queued for submission')
    await expect(c.message).toHaveText(copy.signed)
    await expect(wallet.review).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(c.id).toHaveText(id)

    // The journal keeps the original request; no form comes back for a second payment.
    expect(await journal(wallet)).toMatchObject({ id })
    await expect(form(page)).toHaveCount(0)
    expect(api.cancels()).toHaveLength(1)
    expect(api.signatures()).toEqual([])
    expect(api.creates()).toEqual([])

    // When it finishes, its receipt follows; the next form starts empty, not with these terms.
    await wallet.advance(7_000)
    await expect(c.receipt.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await dismissReceipt(wallet, 'Send')
    await expect(page.getByLabel('Recipient address')).not.toHaveValue(peers.ada)
    expect(api.cancels()).toHaveLength(1)
  })

  test('a failed cancellation keeps the review, its journal entry and Sign', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('send-review', { path: '/send' })
    const id = await boundId(wallet)
    const saved = await journal(wallet)
    await page.route(`**/api/operations/${id}/cancel`, (route) =>
      route.fulfill({ status: 503, json: { error: 'Injected' } }),
    )
    await cancelButton(wallet).click()
    await expect(note(page)).toHaveText(copy.unavailable)
    await expect(wallet.review).toBeVisible()
    await expect(card(wallet).badge).toHaveText('Awaiting signature')
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(cancelButton(wallet)).toBeEnabled()
    await expect(form(page)).toHaveCount(0)
    expect(await journal(wallet)).toEqual(saved)
    expect((await readOperation(page, id)).state).toBe('prepared')
  })
})

// ── real passkey signing (Chromium virtual authenticator) ───────────────────────────────────

test.describe('real passkey signing', { tag: '@webauthn' }, () => {
  test('Sign with passkey posts a 0x78 envelope with the current quote ID', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('send-review', { passkeys: 'virtual', path: '/send' })
    await virtualAuthenticator(page)
    const c = card(wallet)
    const id = await boundId(wallet)
    const { quote } = await readOperation(page, id)
    const before = api.calls.length
    await wallet.button('Sign with passkey').click()
    await expect(c.badge).toHaveText('Queued for submission')

    const [signature, ...extra] = api.signatures()
    expect(extra).toEqual([])
    expect(signature!.path).toBe(`/api/operations/${id}/signature`)
    expect(signature!.headers['x-expected-wallet']).toBe(fixedWallet)
    expect(signature!.headers['content-type']).toBe('application/json')
    expect(signature!.headers['idempotency-key']).toBeUndefined()
    const body = JSON.parse(signature!.raw!) as Record<string, string>
    expect(Object.keys(body)).toEqual(['signedTransaction', 'quoteId'])
    expect(body.signedTransaction).toMatch(/^0x78[\da-f]+$/)
    expect(body.quoteId).toBe(quote!.quoteId)

    // The review was re-read before and after the passkey prompt, then submitted once.
    const during = api.calls.slice(before, api.calls.indexOf(signature!))
    expect(during.filter((call) => call.path === `/api/operations/${id}`)).toHaveLength(2)

    expect(await journal(wallet)).toMatchObject({ id, handedOff: true })
    await expect(wallet.review).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(c.message).toHaveText(copy.signed)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Submitted', 'active'],
      ['Delivered', 'todo'],
    ])
    await wallet.advance(2_000)
    await expect(c.badge).toHaveText('Submitted, awaiting finality')
    await wallet.advance(5_000)
    await expect(c.receipt.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await expect(balance(page, '37.5')).toBeVisible()
    await expectFinished(wallet)
    await expect(c.id).toHaveText(id)
    expect(api.cancels()).toEqual([])
  })

  test('a redemption from the form signs once and settles to Redemption paid', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('funded', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    await startRedeem(wallet, '3')
    const c = card(wallet)
    const id = await boundId(wallet)
    const { quote } = await readOperation(page, id)
    await wallet.button('Sign with passkey').click()
    await expect(c.badge).toHaveText('Queued for submission')
    expect(api.signatures().map((s) => JSON.parse(s.raw!) as Record<string, string>)).toEqual([
      { signedTransaction: expect.stringMatching(/^0x78[\da-f]+$/), quoteId: quote!.quoteId },
    ])
    await wallet.advance(6_000)
    await expect(c.badge).toHaveText('Burned, payout pending')
    await expectNoPaid(page, wallet)
    await wallet.advance(6_000)
    await expect(c.receipt.getByRole('heading', { name: 'Redemption paid' })).toBeVisible()
    await expectFinished(wallet)
  })

  test('a 412 stale quote clears the handoff and the new quote is signed after review', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 412/)
    const api = recordApi(page)
    await wallet.open('send-review', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    const c = card(wallet)
    const id = await boundId(wallet)
    const { quote: first } = await readOperation(page, id)
    let stale = true
    await page.route(`**/api/operations/${id}/signature`, async (route) => {
      if (stale) {

        // The quote is revised after the wallet's last check and before the relay sees it.
        stale = false
        await wallet.control('requote')
        await readOperation(page, id)
      }

      await route.continue()
    })
    await wallet.button('Sign with passkey').click()
    await expect(note(page)).toHaveText(copy.staleQuote)
    await expect(wallet.review.getByRole('status')).toHaveText(copy.quoteChanged)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(c.badge).toHaveText('Awaiting signature')
    await expect(wallet.review.locator('.callout-accent')).toContainText('0.0025 demoUSD')
    expect(await journal(wallet)).toMatchObject({ id, handedOff: false })

    const { quote: second } = await readOperation(page, id)
    expect(second!.quoteId).not.toBe(first!.quoteId)
    await wallet.button('Review updated quote').click()
    await wallet.button('Sign with passkey').click()
    await expect(c.badge).toHaveText('Queued for submission')
    expect(
      api.signatures().map((s) => (JSON.parse(s.raw!) as { quoteId: string }).quoteId),
    ).toEqual([first!.quoteId, second!.quoteId])
    expect(await journal(wallet)).toMatchObject({ id, handedOff: true })
  })

  test('an unconfirmed handoff (503) is never offered for signing or cancelling again', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    const api = recordApi(page)
    await wallet.open('send-review', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    const c = card(wallet)
    const id = await boundId(wallet)
    await page.route(`**/api/operations/${id}/signature`, (route) =>
      route.fulfill({ status: 503, json: { error: 'Relay unavailable' } }),
    )
    await wallet.button('Sign with passkey').click()
    await expect(note(page)).toHaveText(copy.unavailable)
    await expect(c.badge).toHaveText('Checking signature delivery')
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(wallet.review).toHaveCount(0)
    await expectSteps(c.steps, [
      ['Review and sign', 'uncertain'],
      ['Submitted', 'todo'],
      ['Delivered', 'todo'],
    ])
    expect(await journal(wallet)).toMatchObject({ id, handedOff: true })

    await wallet.reload()
    await expect(c.badge).toHaveText('Checking signature delivery')
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await wallet.checkStatus()
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    expect(api.signatures()).toHaveLength(1)
    expect(api.cancels()).toEqual([])
  })

  test('a lost signature response follows the accepted operation instead of re-signing', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/Failed to load resource|net::ERR_FAILED/)
    const api = recordApi(page)
    await wallet.open('send-review', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    const c = card(wallet)
    const id = await boundId(wallet)
    await page.route(`**/api/operations/${id}/signature`, async (route) => {
      expect((await route.fetch()).status()).toBe(204)
      await route.abort('failed')
    })

    // Record every message the page shows: the warning appears, then clears once the read-back
    // confirms the operation was accepted (it is no longer true that nothing was verified).
    const notes = await recordNotes(page)
    await wallet.button('Sign with passkey').click()
    await expect(c.badge).toHaveText('Queued for submission')
    await expect(note(page)).toHaveText('')
    expect(await notes()).toContain(copy.lost)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    expect(await journal(wallet)).toMatchObject({ id, handedOff: true })
    expect(api.signatures()).toHaveLength(1)
  })
})

// ── quote revision ──────────────────────────────────────────────────────────────────────────

test.describe('quote revision', () => {
  test('a revised quote replaces Sign with passkey until it is acknowledged', async ({
    wallet,
  }) => {
    await wallet.open('send-review')
    const review = wallet.review
    const fee = review.locator('.callout-accent')
    await expect(fee).toHaveText(sponsored('0.0024', '5'))
    await expect(review.getByRole('status')).toHaveCount(0)
    await wallet.control('requote')
    await wallet.checkStatus()
    await expect(review.getByRole('status')).toHaveText(copy.quoteChanged)
    await expect(fee).toHaveText(sponsored('0.0025', '5'))
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(wallet.button('Review updated quote')).toBeEnabled()
    await wallet.button('Review updated quote').click()
    await expect(review.getByRole('status')).toHaveCount(0)
    await expect(wallet.button('Review updated quote')).toHaveCount(0)
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
  })

  test('the redemption review also requires acknowledging a revised quote', async ({ wallet }) => {
    await wallet.open('redeem-review')
    await wallet.control('requote')
    await wallet.checkStatus()
    await expect(wallet.review.getByRole('status')).toHaveText(copy.quoteChanged)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await wallet.button('Review updated quote').click()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
  })
})

// ── scenarios ───────────────────────────────────────────────────────────────────────────────

test.describe('saved instruction scenarios', () => {
  test('send-hold: the predicted hold is explained, signing is blocked and Cancel frees it', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('send-hold', { path: '/send' })
    const c = card(wallet)
    const review = wallet.review
    await expect(c.badge).toHaveText('Awaiting signature')
    await expect(fact(review, 'Delivery route')).toHaveText(
      `Entered: ${peers.ben} → ReceivePolicyGuard (expected hold): ${guard}`,
    )
    await expect(fact(review, 'Claim authority (not a destination)')).toHaveText(fixedWallet)
    await expect(review.getByRole('alert')).toHaveText(copy.hold)
    await expect(review.locator('.operation-message')).toHaveText(copy.blockedReview)
    await expect(review.locator('.field-hint')).toHaveCount(0)
    await expect(fact(review, 'Entered recipient')).toHaveCount(0)
    await expect(wallet.button('Sign with passkey')).toBeDisabled()
    await expect(wallet.button('Review updated quote')).toHaveCount(0)
    await wallet.checkStatus()
    await expect(wallet.button('Sign with passkey')).toBeDisabled()
    await expect(page.getByText('Transfer credited')).toHaveCount(0)
    await expectBlocked(wallet, 'Deposit', stillOpen('transfer', '5 demoUSD'))

    // Cancel is the way out of a blocked review: the form comes back to change the recipient.
    await wallet.go('Send')
    await expect(cancelButton(wallet)).toBeEnabled()
    await cancelButton(wallet).click()
    await expect(wallet.operation).toHaveCount(0)
    await expect(page.getByLabel('Recipient address')).toHaveValue(peers.ben)
    await expect(page.getByLabel('Amount in demoUSD')).toHaveValue('5')
    await expectFree(page)
    expect(await journal(wallet)).toBeNull()
    expect(api.cancels()).toHaveLength(1)
    expect(api.signatures()).toEqual([])
  })

  test('send-handed-off: delivery is checked, never signed or cancelled again', async ({
    wallet,
  }) => {
    await wallet.open('send-handed-off')
    const c = card(wallet)
    await expect(c.badge).toHaveText('Checking signature delivery')
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    await expect(c.callout).toContainText('Do not sign again')
    await expectSteps(c.steps, [
      ['Review and sign', 'uncertain'],
      ['Submitted', 'todo'],
      ['Delivered', 'todo'],
    ])
    await expect(wallet.review).toHaveCount(0)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expectInFlight(wallet)
    await wallet.checkStatus()
    await expect(c.badge).toHaveText('Checking signature delivery')
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expectBlocked(wallet, 'Deposit', stillOpen('transfer', '5 demoUSD'))
    await wallet.go('Send')
    await expect(c.badge).toHaveText('Checking signature delivery')
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(form(wallet.page)).toHaveCount(0)
  })

  test('uncertain: reconciling under the same ID, no second payment offered', async ({
    wallet,
    page,
  }) => {
    await wallet.open('uncertain')
    const c = card(wallet)
    const id = await boundId(wallet)
    await expect(c.badge).toHaveText('Outcome uncertain, reconciling')
    await expect(c.callout).toHaveText(copy.outcomeUncertain)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Submitted', 'uncertain'],
      ['Delivered', 'todo'],
    ])
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expectInFlight(wallet)
    await expect(balance(page, '42.5')).toBeVisible()
    await expect(pendingBadge(page)).toHaveText('1 pending')
    await wallet.advance(60_000)
    await expect(c.id).toHaveText(id)
    await expect(c.badge).toHaveText('Outcome uncertain, reconciling')
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expectBlocked(wallet, 'Redeem', stillOpen('transfer', '5 demoUSD'))

    // Its own view shows the same reconciling request, and no form for a second payment.
    await wallet.go('Send')
    await expect(c.id).toHaveText(id)
    await expect(c.badge).toHaveText('Outcome uncertain, reconciling')
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(form(page)).toHaveCount(0)
  })

  test('send-submitted: handed to Demo Issuer, pending is not credited', async ({ wallet, page }) => {
    await wallet.open('send-submitted')
    const c = card(wallet)
    await expect(c.badge).toHaveText('Submitted, awaiting finality')
    await expect(c.message).toHaveText(copy.signed)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Submitted', 'active'],
      ['Delivered', 'todo'],
    ])
    await expect(c.receipt).toHaveCount(0)
    await expect(page.getByText('Transfer credited')).toHaveCount(0)
    await expectInFlight(wallet)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(balance(page, '42.5')).toBeVisible()
    await expect(pendingBadge(page)).toHaveText('1 pending')
    await expectBlocked(wallet, 'Redeem', stillOpen('transfer', '5 demoUSD'))
  })

  test('send-failed: terminal copy on its own view, original history ID, closed on leaving', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-failed', { path: '/send' })
    const c = card(wallet)
    const id = await boundId(wallet)
    await expect(c.badge).toHaveText('Failed, not settled')
    await expect(c.badge).toHaveClass('badge badge-danger')
    await expect(c.message).toHaveText(copy.notSent)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Submitted', 'error'],
      ['Delivered', 'todo'],
    ])
    await expect(c.receipt).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(balance(page, '42.5')).toBeVisible()
    await expectFinished(wallet)
    await wallet.tab('Transaction history').click()
    const row = page.getByRole('tabpanel').locator('.activity-row', {
      has: page.getByRole('button', { name: id }),
    })
    await expect(row.locator('.badge')).toHaveText('Failed, not settled')
    expect(await journal(wallet)).toMatchObject({ id })

    // Leaving closes it; history keeps the failed request under its ID.
    await wallet.go('Activity')
    await expect(wallet.operation).toHaveCount(0)
    await expect.poll(() => journal(wallet)).toBeNull()
    await wallet.tab('Transaction history').click()
    await expect(row.locator('.badge')).toHaveText('Failed, not settled')
    await wallet.go('Send')
    await expect(wallet.operation).toHaveCount(0)
    await expectFree(page)
  })

  test('redeem-expired: Expired on its own view; dismissing it leaves an empty form', async ({
    wallet,
    page,
  }) => {
    await wallet.open('redeem-expired', { path: '/redeem' })
    const c = card(wallet)
    await expect(c.title).toHaveText('Redemption 20 demoUSD')
    await expect(c.badge).toHaveText('Expired')
    await expect(c.message).toHaveText(copy.notSent)
    await expectSteps(c.steps, [
      ['Review and sign', 'error'],
      ['Burn', 'todo'],
      ['Bank payout', 'todo'],
    ])
    await expect(wallet.review).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(page.getByText('Redemption paid')).toHaveCount(0)
    await expect(balance(page, '42.5')).toBeVisible()
    await expectFinished(wallet)
    await dismissReceipt(wallet, 'Redeem')
  })

  test('send-handed-off while the operation read is pending: uncertain, never in progress', async ({
    wallet,
    page,
  }) => {
    const release = deferred()
    await page.route(/\/api\/operations\/[\da-f-]{36}$/, async (route) => {
      await release.promise
      await route.continue()
    })
    await wallet.open('send-handed-off')
    const c = card(wallet)
    await expect(c.badge).toHaveText('Checking status')
    await expectSteps(c.steps, [
      ['Review and sign', 'uncertain'],
      ['Submitted', 'todo'],
      ['Delivered', 'todo'],
    ])
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(c.root).not.toContainText('(in progress)')
    release.resolve()
    await expect(c.badge).toHaveText('Checking signature delivery')
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    await expect(cancelButton(wallet)).toHaveCount(0)
  })

  test('send-handed-off when the operation read fails: uncertain, never in progress', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await page.route(/\/api\/operations\/[\da-f-]{36}$/, (route) =>
      route.fulfill({ status: 503, json: { error: 'Injected' } }),
    )
    await wallet.open('send-handed-off')
    const c = card(wallet)
    await expect(note(page)).toHaveText(`${copy.readFailed} ${copy.unavailable}`)
    await expect(c.badge).toHaveText('Checking status')
    await expectSteps(c.steps, [
      ['Review and sign', 'uncertain'],
      ['Submitted', 'todo'],
      ['Delivered', 'todo'],
    ])
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    await expect(c.root).not.toContainText('(in progress)')
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expectInFlight(wallet)
  })

  test('/redeem with a handed-off redemption whose read fails stays uncertain', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('redeem-review', { path: '/redeem' })
    await expect(wallet.review).toBeVisible()
    const { journalKey } = await wallet.state()
    await page.evaluate((k) => {
      const entry = JSON.parse(localStorage.getItem(k)!) as Record<string, unknown>
      localStorage.setItem(k, JSON.stringify({ ...entry, handedOff: true }))
    }, journalKey)
    await page.route(/\/api\/operations\/[\da-f-]{36}$/, (route) =>
      route.fulfill({ status: 503, json: { error: 'Injected' } }),
    )
    await wallet.reload()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Redeem')
    const c = card(wallet)
    await expect(note(page)).toHaveText(`${copy.readFailed} ${copy.unavailable}`)
    await expect(c.badge).toHaveText('Checking status')
    await expectSteps(c.steps, [
      ['Review and sign', 'uncertain'],
      ['Burn', 'todo'],
      ['Bank payout', 'todo'],
    ])
    await expect(c.callout).toHaveText(copy.deliveryUncertain)
    await expect(c.root).not.toContainText('(in progress)')
    await expect(wallet.review).toHaveCount(0)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(form(page)).toHaveCount(0)
  })

  test('a failed deposit keeps its bank credit under the same ID', async ({ wallet, page }) => {
    await rewriteOperations(page, (op) => {
      op.state = 'failed'
    })
    await wallet.open('deposit-pending', { path: '/deposit' })
    const c = card(wallet)
    await boundId(wallet)
    await expect(c.title).toHaveText('Deposit 25.00 USD')
    await expect(c.badge).toHaveText('Failed, not settled')
    await expect(c.message).toHaveText(copy.depositFailed)
    await expectSteps(c.steps, [
      ['Bank credit', 'done'],
      ['Mint on Tempo', 'error'],
      ['Finalized', 'todo'],
    ])
    await expect(page.getByText('Deposit issued')).toHaveCount(0)
    await expectFinished(wallet)
  })

  test('a held delivery is Finalized in the warning tone and never called credited', async ({
    wallet,
    page,
  }) => {
    await rewriteOperations(page, (op) => {
      const terms = op.terms as { kind: string; recipient: Address }

      if (op.state === 'finalized' && terms.kind === 'transfer')
        (op.receipt as Record<string, unknown>).delivery = heldDelivery(terms.recipient)
    })
    await wallet.open('send-receipt', { path: '/send' })
    const c = card(wallet)
    const r = c.receipt
    await expect(r.getByRole('heading')).toHaveText('Delivery held by ReceivePolicyGuard')
    await expect(c.badge).toHaveText('Finalized')
    await expect(c.badge).toHaveClass('badge badge-warning')
    await expect(fact(r, 'Entered recipient')).toHaveText(peers.ada)
    await expect(fact(r, 'Actual holding address')).toHaveText(guard)
    await expect(fact(r, 'Claim authority (not a destination)')).toHaveText(fixedWallet)
    await expect(fact(r, 'Actual credited address')).toHaveCount(0)
    await expectSteps(
      c.steps,
      [
        ['Review and sign', 'done'],
        ['Submitted', 'done'],
        ['Held by policy', 'error'],
      ],
      null,
    )
    await expect(page.getByText('Transfer credited')).toHaveCount(0)
    await expectFinished(wallet)
  })

  test('redeem-payout-pending: burned, payout pending, nothing to dismiss, no paid wording', async ({
    wallet,
    page,
  }) => {
    await wallet.open('redeem-payout-pending')
    const c = card(wallet)
    await expect(c.badge).toHaveText('Burned, payout pending')
    await expect(c.message).toHaveText(copy.burned)
    await expectSteps(c.steps, [
      ['Review and sign', 'done'],
      ['Burn', 'done'],
      ['Bank payout', 'active'],
    ])
    await expectInFlight(wallet)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(pendingBadge(page)).toHaveText('1 pending')
    await expectNoPaid(page, wallet)
  })
})

// ── journal recovery ────────────────────────────────────────────────────────────────────────

test.describe('journal recovery', () => {
  test('a reload mid-deposit resumes the same operation without a new create', async ({
    wallet,
    page,
  }) => {
    const api = recordApi(page)
    await wallet.open('funded')
    await startDeposit(wallet, '10.00')
    const id = await boundId(wallet)
    const c = card(wallet)
    await wallet.reload()
    await expect(page).toHaveURL(/\/deposit$/)
    await expect(c.id).toHaveText(id)
    await expect(c.badge).toHaveText('Bank credit recorded, mint pending')
    expect(api.creates()).toHaveLength(1)
    await expect.poll(() => api.reads(id).length).toBeGreaterThan(0)
    const finished = await terminalRead(page, id, api.calls)
    await wallet.advance(10_000)
    await expect(c.receipt.getByRole('heading', { name: 'Deposit issued' })).toBeVisible()
    await expect(c.id).toHaveText(id)
    await expectFinished(wallet)
    expect(api.creates()).toHaveLength(1)

    // The read that saw it finish asks for the balance straight away, not a poll later.
    expect(finished.at).toBeGreaterThanOrEqual(0)
    await expect.poll(() => api.snapshots(finished.at).length).toBeGreaterThan(0)
    await expect(balance(page, '52.5')).toBeVisible()
  })

  test('a reload during review keeps the same reviewed operation', async ({ wallet, page }) => {
    const api = recordApi(page)
    await wallet.open('funded')
    await startSend(wallet, peers.ada, '2.5')
    const id = await boundId(wallet)
    await wallet.reload()
    await expect(card(wallet).id).toHaveText(id)
    await expect(wallet.review.locator('.figure')).toHaveText('2.5 demoUSD')
    await expect(fact(wallet.review, 'Entered recipient')).toHaveText(peers.ada)
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(cancelButton(wallet)).toBeEnabled()
    expect(api.creates()).toHaveLength(1)
    expect(await journal(wallet)).toMatchObject({ id, handedOff: false })
  })

  test('a lost create response is recovered by Check status with the same key', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/Failed to load resource|net::ERR_FAILED/)
    const api = recordApi(page)
    await wallet.open('funded')
    let committed = ''
    await page.route(
      '**/api/deposits',
      async (route) => {

        // The service commits the operation, but its response never reaches the browser.
        committed = ((await (await route.fetch()).json()) as { id: string }).id
        await route.abort('failed')
      },
      { times: 1 },
    )
    await startDeposit(wallet, '10.00')
    const c = card(wallet)
    await expect(note(page)).toHaveText(copy.lost)
    expect(committed).toMatch(uuid)
    const saved = (await journal(wallet))!
    expect(saved.id).toBeUndefined()
    await expect(c.badge).toHaveText('Checking status')
    await expect(c.title).toHaveText('Deposit 10.00 USD')

    // The unbound request key is for assistive technology only; no ID is claimed yet.
    await expect(c.id).toHaveText(`Request key: ${saved.key}`)
    await expect(c.id).toHaveClass(/\bsr-only\b/)
    await expect(c.idLabel).toHaveCount(0)
    await expect(c.message).toHaveText(copy.recover)

    // Nothing is known to be in progress until the request is read back.
    await expectSteps(
      c.steps,
      [
        ['Bank credit', 'todo'],
        ['Mint on Tempo', 'todo'],
        ['Finalized', 'todo'],
      ],
      null,
    )
    await expectInFlight(wallet)
    await expect(cancelButton(wallet)).toHaveCount(0)
    await expect(wallet.button('Check status')).toBeEnabled()

    // Neither changing views, automatic checks nor a reload may replay the unbound key.
    await expectBlocked(wallet, 'Send', stillOpen('deposit', '10.00 USD'))
    await wallet.go('Deposit')
    await expect(c.id).toHaveText(`Request key: ${saved.key}`)
    await wallet.reload()
    await expect(c.id).toHaveText(`Request key: ${saved.key}`)
    await expect(c.badge).toHaveText('Checking status')
    await expect(c.message).toHaveText(copy.recover)
    expect(api.creates()).toHaveLength(1)

    await wallet.checkStatus()
    await expect(c.id).toHaveText(committed)
    await expect(c.id).not.toHaveClass(/\bsr-only\b/)
    await expect(c.idLabel).toHaveText('ID')
    await expect(c.badge).toHaveText('Bank credit recorded, mint pending')
    await expect(c.message).toHaveText(copy.funded)
    await expect(note(page)).toHaveText('')
    const [first, second, ...extra] = api.creates()
    expect(extra).toEqual([])
    expect(second!.headers['idempotency-key']).toBe(saved.key)
    expect(first!.headers['idempotency-key']).toBe(saved.key)
    expect(second!.raw).toBe(first!.raw)
    expect((await readWallet(page)).pending.map((p) => p.id)).toEqual([committed])
    expect(await journal(wallet)).toMatchObject({ key: saved.key, id: committed })
  })

  for (const [status, message] of [
    [409, copy.conflict],
    [500, 'Service unavailable (500). Check the original request.'],
    [503, copy.unavailable],
  ] as const) {
    test(`a ${status} create keeps the key until Check status recovers it`, async ({
      wallet,
      page,
    }) => {
      wallet.allowConsole(new RegExp(`status of ${status}`))
      const api = recordApi(page)
      await wallet.open('funded')
      await page.route(
        '**/api/transfers',
        (route) => route.fulfill({ status, json: { error: 'Injected' } }),
        { times: 1 },
      )
      await startSend(wallet, peers.ada, '2')
      const c = card(wallet)
      await expect(note(page)).toHaveText(message)
      const saved = (await journal(wallet))!
      expect(saved).toMatchObject({ handedOff: false })
      expect(saved.id).toBeUndefined()
      await expect(c.badge).toHaveText('Checking status')
      await expect(c.id).toHaveText(`Request key: ${saved.key}`)
      await expect(c.message).toHaveText(copy.recover)
      await expect(cancelButton(wallet)).toHaveCount(0)
      await expectBlocked(wallet, 'Deposit', stillOpen('transfer', '2 demoUSD'))
      expect(api.creates()).toHaveLength(1)

      await wallet.go('Send')
      await wallet.checkStatus()
      const id = await boundId(wallet)
      await expect(wallet.review.locator('.figure')).toHaveText('2 demoUSD')
      const keys = api.creates().map((call) => call.headers['idempotency-key'])
      expect(keys).toEqual([saved.key, saved.key])
      expect(await journal(wallet)).toMatchObject({ key: saved.key, id })
    })
  }
})

// ── refusals ────────────────────────────────────────────────────────────────────────────────

test.describe('refusals', () => {
  test('a 422 create refusal releases the key and keeps balance and history', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 422/)
    const api = recordApi(page)
    await wallet.open('funded')

    // A definitive refusal from the service (the form already blocks spends over the balance).
    await page.route(
      '**/api/transfers',
      (route) => route.fulfill({ status: 422, json: { error: 'Insufficient finalized balance' } }),
      { times: 1 },
    )
    await startSend(wallet, peers.ada, '40')
    await expect(note(page)).toHaveText('Insufficient finalized balance')
    await expect(wallet.operation).toHaveCount(0)
    expect(await journal(wallet)).toBeNull()

    // The refused form comes back with what the user typed, ready to correct.
    const amount = page.getByLabel('Amount in demoUSD')
    await expect(amount).toHaveValue('40')
    await expect(touch() ? page.locator('.composer h2') : amount).toBeFocused()
    await expect(page.getByLabel('Recipient address')).toHaveValue(peers.ada)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Send')
    await expectFree(page)
    await expect(balance(page, '42.5')).toBeVisible()
    expect(api.creates()).toHaveLength(1)
    expect((await readWallet(page)).pending).toEqual([])
    await wallet.tab('Transaction history').click()
    await expect(page.getByText('Received 12 demoUSD')).toBeVisible()

    // A new instruction can start straight away.
    await startSend(wallet, peers.ada, '1')
    await boundId(wallet)
    await expect(note(page)).toHaveText('')
    expect(api.creates()).toHaveLength(2)
  })

  test('a 422 while reading a saved operation keeps the journal and the review', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 422/)
    await wallet.open('send-review')
    const id = await boundId(wallet)
    const saved = await journal(wallet)
    await page.route(`**/api/operations/${id}`, (route) =>
      route.fulfill({ status: 422, json: { error: 'Injected' } }),
    )
    await wallet.checkStatus()
    await expect(note(page)).toHaveText(`${copy.readFailed} Injected`)
    await expect(wallet.review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    expect(await journal(wallet)).toEqual(saved)
    await page.unroute(`**/api/operations/${id}`)
    await wallet.checkStatus()
    await expect(note(page)).toHaveText('')
    await expect(card(wallet).id).toHaveText(id)
  })
})

// ── two tabs ────────────────────────────────────────────────────────────────────────────────

test.describe('two tabs on one wallet', () => {
  test('a second tab is refused while the first holds the wallet for a create', async ({
    wallet,
    page,
    context,
  }) => {
    await wallet.open('funded')
    const { other, errors } = await quietTab(context)
    const otherApi = recordApi(other)
    await other.getByRole('link', { name: 'Deposit', exact: true }).click()
    await other.getByLabel('Amount in USD').fill('20.00')

    const arrived = deferred()
    const release = deferred()
    await page.route('**/api/deposits', async (route) => {
      arrived.resolve()
      await release.promise
      await route.continue()
    })
    await startDeposit(wallet, '10.00')
    await arrived.promise

    // This tab is creating the request: it says so, and claims no ID yet.
    const c = card(wallet)
    await expect(c.badge).toHaveText('Submitting')
    await expect(c.id).toHaveClass(/\bsr-only\b/)
    await expect(c.message).toHaveCount(0)

    await other.getByRole('button', { name: 'Confirm deposit', exact: true }).click()
    await expect(other.locator('main > p.notice').first()).toHaveText(
      'This wallet is busy in another tab. Review and try again.',
    )
    expect(otherApi.creates()).toEqual([])

    release.resolve()
    const id = await boundId(wallet)
    await expect(wallet.button('Check status')).toBeEnabled()
    await other.getByRole('button', { name: 'Check status', exact: true }).click()
    await expect(other.locator('.operation > p.mono')).toHaveText(id)
    await expect(other.locator('.operation .operation-title')).toHaveText('Deposit 10.00 USD')
    expect(otherApi.creates()).toEqual([])
    expect((await journal(wallet))?.terms).toEqual({
      kind: 'deposit',
      amount: '10.00',
      alias: 'fake:checking',
    })
    expect(errors).toEqual([])
  })

  test('a stale second tab cannot replace the saved instruction', async ({
    wallet,
    page,
    context,
  }) => {
    await wallet.open('funded')
    const { other, errors } = await quietTab(context)
    const otherApi = recordApi(other)
    await other.getByRole('link', { name: 'Send', exact: true }).click()
    await other.getByLabel('Recipient address').fill(peers.ada)
    await other.getByLabel('Amount in demoUSD').fill('1')

    await startDeposit(wallet, '10.00')
    const id = await boundId(wallet)
    await expect(wallet.button('Check status')).toBeEnabled()

    await other.getByRole('button', { name: 'Prepare for review', exact: true }).click()
    await expect(other.locator('main > p.notice').first()).toHaveText(
      'Resolve the original request before starting another.',
    )
    await expect(other.getByRole('heading', { level: 1 })).toHaveText('Send')
    await expect(other.getByRole('button', { name: 'Prepare for review' })).toBeDisabled()
    await expect(other.locator('.form-blocked > span')).toHaveText(
      stillOpen('deposit', '10.00 USD'),
    )
    await other.getByRole('button', { name: 'Back', exact: true }).click()
    await other.getByRole('link', { name: 'Deposit', exact: true }).click()
    await expect(other.locator('.operation > p.mono')).toHaveText(id)
    expect(otherApi.creates()).toEqual([])
    expect(await journal(wallet)).toMatchObject({ id, terms: { kind: 'deposit' } })
    await expect(page.locator('.operation > p.mono')).toHaveText(id)
    expect(errors).toEqual([])
  })
})

// F-07: client clock skew up to 30 seconds behind server validAfter is accepted without blocking
// signing or emitting a spurious "Quote changed" prompt when first opening a valid quote.
test.describe('clock skew tolerance', () => {
  test('validAfter 15s ahead of browser clock opens signable without a quote-changed prompt', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { epoch: EPOCH })
    const nowSec = Math.floor(EPOCH / 1000)
    const shiftQuote = async (route: Route) => {
      const response = await route.fetch()

      if (!response.ok()) return route.fulfill({ response })

      const body = (await response.json()) as {
        quote?: { validAfter: string; validBefore: string }
      }

      if (body.quote) {
        body.quote = {
          ...body.quote,
          validAfter: String(nowSec + 15),
          validBefore: String(nowSec + 135),
        }
      }

      return route.fulfill({ response, json: body })
    }

    await page.route('**/api/transfers', shiftQuote)
    await page.route('**/api/operations/*', shiftQuote)

    await startSend(wallet, peers.ben, '5')
    await expect(wallet.review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(wallet.review.getByRole('status')).toHaveCount(0)
    await expect(wallet.operation.getByRole('alert')).toHaveCount(0)
  })

  test('validAfter 35s ahead blocks until clock enters 30s skew, then opens without spurious quote-changed', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { epoch: EPOCH })
    const nowSec = Math.floor(EPOCH / 1000)
    const shiftQuote = async (route: Route) => {
      const response = await route.fetch()

      if (!response.ok()) return route.fulfill({ response })

      const body = (await response.json()) as {
        quote?: { validAfter: string; validBefore: string }
      }

      if (body.quote) {
        body.quote = {
          ...body.quote,
          validAfter: String(nowSec + 35),
          validBefore: String(nowSec + 155),
        }
      }

      return route.fulfill({ response, json: body })
    }

    await page.route('**/api/transfers', shiftQuote)
    await page.route('**/api/operations/*', shiftQuote)

    await startSend(wallet, peers.ben, '5')
    await expect(wallet.operation.getByRole('alert')).toContainText('Signing blocked.')
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)

    // Advance the browser clock 10s so validAfter is now +25s (within 30s skew).
    await page.clock.setFixedTime(new Date(EPOCH + 10_000))
    await wallet.checkStatus()

    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(wallet.operation.getByRole('alert')).toHaveCount(0)
    await expect(wallet.review.getByRole('status')).toHaveCount(0)
  })
})

// Scenario names used in this file, for grep-ability against fixtures.ts.
export const scenarios: Scenario[] = [
  'funded',
  'deposit-pending',
  'send-review',
  'send-hold',
  'send-handed-off',
  'send-submitted',
  'send-receipt',
  'send-failed',
  'uncertain',
  'redeem-review',
  'redeem-payout-pending',
  'redeem-expired',
]
