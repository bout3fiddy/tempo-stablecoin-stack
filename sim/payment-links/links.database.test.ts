// Payment links end to end on a real PostgreSQL ledger and the fixture Tempo chain
// (integration/payment-chain.test-support.ts). The production composition runs unmodified:
// payments() (relay review, sponsored signing, outbox, finalized scanner with the link matcher)
// behind application() (identity, link routes, checkout). Two wallets drive the real wallet code
// (web/) through the in-process browser and its genuine WebAuthn signatures. External senders,
// held, reverted, wrong-memo, wrong-token, late, partial, over, duplicate and concurrent fills are
// mined directly on the fixture chain. The share QR is rendered by the real component and read
// back by an independent decoder (qr-reader.ts). Run: DATABASE_URL=... npm run test:database
// (or PGlite).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getAddress, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { testDatabase } from '../../db/test-database.ts'
import { installBrowser, type Browser } from '../../integration/browser.test-support.ts'
import { paymentChain } from '../../integration/payment-chain.test-support.ts'
import { application } from '../../server/main/app.ts'
import { payments } from '../../server/main/composition.ts'
import { sponsorPolicy } from '../../server/main/config.ts'
import type { Deployment, Hooks } from '../../server/main/ports.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { system } from '../../shared/runtime/index.ts'
import { sponsorRefusal } from '../../shared/protocol/fee-payment.ts'
import { feeUnits } from '../../shared/units.ts'
import { deployment as webDeployment, type Deployment as Manifest } from '../../web/deployment.ts'
import { HttpError, request } from '../../web/http.ts'
import { payments as walletApi } from '../../web/payments/api.ts'
import { checkoutTerms, linkApi, readPublicLink, shareUrl } from '../../web/payments/links.ts'
import { review, signReviewed } from '../../web/payments/review.ts'
import { payingFee } from '../../web/payments/terms.ts'
import { QrCode } from '../../web/ui/QrCode.tsx'
import type { Identity } from '../../web/wallet/passkey.ts'
import { openWallet } from '../../web/wallet/session.ts'
import { flipped, modulesOfSvg, readQr } from './qr-reader.ts'

const origin = 'http://localhost'
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const sha = (label: string) =>
  new Uint8Array(Buffer.from(toHex(label).slice(2).padEnd(64, '7'), 'hex'))

/** `sponsorFloat: false` leaves Demo Issuer's sponsor unfunded, so it refuses every sponsored fee. */
async function world(t: TestContext, { sponsorFloat = true } = {}) {
  const { db, close } = await testDatabase()
  t.after(close)
  await migrateService(db, system.files)
  const issuer = generatePrivateKey(),
    sponsor = generatePrivateKey()
  const p: Deployment = {
    issuer: privateKeyToAccount(issuer).address,
    sponsor: privateKeyToAccount(sponsor).address,
    chainId: 42431,
    controller: addr(10),
    token: addr(11),
    feeToken: addr(12),
    feeSymbol: 'testUSD',
    startBlock: 7n,
    nonceKey: 2n,
    maxFeeUnits: feeUnits(100000n),
  }
  const rpc = paymentChain(p)

  if (sponsorFloat) rpc.fund(p.sponsor, 1_000_000_000n)

  // Crash seam: throw once just before the scanner commits its page (an interrupted worker).
  const crash = { armed: false, fired: 0 }
  const hooks: Hooks = {
    async beforeCursorCommit() {
      if (!crash.armed) return

      crash.armed = false
      crash.fired++
      throw new Error('injected crash before cursor commit')
    },
  }

  // Drop the next broadcast after it leaves the outbox: an uncertain send, retried unchanged.
  const lossy = { drop: 0 }
  const network: typeof rpc.network = {
    ...rpc.network,
    async send(raw, mayFallback) {
      if (lossy.drop > 0) {
        lossy.drop--
        throw new Error('injected send timeout')
      }

      return rpc.network.send(raw, mayFallback)
    },
  }
  const service = payments(
    db,
    p,
    rpc.client,
    { issuer, sponsor },
    sponsorPolicy(p, origin, {
      gasLimit: 3000000n,
      feePerGasLimit: 100000000n,
      priorityLimit: 100n,
      perWalletDay: feeUnits(100000n),
    }),
    rpc.checks,
    { runtime: system, source: rpc.source, network, hooks },
  )
  const app = application(
    db,
    p,
    service.ops,
    async (owner) => rpc.balance(owner),
    { origin, rpId: 'localhost', credential: 'x'.repeat(32), runtime: system },
    service.sponsored,
    undefined,
    undefined,
    new Diagnostics(() => {}, system),
  )
  const fetchApp = async (req: Request) => app.fetch(req)

  // The global fetch is the active wallet's browser; each wallet keeps its own cookie jar.
  let active: Browser | undefined
  t.mock.method(globalThis, 'fetch', (path: string, init?: RequestInit) => {
    assert.ok(active, 'No active browser')
    return active.fetch(path, init)
  })
  t.after(() => active?.uninstall())

  async function wallet(label: string) {
    const browser = installBrowser(fetchApp, sha(label))
    active = browser
    const identity = await openWallet('register')
    return { browser, identity, use: () => void (active = browser) }
  }

  // Finalize everything mined so far: send due attempts, scan, settle. Bounded rounds.
  async function settle(rounds = 6) {
    for (let i = 0; i < rounds; i++) {
      await service.tasks.broadcast()

      while (await service.scanOnce());

      await service.pollStalled()
    }
  }

  const query = async (sql: string, args: unknown[] = []) =>
    (await db.transaction((tx) => tx.query(sql, args))).rows

  return {
    db,
    p,
    rpc,
    service,
    app,
    wallet,
    settle,
    crash,
    lossy,
    query,
    use: (b: Browser) => (active = b),
  }
}

