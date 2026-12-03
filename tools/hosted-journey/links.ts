// Payment links through the real wallet: a receiver creates a 1.25 demoUSD link, the QR on the
// Receive tab is decoded from a screenshot (zbarimg) and must be exactly the shown same-origin URL,
// a second fresh wallet deposits $10, opens the decoded URL, reviews and signs transferWithMemo
// with its passkey, reloads mid-flight and resumes the saved request, then the receiver reloads and
// sees the link paid with an attributed, explorer-linked receipt. The finalized Moderato receipt
// must carry the Transfer and the TransferWithMemo with the link's memo, and the service's public
// link must say paid. Failure paths: an over-precise amount is refused in the form, an unknown
// link ID shows "does not exist", and the paid link offers no second payment.
//
// Usage (moves real testnet tokens; zbarimg must be on PATH):
//   JOURNEY_ORIGIN=http://localhost:3000 MANIFEST_PATH=/abs/moderato.json \
//   JOURNEY_RUN_DIR=/abs/private-dir node --import tsx tools/hosted-journey/links.ts
// Without JOURNEY_ORIGIN it pays through https://demousd.example.
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { decodeEventLog, formatUnits, isAddressEqual, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { address, hex } from '../../web/values.ts'
import { button } from '../local-journey/browser.ts'
import { finalized, reader, type Client } from '../local-journey/chain.ts'
import {
  check,
  checkBrowserEnvironment,
  createJournal,
  explorer,
  readManifest,
  Refusal,
  type Journal,
  type Pins,
} from '../local-journey/safety.ts'
import { displayBalance, value } from '../local-journey/wallet.ts'
import { launch, origin } from './config.ts'
import { desktop } from './views.ts'

const requested = { text: '1.25', units: 1_250_000n }

// A browser context that only talks to the wallet origin, with a virtual platform passkey.
async function wallet(browser: Browser, journal: Journal, role: 'receiver' | 'payer') {
  const context: BrowserContext = await browser.newContext({
    serviceWorkers: 'block',
    viewport: desktop,
  })
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await page.goto(origin)
  await button(page, 'Create a wallet').click()
  const owner = address(await page.locator('p.address').first().innerText())
  journal.append('wallet', { role, owner })
  return { page, owner }
}

async function deposit(page: Page) {
  await button(page, 'Deposit').click()
  await page.locator('#amount').fill('10.00')
  await page.locator('#target').selectOption('fake:checking')
  await button(page, 'Confirm deposit').click()
  await page
    .locator('.operation .receipt')
    .getByRole('heading', { name: 'Deposit issued', exact: true })
    .waitFor({ timeout: 120_000 })
  await button(page, 'Overview').click()
  await displayBalance(page, 10_000_000n)
}

// Decode the rendered QR from pixels with an independent decoder.
async function decodeQr(page: Page, dir: string) {
  const file = join(dir, 'payment-link-qr.png')
  await page.locator('svg.qr').screenshot({ path: file })
  const zbar = spawnSync('zbarimg', ['-q', '--raw', file], { encoding: 'utf8', timeout: 20_000 })
  check(zbar.status === 0, 'zbarimg could not decode the payment link QR')
  return zbar.stdout.trim()
}

async function createLink(page: Page, dir: string, journal: Journal) {
  await button(page, 'Receive').click()

  // Failure path: more than six decimals is refused before any request.
  await page.locator('#request-amount').fill('1.0000001')
  await button(page, 'Create payment link').click()
  await page.getByRole('alert').filter({ hasText: 'Enter up to six decimal places.' }).waitFor()

  await page.locator('#request-amount').fill(requested.text)
  await page.locator('#request-expiry').selectOption('24h')
  await button(page, 'Create payment link').click()
  const card = page.locator('.details').filter({ has: page.locator('svg.qr') })
  const url = (await card.locator('.payment-link-url').innerText()).trim()
  const match = new RegExp(`^${origin.replaceAll('.', '\\.')}/pay/([A-Za-z0-9_-]{22})$`).exec(url)
  check(match, 'Payment link is not an opaque same-origin URL')
  check((await card.locator('svg.qr').getAttribute('data-value')) === url, 'QR value differs')
  const decoded = await decodeQr(page, dir)
  check(decoded === url, 'Decoded QR differs from the shown link')
  const memo = hex(await value(card, 'Memo'), 32)
  await card.getByText('Open', { exact: true }).waitFor()
  journal.append('link-created', { id: match[1], memo, decoded: true })
  return { id: match[1]!, url, memo }
}

async function payLink(page: Page, url: string, receiver: Address, journal: Journal) {

  // Failure path: an unknown link reveals nothing and cannot be paid.
  await page.goto(`${origin}/pay/AAAAAAAAAAAAAAAAAAAAAA`)
  await page.getByText(/This payment link does not exist/).waitFor()
  check((await button(page, 'Review payment').count()) === 0, 'Unknown link offered payment')

  await page.goto(url)
  const summary = page.getByRole('region', { name: 'Payment request' })
  await summary.locator('.figure').waitFor()
  check(
    (await summary.locator('.figure').innerText()) === `${requested.text} demoUSD` &&
      address(await value(summary, 'To')) === receiver,
    'Link shows different terms',
  )
  await button(page, 'Review payment').click()
  const review = page.getByRole('region', { name: 'Payment review' })
  await review.waitFor({ timeout: 25_000 })
  check(
    (await review.locator('.figure').innerText()) === `${requested.text} demoUSD`,
    'Review shows a different amount',
  )
  await button(page, 'Sign with passkey').click()
  journal.append('link-signed')

  // Recovery: a reload mid-flight resumes the saved request instead of offering a new payment.
  await page.reload()
  const receipt = page.locator('.operation .receipt')
  await receipt
    .getByRole('heading', { name: 'Transfer credited', exact: true })
    .waitFor({ timeout: 120_000 })
  const href = await receipt
    .getByRole('link', { name: 'View on Tempo Explorer' })
    .getAttribute('href')
  check(href && href.startsWith(`${explorer}/tx/`), 'Missing explorer receipt')
  const hash = hex(href.slice(`${explorer}/tx/`.length), 32)

  // Leaving the receipt must not reopen payment for a settled link.
  await page.getByRole('link', { name: 'Return to wallet' }).click()
  await page.waitForURL(`${origin}/`)
  await page.goto(url)
  await page.getByText('Paid', { exact: true }).waitFor({ timeout: 60_000 })
  check((await button(page, 'Review payment').count()) === 0, 'Paid link offered a second payment')
  journal.append('link-paid', { hash })
  return hash
}

async function receiverView(page: Page, id: string, hash: Hex, payer: Address) {
  await page.reload()
  await button(page, 'Receive').click()
  const row = page.locator(`[data-link="${id}"]`)
  await row.getByText('Paid', { exact: true }).waitFor({ timeout: 60_000 })
  const payment = page.locator('[data-received]').filter({ hasText: `Paid payment link ${id}` })
  await payment.waitFor({ timeout: 60_000 })
  check(
    (await payment.innerText()).includes(`Received ${requested.text} demoUSD`),
    'Wrong received amount',
  )
  check(
    (await payment.getByRole('link', { name: 'View transaction' }).getAttribute('href')) ===
      `${explorer}/tx/${hash}`,
    'Wrong received receipt',
  )
  const sender = await payment.locator('a[href*="/address/"]').innerText()
  check(address(sender) === payer, 'Wrong received sender')
}

// Reconcile with the chain: one successful finalized receipt pairing Transfer and memo.
async function reconcile(
  client: Client,
  p: Pins,
  hash: Hex,
  memo: Hex,
  w: Record<string, Address>,
) {
  const r = await client.getTransactionReceipt({ hash })
  await finalized(client, r.blockNumber, r.blockHash)
  check(r.status === 'success', 'Payment receipt did not succeed')
  const events = r.logs
    .filter((l) => isAddressEqual(l.address, p.token))
    .flatMap((l) => {
      try {
        return [{ index: l.logIndex, ...decodeEventLog({ abi: Abis.tip20, ...l }) }]
      } catch {
        return []
      }
    })
  const memoLog = events.find(
    (e) => e.eventName === 'TransferWithMemo' && e.args.memo.toLowerCase() === memo,
  )
  check(memoLog && memoLog.eventName === 'TransferWithMemo', 'No TransferWithMemo for the link')
  const transfer = events.find(
    (e) =>
      e.eventName === 'Transfer' &&
      e.index < memoLog.index &&
      isAddressEqual(e.args.from, w.payer!) &&
      isAddressEqual(e.args.to, w.receiver!) &&
      e.args.amount === requested.units,
  )
  check(transfer && memoLog.args.amount === requested.units, 'Delivered transfer differs')
}

async function run() {
  checkBrowserEnvironment(process.env)
  const dir = process.env.JOURNEY_RUN_DIR
  const manifest = process.env.MANIFEST_PATH
  check(dir && isAbsolute(dir) && manifest && isAbsolute(manifest), 'Absolute paths required')
  const pins = readManifest(manifest)
  const journal = createJournal(dir)
  let browser: Browser | undefined
  const timeout = setTimeout(() => void browser?.close().catch(() => {}), 10 * 60_000)

  try {
    journal.append('start', { origin, token: pins.token, manifest: pins.digest })
    const client = reader()
    browser = await launch()
    const receiver = await wallet(browser, journal, 'receiver')
    const link = await createLink(receiver.page, dir, journal)
    const payer = await wallet(browser, journal, 'payer')
    await deposit(payer.page)
    const hash = await payLink(payer.page, link.url, receiver.owner, journal)
    await receiverView(receiver.page, link.id, hash, payer.owner)
    await reconcile(client, pins, hash, link.memo, { payer: payer.owner, receiver: receiver.owner })
    const shown = await fetch(`${origin}/api/links/${link.id}`, { redirect: 'error' })
    const status = ((await shown.json()) as { status?: unknown }).status
    check(status === 'paid', 'Service ledger does not show the link paid')
    journal.append('reconciled', { hash, amount: formatUnits(requested.units, 6) })
    console.log('Payment link paid, decoded, finalized and reconciled.')
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : 'Required evidence unavailable'
    journal.append('incomplete', { reason })
    process.exitCode = 1
    console.error(`Incomplete (${reason}).`)
  } finally {
    clearTimeout(timeout)

    try {
      await browser?.close()
    } finally {
      journal.close()
    }
  }
}

// Standalone host command, never registered in a suite.
await run().catch(() => {
  process.exitCode = 1
  console.error('Run refused or interrupted; see the journal.')
})
