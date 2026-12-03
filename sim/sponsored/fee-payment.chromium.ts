// Run: PLAYWRIGHT_BROWSERS_PATH=0 node --import tsx sim/sponsored/fee-payment.chromium.ts
// (requires Playwright Chromium; DATABASE_URL selects PostgreSQL instead of PGlite).
//
// The fee-payment journeys of fee-payment.ts in real Chromium: the built wallet and the real app
// on one local origin (every request reaches the app in process through Playwright routing, so
// no listening socket is needed), a CTAP2 virtual authenticator for passkey registration and
// signing, and the real outbox, broadcast worker and scanner.
//   1. sponsored: base fee + tip fits under the sponsor's per-gas cap but 2 × base fee + tip does
//      not; the sponsor quotes its cap, co-signs, and the receipt names Demo Issuer as fee payer;
//   2. refusal: base fee + tip exceeds the cap; the create is refused as a sponsor refusal and
//      leaves no operation; only then the wallet offers "Pay fee in demoUSD"; the review shows
//      payer, maximum network fee, amount and balance; a fresh passkey approval signs a final
//      0x76 transaction without any fee payer signature, paying in the deployed demoUSD; the
//      receipt names the owner as payer, and no sponsor or sponsored day budget moves;
//   3. unsafe route: refused as such, and never offered a wallet-paid fee;
//   4. ambiguous handoff: the signature answer is lost after the service committed, and status
//      reads wait until the wallet shows the uncertain handoff; it neither signs again nor
//      offers another fee payer, and Check status reconciles the original operation through
//      one attempt, one sponsored transaction and its finalized receipt;
//   5. redemption: the same refusal and explicit demoUSD fee bind a wallet-paid redemption;
//      the real scanner and payout worker settle its finalized burn into exactly one payout,
//      and the receipt names the wallet as payer of the demoUSD fee.
import assert from 'node:assert/strict'
import type { Page, Request as PlaywrightRequest } from '@playwright/test'
import { Hono } from 'hono'
import { TxEnvelopeTempo } from 'ox/tempo'
import { formatUnits, isAddressEqual, keccak256, type Address } from 'viem'
import { publicPin } from '../../server/main/pin.ts'
import { launch } from '../../tools/local-journey/browser.ts'
import { walletFiles } from '../../web/tests/bundle.ts'
import { value } from '../../tools/local-journey/wallet.ts'
import { cap, ceilingOf, d, feeWorld, recipient, tip, type FeeWorld } from './fee-payment.ts'

const origin = 'http://localhost:4173'

// The production wallet with this world's public pin, built once per content and shared
// (web/tests/bundle.ts).
const assets = () => walletFiles({ pin: publicPin(d) })

const types: Record<string, string> = {
  js: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
}

/**
 * The real app for /api and the built wallet for every other path, on one local origin. Every
 * write the app answers is appended to `writes` as "METHOD /path status", whichever route
 * dispatched it, so a journey can prove which creates and signatures reached the service.
 */
async function site(world: FeeWorld, writes: string[]) {
  const files = await assets()
  const outer = new Hono()
  outer.all('/api/*', (c) => world.app.fetch(c.req.raw))
  outer.get('*', (c) => {
    const path = files.has(c.req.path) ? c.req.path : '/index.html'
    const type = types[path.split('.').pop()!] ?? 'application/octet-stream'
    return c.body(Uint8Array.from(files.get(path)!), 200, { 'Content-Type': type })
  })

  // One browser request through the app, exactly as the HTTP listener would hand it over.
  return async function dispatch(request: PlaywrightRequest) {
    const body = request.postDataBuffer()
    const response = await outer.fetch(
      new Request(request.url(), {
        method: request.method(),
        headers: await request.allHeaders(),
        ...(body && { body: new Uint8Array(body) }),
      }),
    )
    const headers: Record<string, string> = Object.fromEntries(response.headers)
    const cookies = response.headers.getSetCookie()

    if (request.method() !== 'GET')
      writes.push(`${request.method()} ${new URL(request.url()).pathname} ${response.status}`)

    if (cookies.length) headers['set-cookie'] = cookies.join('\n')

    return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) }
  }
}

type Dispatch = Awaited<ReturnType<typeof site>>