type World = Awaited<ReturnType<typeof world>>

async function manifestOf(): Promise<Manifest> {
  return webDeployment(await request('/api/deployment'))
}

async function pay(w: World, payer: Identity, m: Manifest, id: string, key = crypto.randomUUID()) {
  const link = await readPublicLink(id, m)
  const terms = checkoutTerms(link)
  const api = walletApi({ owner: payer.address, deployment: m })
  const op = await api.create(terms, key)
  assert.equal(op.state, 'prepared')
  const instruction = { id: op.id, owner: payer.address, terms }
  const checked = review(op.quote, instruction, m)

  // The payer signs exactly transferWithMemo(recipient, amount, stored memo) on the token.
  assert.equal(checked.tx.calls.length, 1)
  assert.equal(checked.tx.calls[0]!.to, m.token)
  assert.ok(checked.tx.calls[0]!.data.startsWith('0x95777d59'), 'transferWithMemo selector')
  assert.ok(checked.tx.calls[0]!.data.endsWith(link.memo.slice(2)))
  await signReviewed(
    checked.key,
    async () => (await api.get(op.id, terms)).quote,
    instruction,
    m,
    payer,
    (raw, quoteId) => api.signature(op.id, raw, quoteId),
  )
  return { op, api, terms, link }
}

const statusOf = async (id: string, m: Manifest) => (await readPublicLink(id, m)).status

async function deliveries(w: World, id: string) {
  return (await w.query(
    `SELECT outcome,units::text,sender,credited FROM link_deliveries WHERE link_id=$1
    ORDER BY block_number,log_index`,
    [id],
  )) as { outcome: string; units: string; sender: string; credited: string }[]
}