// The wallet's destinations are links (each view has its own URL); everything else a button.
const destinations = new Set(['Overview', 'Activity', 'Deposit', 'Send', 'Receive', 'Redeem'])
const button = (page: Page, name: string) =>
  page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
const review = (page: Page) => page.getByRole('region', { name: 'Payment review' })
const lastSend = (world: FeeWorld) =>
  TxEnvelopeTempo.deserialize(world.sends.at(-1)! as `0x76${string}`)

/**
 * Opens `kind` on an empty form, fills it and asks for review.
 *
 * Closing a finished receipt hands focus to the empty form's amount field one frame after the
 * close lands (the `dismiss` of web/ui/Wallet.tsx). Playwright's fill focuses a field and then
 * types, in a second step, into whatever holds focus: a field filled before that handoff can
 * have its text typed into #amount instead ("10x…" and the default recipient), so the form
 * refuses the amount and nothing is sent. Wait for the handoff; then submit only what was typed.
 */
async function open(page: Page, kind: 'Send' | 'Redeem') {
  await button(page, kind).first().click()

  // A finished payment stays on its view until its × closes it (web/tests/ui/frontend.spec.ts).
  const dismiss = button(page, 'Dismiss receipt')

  if (await dismiss.isVisible()) {
    await dismiss.click()
    await page.locator('#amount:focus').waitFor()
  }

  const amount = kind === 'Send' ? '1' : '1.00'
  await page.locator('#amount').fill(amount)

  if (kind === 'Send') await page.locator('#target').fill(recipient)

  assert.equal(await page.locator('#amount').inputValue(), amount, 'the amount as typed')

  if (kind === 'Send')
    assert.equal(await page.locator('#target').inputValue(), recipient, 'the recipient as typed')

  await button(page, 'Prepare for review').click()
}

/** Waits for the wallet to show `text`; a timeout names the payment writes and status lines. */
async function shows(page: Page, text: RegExp, writes: string[], first: number) {
  try {
    await page.getByText(text).first().waitFor()
  } catch (error) {
    const sent = JSON.stringify(payments(writes, first))
    const seen = `writes ${sent}; notices: ${await notices(page)}`
    throw new Error(`Never showed ${String(text)} (${seen})`, { cause: error })
  }
}

async function refreshUntil(page: Page, text: string | RegExp) {
  for (let i = 0; i < 30; i++) {
    if (await page.getByText(text).first().isVisible()) return

    await button(page, 'Check status').click()
    await page.waitForTimeout(500)
  }

  throw new Error(`Never showed ${String(text)}`)
}

const signedNote = 'Signed. Your balance updates after finality.'