test('two wallets: request, share URL, passkey checkout, finalized fill, history', async (t) => {
  const w = await world(t)
  const owner = await w.wallet('owner')
  const m = await manifestOf()
  const owned = linkApi(owner.identity.address, m)

  // Terms are stored before sharing; the shared URL is opaque and same-origin.
  const key = crypto.randomUUID()
  const link = await owned.create('2.5', '24h', key)
  assert.equal(link.units, 2_500_000n)
  assert.equal(link.recipient, owner.identity.address)
  assert.equal(link.status, 'open')
  assert.equal(shareUrl(origin, link.id), `${origin}/pay/${link.id}`)
  assert.ok(!shareUrl(origin, link.id).includes('2.5') && !shareUrl(origin, link.id).includes('0x'))

  // Idempotent create: same key and terms return the same link; other terms are refused.
  assert.equal((await owned.create('2.5', '24h', key)).id, link.id)
  await assert.rejects(
    owned.create('3', '24h', key),
    (e) => e instanceof HttpError && e.status === 409,
  )
  await assert.rejects(
    owned.create('0', '24h', crypto.randomUUID()),
    (e) => e instanceof HttpError && e.status === 400,
  )
  await assert.rejects(
    request('/api/links', {
      wallet: owner.identity.address,
      key: crypto.randomUUID(),
      body: { amount: '1.0000001', expiresIn: '24h' },
    }),
    (e) => e instanceof HttpError && e.status === 400,
  )

  // The public view reveals only payable terms and status.
  const anonymous = await w.app.request(`/api/links/${link.id}`)
  const shown = (await anonymous.json()) as Record<string, unknown>
  assert.deepEqual(Object.keys(shown).sort(), [
    'chainId',
    'expiresAt',
    'id',
    'memo',
    'recipient',
    'status',
    'token',
    'units',
  ])
  assert.equal((await w.app.request('/api/links/AAAAAAAAAAAAAAAAAAAAAA')).status, 404)

  // A different wallet pays. Owner-only reads are refused to it.
  const payer = await w.wallet('payer')
  w.rpc.fund(payer.identity.address, 10_000_000n)
  await assert.rejects(
    linkApi(payer.identity.address, m).detail(link.id),
    (e) => e instanceof HttpError && e.status === 404,
  )

  // A crash before the scanner commits its page loses nothing: the retry fills exactly once.
  w.crash.armed = true
  const { op, api, terms } = await pay(w, payer.identity, m, link.id)
  assert.equal(await statusOf(link.id, m), 'pending')

  // Signed and sent is not paid. Neither is a mined receipt before the scanner records it.
  await w.service.tasks.broadcast()
  assert.equal(w.rpc.history.length, 1)
  assert.equal(await statusOf(link.id, m), 'pending')
  await assert.rejects(w.service.scanOnce(), /injected crash/)
  assert.equal(w.crash.fired, 1)
  assert.deepEqual(await deliveries(w, link.id), [])
  await w.settle()
  assert.equal((await api.get(op.id, terms)).state, 'finalized')
  assert.deepEqual(await deliveries(w, link.id), [
    {
      outcome: 'filled',
      units: '2500000',
      sender: payer.identity.address.toLowerCase(),
      credited: owner.identity.address.toLowerCase(),
    },
  ])
  assert.equal(await statusOf(link.id, m), 'paid')
  assert.equal(w.rpc.balance(owner.identity.address), 2_500_000n)

  // A second checkout of a paid link is refused at creation, by any payer.
  await assert.rejects(
    walletApi({ owner: payer.identity.address, deployment: m }).create(terms, crypto.randomUUID()),
    (e) => e instanceof HttpError && e.status === 409,
  )

  // Reload the receiver: filled link, attributed receipt, explorer hash and sender.
  w.use(owner.browser)
  const page = await owned.list(null)
  assert.equal(page.items[0]?.id, link.id)
  assert.equal(page.items[0]?.status, 'filled')
  const received = await owned.received(null)
  assert.equal(received.items.length, 1)
  assert.equal(received.items[0]?.sender, payer.identity.address)
  assert.equal(received.items[0]?.units, 2_500_000n)
  assert.deepEqual(received.items[0]?.link, { id: link.id, outcome: 'filled' })
  assert.equal(received.items[0]?.hash, w.rpc.history[0]!.transactionHash)
  const detail = await owned.detail(link.id)
  assert.deepEqual(
    detail.deliveries.map((d) => [d.outcome, d.units]),
    [['filled', 2_500_000n]],
  )

  // Replaying the same finalized receipt (cursor reset) records nothing new.
  await w.query(`DELETE FROM scan_cursors WHERE stream='activity'`)
  await w.settle(1)
  assert.equal((await deliveries(w, link.id)).length, 1)
})