/** Journey 1: the sponsor bounds its price at the cap and pays the fee. */
async function sponsored(page: Page, world: FeeWorld, owner: Address) {
  world.script.baseFee = cap / 2n + 1_000n
  await open(page, 'Send')
  await review(page).waitFor()
  assert.match(await review(page).innerText(), /Demo Issuer pays the network fee \(up to /)
  await button(page, 'Sign with passkey').click()
  await refreshUntil(page, signedNote)
  await world.broadcast()
  assert.ok(lastSend(world).feePayerSignature, 'Demo Issuer co-signed')
  assert.equal(lastSend(world).maxFeePerGas, cap, 'the sponsor quoted its per-gas cap')
  await world.mine(owner, d.sponsor, 2n)
  await refreshUntil(page, 'Fee payer')
  assert.match(await value(page.locator('.receipt'), 'Fee payer'), /^Demo Issuer 0x/)
  assert.equal(await button(page, 'Done').count(), 0)
}

/** Journey 2: a confirmed sponsor refusal, then an explicitly approved demoUSD fee. */
async function walletPaid(page: Page, world: FeeWorld, owner: Address, writes: string[]) {
  const first = writes.length
  world.script.baseFee = cap
  const before = await world.budgets()
  await open(page, 'Send')
  await shows(page, /^Sponsorship declined: the network fee per gas/, writes, first)
  assert.deepEqual(await world.budgets(), before, 'a refusal leaves nothing')
  await button(page, 'Redeem').click()
  await page.getByLabel('Bank account').waitFor()
  assert.equal(await button(page, 'Pay fee in demoUSD').count(), 0)
  await button(page, 'Send').click()
  await button(page, 'Pay fee in demoUSD').waitFor()
  assert.deepEqual(
    payments(writes, first),
    ['POST /api/transfers 422'],
    'navigation is not consent',
  )
  await button(page, 'Pay fee in demoUSD').click()
  const r = review(page)
  await r.getByRole('heading', { name: 'Pay fee in demoUSD: review transfer' }).waitFor()
  const fee = ceilingOf(cap * 2n + tip)
  assert.match(await value(r, 'Fee payer'), new RegExp(`^You ${owner}$`, 'i'))
  assert.equal(await value(r, 'Maximum network fee'), `0.00000${fee} demoUSD`)
  assert.equal(await value(r, 'Payment amount'), '1 demoUSD')
  assert.equal(await value(r, 'Maximum total debit'), `1.00000${fee} demoUSD`)
  assert.match(await value(r, 'Balance'), /^10 demoUSD; at least 8\.99999\d demoUSD after/)
  assert.equal(await button(page, 'Sign with passkey').count(), 0, 'needs the fee approval')
  await button(page, 'Approve fee and sign with passkey').click()
  await refreshUntil(page, signedNote)
  const reserved = await world.budgets()
  assert.deepEqual([reserved.float, reserved.reserved], [before.float, before.reserved])
  await world.broadcast()
  const tx = lastSend(world)
  assert.equal(tx.feePayerSignature, undefined, 'final as the passkey signed it')
  assert.ok(tx.feeToken && isAddressEqual(tx.feeToken, d.token))
  assert.ok(tx.from && isAddressEqual(tx.from, owner))
  await world.mine(owner, owner, fee - 1n)
  await refreshUntil(page, 'Fee payer')
  assert.match(await value(page.locator('.receipt'), 'Fee payer'), /^You 0x/)
  assert.equal(await button(page, 'Done').count(), 0)
}

/**
 * Journey 3: an unsafe route is its own refusal, never a fee choice. The one create is refused:
 * no operation, reservation, review, signature or transaction, and no other fee payer offered.
 */
async function unsafeRoute(page: Page, world: FeeWorld, writes: string[]) {
  world.script.baseFee = cap
  world.script.authorized = false
  const before = await world.budgets()
  const first = writes.length
  const sent = world.sends.length
  await open(page, 'Send')
  await shows(page, /^Unsafe delivery route: delivery would be held/, writes, first)
  assert.deepEqual(payments(writes, first), ['POST /api/transfers 422'], 'one refused create')
  assert.equal(await button(page, 'Pay fee in demoUSD').count(), 0)
  assert.equal(await review(page).count(), 0, 'nothing to review or sign')
  assert.deepEqual(await world.budgets(), before)
  await world.broadcast()
  assert.equal(world.sends.length, sent, 'nothing sent')
  world.script.authorized = true
}

const uncertain = 'Signature delivery is uncertain. Do not sign again.'
const signaturePath = /^POST \/api\/operations\/([\da-f-]{36})\/signature 200$/

/** The payment writes (creates and signatures) logged since index `from`. A wallet failure
 * report (/api/diagnostics) is not a payment write. */
const payments = (writes: string[], from: number) =>
  writes.slice(from).filter((w) => /^POST \/api\/(transfers |redemptions |operations\/)/.test(w))

/** The operation IDs of the committed signatures among `writes`. */
const signed = (writes: string[]) =>
  writes.flatMap((w) => {
    const id = signaturePath.exec(w)?.[1]
    return id ? [id] : []
  })

/** The page's own status lines, for a failure message. */
const notices = async (page: Page) =>
  (await page.locator('[role=status], [role=alert]').allInnerTexts()).filter(Boolean).join(' | ')

/**
 * Journey 4: a lost signature answer is reconciled, never signed again or re-routed.
 *
 * A fixed fault schedule, independent of the wallet's poll timing: the service commits the
 * signature and only then is its answer lost; from that confirmed commit, every status read of
 * the operation waits until the wallet has shown the uncertain handoff and offered neither a
 * second signature nor another fee payer. Only then may the original operation's status reach
 * the app. Both routes and the write log stay in place through reconciliation and finality.
 */
async function ambiguous(
  page: Page,
  world: FeeWorld,
  owner: Address,
  dispatch: Dispatch,
  writes: string[],
) {
  world.script.baseFee = cap / 4n
  const first = writes.length
  const sent = world.sends.length
  await open(page, 'Send')
  await review(page).waitFor()
  const before = await world.budgets()
  assert.deepEqual(payments(writes, first), ['POST /api/transfers 200'])

  const answers: number[] = []
  const held: string[] = []
  let committed = false
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))

  await page.route('**/api/operations/*', async (route) => {
    if (committed && route.request().method() === 'GET') {
      held.push(new URL(route.request().url()).pathname)
      await released
    }

    await route.fulfill(await dispatch(route.request()))
  })

  // The service commits the signature; only its answer is lost on the way back.
  await page.route('**/api/operations/*/signature', async (route) => {
    const answer = await dispatch(route.request())
    answers.push(answer.status)
    committed = answer.status === 200
    await route.abort('connectionreset')
  })

  const offers = ['Sign with passkey', 'Approve fee and sign with passkey', 'Pay fee in demoUSD']
  let id: string | undefined

  try {
    try {
      const lost = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/signature'))
      await review(page).getByRole('button', { name: 'Sign with passkey', exact: true }).click()
      await lost
      assert.deepEqual(answers, [200], 'the service committed exactly one signature')
      await page.getByText(uncertain).waitFor()
    } catch (error) {
      const seen = `writes ${JSON.stringify(writes.slice(first))}; notices: ${await notices(page)}`
      throw new Error(`No uncertain handoff after a committed signature (${seen})`, {
        cause: error,
      })
    }

    // While the outcome is uncertain: no second signature and no other fee payer is offered.
    for (const name of offers)
      assert.equal(await button(page, name).count(), 0, `${name} offered after a possible commit`)

    id = signed(payments(writes, first))[0]
    assert.ok(id && payments(writes, first).length === 2, 'one create and one signature')
  } finally {
    release()
  }

  await refreshUntil(page, signedNote)
  assert.ok(
    held.every((path) => path === `/api/operations/${id}`),
    'only the original operation is read',
  )

  // Reconciled: still one signature, one durable attempt and one transaction, sponsored by Demo Issuer.
  assert.deepEqual(answers, [200], 'reconciling sent no second signature')
  assert.equal(Number((await world.budgets()).attempts), Number(before.attempts) + 1)
  const attempts = await world.query<{ hash: string; payer: string }>(
    `SELECT a.network_hash AS hash,s.payer FROM signed_attempts a
    JOIN sponsored_attempts s ON s.attempt_id=a.id WHERE a.operation_id=$1`,
    [id],
  )
  assert.equal(attempts.length, 1, 'one durable attempt')
  assert.ok(isAddressEqual(attempts[0]!.payer as Address, d.sponsor), 'Demo Issuer stays the payer')
  await world.broadcast()
  assert.equal(world.sends.length, sent + 1, 'one transaction sent')
  assert.equal(keccak256(world.sends.at(-1)!), attempts[0]!.hash, 'the signed hash is sent')
  assert.ok(lastSend(world).feePayerSignature, 'Demo Issuer co-signed; no payer switch')
  await world.mine(owner, d.sponsor, 1n)
  await refreshUntil(page, 'Fee payer')
  const receipt = page.locator('.receipt')
  assert.match(await value(receipt, 'Fee payer'), /^Demo Issuer 0x/)
  assert.equal(await value(receipt, 'Actual fee'), `${formatUnits(1n, 6)} demoUSD`)
  const explorer = receipt.getByRole('link', { name: 'View on Tempo Explorer' })
  assert.match((await explorer.getAttribute('href'))!, new RegExp(`/tx/${attempts[0]!.hash}$`, 'i'))
  assert.deepEqual(signed(payments(writes, first)), [id], 'no second signature through finality')
  assert.equal(payments(writes, first).length, 2, 'no other payment write through finality')
  await page.unroute('**/api/operations/*/signature')
  await page.unroute('**/api/operations/*')
  assert.equal(await button(page, 'Done').count(), 0)
}

/**
 * Journey 5: a refused sponsored redemption binds only after the explicit fee approval, then
 * settles through the real scanner and payout worker: one finalized burn, one payable and one
 * bank payout, however often settlement and payout run again, and a receipt that names the
 * wallet as payer of its demoUSD fee.
 */
async function redemption(page: Page, world: FeeWorld, owner: Address, writes: string[]) {
  world.script.baseFee = cap
  await world.back('2.00')
  const cash = await world.cash()
  const first = writes.length
  await open(page, 'Redeem')
  await shows(page, /^Sponsorship declined:/, writes, first)
  await button(page, 'Pay fee in demoUSD').click()
  const r = review(page)
  await r.getByRole('heading', { name: 'Pay fee in demoUSD: review redemption' }).waitFor()
  assert.match(await value(r, 'Fee payer'), new RegExp(`^You ${owner}$`, 'i'))
  assert.equal(await value(r, 'Payment amount'), '1 demoUSD')
  await button(page, 'Approve fee and sign with passkey').click()
  await refreshUntil(page, signedNote)
  const [id] = signed(payments(writes, first))
  assert.ok(id, 'the wallet-paid redemption was signed')
  assert.deepEqual(payments(writes, first), [
    'POST /api/redemptions 422',
    'POST /api/redemptions 200',
    `POST /api/operations/${id}/signature 200`,
  ])

  await world.broadcast()
  const tx = lastSend(world)
  assert.equal(tx.feePayerSignature, undefined, 'final as the passkey signed it')
  assert.ok(tx.feeToken && isAddressEqual(tx.feeToken, d.token), 'the fee is in demoUSD')
  assert.equal(tx.calls.length, 2, 'approve and redeem, atomically')
  const [attempt] = await world.query(
    `SELECT payer FROM sponsored_attempts WHERE operation_id=$1`,
    [id],
  )
  assert.equal(attempt!.payer, owner.toLowerCase())

  // The finalized burn, under the original reference, opens the payable; nothing is paid yet.
  const fee = ceilingOf(cap * 2n + tip) - 1n
  await world.mineRedemption(owner, owner, fee)
  await refreshUntil(page, 'Burned. The bank payout is pending; do not redeem again.')
  const burned = await world.redemption(id)
  assert.deepEqual(
    [burned.state, burned.attempts, burned.burns, burned.fee_payers, burned.payables],
    ['burned', '1', '1', owner.toLowerCase(), '1'],
  )
  assert.equal(burned.payouts, null)

  // Settlement and payout run again: exactly one payout and one cash debit remain.
  await world.replay()
  await world.payout()
  await world.payout()
  await world.replay()
  const paid = await world.redemption(id)
  assert.deepEqual(
    [paid.state, paid.attempts, paid.burns, paid.fee_payers, paid.payables],
    ['settled', '1', '1', owner.toLowerCase(), '1'],
  )
  assert.match(paid.payouts!, /^[\da-f-]{36}$/, 'exactly one bank payout')
  assert.equal(await world.cash(), cash - Number(paid.cents), 'exactly one cash debit')

  // The browser receipt: the wallet paid the actual fee, in demoUSD, for the original burn.
  await refreshUntil(page, 'Fee payer')
  const receipt = page.locator('.receipt')
  assert.match(await value(receipt, 'Fee payer'), new RegExp(`^You ${owner}$`, 'i'))
  assert.equal(await value(receipt, 'Actual fee'), `${formatUnits(fee, 6)} demoUSD`)
  assert.ok(isAddressEqual((await value(receipt, 'Fee token')) as Address, d.token))
  assert.equal((await value(receipt, 'Reference')).toLowerCase(), paid.reference)
  assert.equal(await value(receipt, 'Bank receipt'), paid.payouts)
  assert.equal(payments(writes, first).length, 3, 'no other payment write through payout')
  assert.equal(await button(page, 'Done').count(), 0)
}

async function main() {
  const { world, close } = await feeWorld(origin)
  const writes: string[] = []
  const dispatch = await site(world, writes)
  const browser = await launch(origin)

  try {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', async (route) => route.fulfill(await dispatch(route.request())))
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
    const owner = (await page.locator('p.address').first().innerText()).trim() as Address
    world.owner = owner
    await world.scan()
    await refreshUntil(page, /^10 demoUSD$/)
    const journeys = [
      ['sponsored at the cap', () => sponsored(page, world, owner)],
      ['refused, then wallet-paid', () => walletPaid(page, world, owner, writes)],
      ['unsafe route', () => unsafeRoute(page, world, writes)],
      ['ambiguous handoff', () => ambiguous(page, world, owner, dispatch, writes)],
      ['wallet-paid redemption', () => redemption(page, world, owner, writes)],
    ] as const

    for (const [name, run] of journeys) {
      await run()
      console.log(`ok - ${name}`)
    }
  } finally {
    await browser.close()
    await close()
  }
}

await main()