test('uncertain broadcast is resent unchanged and fills once', async (t) => {
  const w = await world(t)
  const owner = await w.wallet('owner-2')
  const m = await manifestOf()
  const link = await linkApi(owner.identity.address, m).create('1', '1h', crypto.randomUUID())
  const payer = await w.wallet('payer-2')
  w.rpc.fund(payer.identity.address, 5_000_000n)
  w.lossy.drop = 1
  const { op, api, terms } = await pay(w, payer.identity, m, link.id)

  for (let i = 0; i < 40 && (await api.get(op.id, terms)).state !== 'finalized'; i++) {
    await w.settle(1)
    await sleep(150)
  }

  assert.equal((await api.get(op.id, terms)).state, 'finalized')
  assert.equal(w.rpc.history.length, 1, 'one inclusion: the identical signed bytes')
  assert.deepEqual(
    (await deliveries(w, link.id)).map((d) => d.outcome),
    ['filled'],
  )
})

test('a link filled while a checkout awaits signature refuses that signature', async (t) => {
  const w = await world(t)
  const owner = await w.wallet('owner-5')
  const m = await manifestOf()
  const link = await linkApi(owner.identity.address, m).create('1', '24h', crypto.randomUUID())
  const payer = await w.wallet('payer-5')
  w.rpc.fund(payer.identity.address, 5_000_000n)
  const api = walletApi({ owner: payer.identity.address, deployment: m })
  const terms = checkoutTerms(await readPublicLink(link.id, m))
  const op = await api.create(terms, crypto.randomUUID())
  const instruction = { id: op.id, owner: payer.identity.address, terms }
  const checked = review(op.quote, instruction, m)

  // A compatible external wallet pays the same memo first; the scanner records the fill.
  const outsider = addr(0xfeed)
  w.rpc.fund(outsider, 5_000_000n)
  w.rpc.external(outsider, [{ to: owner.identity.address, amount: 1_000_000n, memo: link.memo }])
  await w.settle(1)
  assert.equal(await statusOf(link.id, m), 'paid')

  // The prepared checkout is still reviewable, but the server refuses its signature.
  await assert.rejects(
    signReviewed(
      checked.key,
      async () => (await api.get(op.id, terms)).quote,
      instruction,
      m,
      payer.identity,
      (raw, quoteId) => api.signature(op.id, raw, quoteId),
    ),
    (e) => e instanceof HttpError && e.status === 409,
  )
  await w.settle(1)
  assert.equal(w.rpc.history.length, 1, 'only the outsider payment was mined')
  assert.equal(w.rpc.balance(payer.identity.address), 5_000_000n)
  assert.deepEqual(
    (await deliveries(w, link.id)).map((d) => d.outcome),
    ['filled'],
  )
})

test('external senders: only an exact, paired, finalized, timely delivery fills', async (t) => {
  const w = await world(t)
  const owner = await w.wallet('owner-3')
  const m = await manifestOf()
  const owned = linkApi(owner.identity.address, m)
  const create = (amount: string, expiry: '1h' | '24h' = '24h') =>
    owned.create(amount, expiry, crypto.randomUUID())
  const to = owner.identity.address
  const sender = addr(0xc0ffee),
    rival = addr(0xbeef)
  w.rpc.fund(sender, 1_000_000_000n)
  w.rpc.fund(rival, 10_000_000n)
  const [exact, wrongMemo, wrongToken, held, reverted, partial, twice, bare, late, burst, away] =
    await Promise.all([
      create('1'),
      create('1'),
      create('1'),
      create('1'),
      create('1'),
      create('3'),
      create('1'),
      create('1'),
      create('1', '1h'),
      create('1'),
      create('1'),
    ])
  const memo = (l: { memo: Hex }) => l.memo
  const unknown = toHex(randomBytes(32))

  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(exact!) }])
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: unknown }])
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(wrongToken!), asset: w.p.feeToken }])
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(held!), held: true }])
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(reverted!) }], 'reverted')
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(partial!) }])
  w.rpc.external(sender, [
    { to, amount: 1_000_000n, memo: memo(twice!) },
    { to, amount: 1_000_000n, memo: memo(twice!) },
  ])
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(bare!), bare: true }])

  // The public memo on a transfer credited to someone else is not a delivery to this link.
  w.rpc.external(sender, [{ to: addr(0xd1ce), amount: 1_000_000n, memo: memo(away!) }])
  await w.settle(1)

  // A partial payment, then the rest: the exact second payment fills; over and repeats review.
  w.rpc.external(sender, [{ to, amount: 3_000_000n, memo: memo(partial!) }])
  w.rpc.external(sender, [{ to, amount: 4_000_000n, memo: memo(partial!) }])
  w.rpc.external(sender, [{ to, amount: 3_000_000n, memo: memo(partial!) }])

  // Two transactions in one scan page racing for the same link.
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(burst!) }])
  w.rpc.external(rival, [{ to, amount: 1_000_000n, memo: memo(burst!) }])

  // Ordinary transfers without a memo: plain address receiving, never attributed to a link.
  for (let n = 0; n < 12; n++) w.rpc.external(sender, [{ to, amount: 250_000n }])

  // Included after the link expired (block time two hours later).
  w.rpc.control.skewSeconds = 7200
  w.rpc.external(sender, [{ to, amount: 1_000_000n, memo: memo(late!) }])
  await w.settle(1)

  const outcomes = async (id: string) => (await deliveries(w, id)).map((d) => d.outcome)
  assert.deepEqual(await outcomes(exact!.id), ['filled'])
  assert.deepEqual(await outcomes(wrongMemo!.id), [])
  assert.deepEqual(await outcomes(wrongToken!.id), [])
  assert.deepEqual(await outcomes(held!.id), ['held'])
  assert.deepEqual(await outcomes(reverted!.id), [])
  assert.deepEqual(await outcomes(partial!.id), ['underpaid', 'filled', 'overpaid', 'duplicate'])
  assert.deepEqual(await outcomes(twice!.id), ['filled', 'duplicate'])
  assert.deepEqual(await outcomes(bare!.id), ['unmatched'])
  assert.deepEqual(await outcomes(late!.id), ['late'])
  assert.deepEqual(await outcomes(burst!.id), ['filled', 'duplicate'])
  assert.deepEqual(await outcomes(away!.id), [])

  const status = async (id: string) => (await owned.detail(id)).status
  assert.equal(await status(exact!.id), 'filled')
  assert.equal(await status(wrongMemo!.id), 'open')
  assert.equal(await status(wrongToken!.id), 'open')
  assert.equal(await status(held!.id), 'review')
  assert.equal(await status(reverted!.id), 'open')
  assert.equal(await status(partial!.id), 'filled')
  assert.equal((await owned.detail(partial!.id)).reviewCount, 3)
  assert.equal(await status(bare!.id), 'review')
  assert.equal(await status(late!.id), 'review')
  assert.equal(await status(away!.id), 'open')
  assert.equal(await readPublicLink(held!.id, m).then((l) => l.status), 'review')

  // Received payments: every credited transfer appears once, attributed or ordinary, paged.
  const first = await owned.received(null)
  const second = first.next ? await owned.received(first.next) : { items: [], next: null }
  const all = [...first.items, ...second.items]
  assert.equal(first.items.length, 20)
  assert.equal(new Set(all.map((r) => r.key)).size, all.length)
  const ordinary = all.filter((r) => !r.link)
  assert.equal(all.length, 23)
  assert.equal(ordinary.length, 13, 'twelve plain transfers and the unknown memo')
  assert.ok(
    ordinary.some((r) => r.units === 1_000_000n),
    'wrong memo is an ordinary receipt',
  )
  assert.equal(all.filter((r) => r.link?.outcome === 'filled').length, 4)

  // The database refuses a second fill or an edited outcome even from a writer that skips checks.
  await assert.rejects(
    w.query(`UPDATE link_deliveries SET outcome='filled' WHERE outcome='duplicate'`),
  )
  await assert.rejects(w.query(`DELETE FROM payment_links WHERE id=$1`, [exact!.id]))
})

test('stray deliveries leave a link payable, and no receipt stalls the scan', async (t) => {
  const w = await world(t)
  const owner = await w.wallet('owner-5')
  const m = await manifestOf()
  const owned = linkApi(owner.identity.address, m)
  const to = owner.identity.address
  const [stray, own, flood, next, over] = await Promise.all(
    ['1', '1', '1', '1', '1'].map((amount) => owned.create(amount, '24h', crypto.randomUUID())),
  )
  const stranger = getAddress(addr(0xfeed))
  w.rpc.fund(stranger, 1_000_000_000n)
  w.rpc.fund(to, 10_000_000n)

  // A stranger sends one cent with the public memo: the owner reviews it, payers still pay.
  w.rpc.external(stranger, [{ to, amount: 10_000n, memo: stray!.memo }])

  // The recipient moves its own balance with its own memo: no payment, nothing to review.
  w.rpc.external(to, [{ to, amount: 1_000_000n, memo: own!.memo }])

  // One transaction of 300 memo transfers to one link, then an ordinary fill of another: the
  // large receipt is matched in one pass and settlement carries on past it.
  const legs = Array.from({ length: 300 }, () => ({ to, amount: 1_000_000n, memo: flood!.memo }))
  w.rpc.external(stranger, legs)
  w.rpc.external(stranger, [{ to, amount: 1_000_000n, memo: next!.memo }])

  // More than asked pays the link: no checkout may pay it again.
  w.rpc.external(stranger, [{ to, amount: 2_000_000n, memo: over!.memo }])
  await w.settle()

  const outcomes = async (id: string) => (await deliveries(w, id)).map((d) => d.outcome)
  assert.deepEqual(await outcomes(stray!.id), ['underpaid'])
  assert.deepEqual(await outcomes(own!.id), [])
  const flooded = await outcomes(flood!.id)
  assert.equal(flooded.length, 300)
  assert.deepEqual([...new Set(flooded)], ['filled', 'duplicate'])
  assert.deepEqual(await outcomes(next!.id), ['filled'])
  assert.deepEqual(await outcomes(over!.id), ['overpaid'])

  assert.equal((await owned.detail(stray!.id)).status, 'review')
  assert.equal(await statusOf(stray!.id, m), 'open')
  assert.equal((await owned.detail(own!.id)).status, 'open')
  assert.equal(await statusOf(own!.id, m), 'open')
  assert.equal(await statusOf(over!.id, m), 'review')

  // The real payer still pays the stray-hit link through the app, and it fills once.
  const payer = await w.wallet('payer-5')
  w.rpc.fund(payer.identity.address, 10_000_000n)
  await pay(w, payer.identity, m, stray!.id)
  await w.settle()
  assert.deepEqual(await outcomes(stray!.id), ['underpaid', 'filled'])
  assert.equal(await statusOf(stray!.id, m), 'paid')

  // A paid link refuses checkout, whether filled or overpaid.
  for (const id of [stray!.id, over!.id])
    await assert.rejects(
      w.service.ops.payLink(payer.identity.address, crypto.randomUUID(), id),
      /already received a payment/,
    )
})

test('sponsor refusal, payer-approved fee, QR equals the link, finalized fill', async (t) => {
  const w = await world(t, { sponsorFloat: false })
  const owner = await w.wallet('owner-6')
  const m = await manifestOf()
  const owned = linkApi(owner.identity.address, m)
  const link = await owned.create('1.25', '24h', crypto.randomUUID())

  // The QR the receiver shows, read by an independent decoder, is exactly the share URL.
  const url = shareUrl(origin, link.id)
  const markup = renderToStaticMarkup(createElement(QrCode, { value: url, label: url }))
  const symbol = modulesOfSvg(markup)
  assert.equal(readQr(symbol).text, url)
  assert.notEqual(readQr(symbol).text, shareUrl(origin, 'A'.repeat(22)))

  // The reader refuses a damaged symbol instead of guessing: one flipped data module.
  assert.throws(() => readQr(flipped(symbol, symbol.size - 1, symbol.size - 1)), /Reed-Solomon/)

  const payer = await w.wallet('payer-6')
  const start = 10_000_000n
  w.rpc.fund(payer.identity.address, start)
  const api = walletApi({ owner: payer.identity.address, deployment: m })
  const terms = checkoutTerms(await readPublicLink(link.id, m))

  // A request body never overrides the stored row: only the payer's fee choice is accepted.
  for (const body of [
    { amount: '0.01' },
    { recipient: payer.identity.address },
    { memo: link.memo },
    { feePayment: 'issuer' },
  ])
    await assert.rejects(
      request(`/api/links/${link.id}/payments`, {
        wallet: payer.identity.address,
        key: crypto.randomUUID(),
        body,
      }),
      (e) => e instanceof HttpError && e.status === 400,
    )

  // The service's own refusal sentence for a checkout request body.
  const checkout = async (id: string, body: Record<string, unknown>) => {
    const response = await fetch(`/api/links/${id}/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Expected-Wallet': payer.identity.address,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    })
    const { error } = (await response.json()) as { error?: unknown }
    return { status: response.status, error: String(error) }
  }

  // Sponsor first: with no float the sponsored checkout is refused and leaves nothing behind.
  await assert.rejects(
    api.create(terms, crypto.randomUUID()),
    (e) => e instanceof HttpError && e.status === 422,
  )
  const refused = await checkout(link.id, {})
  assert.equal(refused.status, 422)
  assert.ok(refused.error.startsWith(sponsorRefusal), refused.error)
  assert.deepEqual(await w.query(`SELECT operation_id FROM operation_links`), [])
  assert.equal(await statusOf(link.id, m), 'open')

  // The payer's explicit approval: the same stored terms and memo, its own demoUSD fee.
  const paying = payingFee(terms)
  const op = await api.create(paying, crypto.randomUUID())
  const instruction = { id: op.id, owner: payer.identity.address, terms: paying }
  const checked = review(op.quote, instruction, m)
  assert.equal(checked.payment, 'wallet')
  assert.equal(checked.payer, payer.identity.address)
  assert.equal(checked.tx.feePayer, undefined)
  assert.equal(checked.tx.calls.length, 1)
  assert.ok(checked.tx.calls[0]!.data.endsWith(link.memo.slice(2)))

  // The wallet never treats this quote as sponsored: the fee payer is exactly the approved one.
  assert.throws(() => review(op.quote, { ...instruction, terms }, m))
  await signReviewed(
    checked.key,
    async () => (await api.get(op.id, paying)).quote,
    instruction,
    m,
    payer.identity,
    (raw, quoteId) => api.signature(op.id, raw, quoteId),
  )
  assert.equal(await statusOf(link.id, m), 'pending')

  // Mined is not paid: only the scanner's finalized delivery fills the link.
  await w.service.tasks.broadcast()
  assert.equal(w.rpc.history.length, 1)
  assert.equal(
    String(w.rpc.history[0]!.feePayer).toLowerCase(),
    payer.identity.address.toLowerCase(),
    'the payer paid its own fee',
  )
  assert.deepEqual(await deliveries(w, link.id), [])
  assert.equal(await statusOf(link.id, m), 'pending')
  await w.settle()
  const settled = await api.get(op.id, paying)
  assert.equal(settled.state, 'finalized')
  assert.equal(settled.receipt?.payer, payer.identity.address)
  assert.deepEqual(
    (await deliveries(w, link.id)).map((d) => d.outcome),
    ['filled'],
  )
  assert.equal(await statusOf(link.id, m), 'paid')
  assert.equal(w.rpc.balance(owner.identity.address), 1_250_000n)
  assert.equal(w.rpc.balance(payer.identity.address), start - 1_250_000n - 1n)

  // Once Demo Issuer can sponsor again, a wallet-paid checkout of another link is refused.
  w.rpc.fund(w.p.sponsor, 1_000_000_000n)
  w.use(owner.browser)
  const next = await owned.create('1', '24h', crypto.randomUUID())
  w.use(payer.browser)
  const again = await checkout(next.id, { feePayment: 'wallet' })
  assert.equal(again.status, 422)
  assert.match(again.error, /^Sponsorship is available again/)
  assert.equal(await statusOf(next.id, m), 'open')
})

test('checkout revalidates stored terms: own, expired, other chain, racing payers', async (t) => {
  const w = await world(t)
  const owner = await w.wallet('owner-4')
  const m = await manifestOf()
  const owned = linkApi(owner.identity.address, m)
  const link = await owned.create('1', '24h', crypto.randomUUID())

  // The owner cannot pay their own link.
  await assert.rejects(
    w.service.ops.payLink(owner.identity.address, crypto.randomUUID(), link.id),
    /own payment link/,
  )

  // Two payers race: one checkout opens, the other is refused while it is in progress.
  const b = await w.wallet('payer-4b')
  const c = await w.wallet('payer-4c')
  const results = await Promise.allSettled([
    w.service.ops.payLink(b.identity.address, crypto.randomUUID(), link.id),
    w.service.ops.payLink(c.identity.address, crypto.randomUUID(), link.id),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(
    String((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason),
    /in progress/,
  )

  // Replaying the winner's key returns the same operation; terms come only from the row.
  const won = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{
    id: string
    owner: Address
  }>
  const rows = await w.query(
    `SELECT o.recipient,o.units::text,ol.memo FROM operations o
    JOIN operation_links ol ON ol.operation_id=o.id WHERE o.id=$1`,
    [won.value.id],
  )
  assert.deepEqual(rows, [
    { recipient: owner.identity.address.toLowerCase(), units: '1000000', memo: link.memo },
  ])

  // An expired link, and a link stored for another chain, cannot be paid.
  await w.query(
    `INSERT INTO payment_links SELECT 'expiredexpiredexpired0',owner,'old',chain_id,token,
    recipient,units,$2,now()-interval '2 hours',now()-interval '1 hour' FROM payment_links
    WHERE id=$1`,
    [link.id, toHex(randomBytes(32))],
  )
  const otherMemo = toHex(randomBytes(32))
  await w.query(
    `INSERT INTO payment_links SELECT 'otherchainotherchain00',owner,'other',1,token,
    recipient,units,$2,now(),now()+interval '1 hour' FROM payment_links WHERE id=$1`,
    [link.id, otherMemo],
  )
  await assert.rejects(
    w.service.ops.payLink(b.identity.address, crypto.randomUUID(), 'expiredexpiredexpired0'),
    /expired/,
  )
  await assert.rejects(
    w.service.ops.payLink(b.identity.address, crypto.randomUUID(), 'otherchainotherchain00'),
    /different network/,
  )
  await assert.rejects(readPublicLink('otherchainotherchain00', m), /different network/)

  // That memo paid on this chain is an ordinary receipt: never a delivery, never a stalled scan.
  const stranger = getAddress(addr(0xabc))
  w.rpc.fund(stranger, 5_000_000n)
  w.rpc.external(stranger, [{ to: owner.identity.address, amount: 1_000_000n, memo: otherMemo }])
  await w.settle(1)
  assert.deepEqual(await deliveries(w, 'otherchainotherchain00'), [])

  // Bounded storage: at most 50 open links per owner (two are open already, one expired).
  w.use(owner.browser)

  const receipts = (await owned.received(null)).items
  assert.deepEqual(
    receipts.map((r) => [r.sender, r.units, r.link]),
    [[stranger, 1_000_000n, null]],
  )

  for (let n = 0; n < 48; n++) await owned.create('1', '1h', crypto.randomUUID())

  await assert.rejects(
    owned.create('1', '1h', crypto.randomUUID()),
    (e) => e instanceof HttpError && e.status === 429,
  )
  const firstPage = await owned.list(null)
  assert.equal(firstPage.items.length, 20)
  const pages = [firstPage]

  for (let next = firstPage.next; next; next = pages.at(-1)!.next)
    pages.push(await owned.list(next))

  const ids = pages.flatMap((page) => page.items.map((l) => l.id))

  // Fifty for this deployment; the row stored for another chain never reaches the owner's list.
  assert.equal(ids.length, 50)
  assert.equal(new Set(ids).size, 50)
  assert.ok(!ids.includes('otherchainotherchain00'))
  assert.ok(ids.includes('expiredexpiredexpired0'))
})
