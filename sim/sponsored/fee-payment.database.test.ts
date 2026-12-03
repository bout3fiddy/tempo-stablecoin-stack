// Sponsor-first payments with the explicit demoUSD fee fallback, through the real HTTP app,
// sessions, sponsoredService, outbox, broadcast worker and scanner (fee-payment.ts) on a
// database migrated like the service: PGlite, or the PostgreSQL of DATABASE_URL. The wallet
// rebuilds every quote with the browser's own review (web/payments/review.ts) and signs it with
// a P-256 passkey assertion. The browser journeys over the same world: fee-payment.chromium.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, type Address } from 'viem'
import {
  outgoingPausedReason,
  refusalKind,
  sponsorRefusal,
  unsafeRoute,
} from '../../shared/protocol/fee-payment.ts'
import {
  ApiWallet,
  cap,
  ceilingOf,
  d,
  feeWorld,
  recipient,
  tip,
  type FeeWorld,
} from './fee-payment.ts'

let world: FeeWorld
let close: () => Promise<void>
let wallet: ApiWallet

const transfer = { kind: 'transfer', amount: '1', recipient: recipient as Address } as const
const redemption = { kind: 'redemption', amount: '1.00', alias: 'fake:checking' } as const
const final = (bytes: string) => TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)

before(async () => {
  ;({ world, close } = await feeWorld('https://example.test'))
  wallet = await ApiWallet.register(world, 0x5eedn)
  await world.scan()
})

after(() => close?.())

test('the sponsor bounds its price at its per-gas cap and co-signs once', async () => {
  world.script.baseFee = cap / 2n + 1_000n // base + tip fits; 2 × base + tip does not.
  const created = await wallet.request('transfer')
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.quote.maxFeePerGas, String(cap))
  assert.equal(created.body.quote.sponsor, d.sponsor.toLowerCase())
  assert.equal(created.body.quote.payer, undefined)
  const reviewed = wallet.review(created.body, transfer)
  assert.equal(reviewed.payment, 'sponsor')
  const signed = wallet.sign(reviewed)
  assert.ok(signed.startsWith('0x78'))
  const bound = await wallet.bind(created.body, signed)
  assert.equal(bound.status, 200, JSON.stringify(bound.body))

  // A replayed handoff answers the original binding; nothing is signed again.
  assert.deepEqual((await wallet.bind(created.body, signed)).body, bound.body)
  await world.broadcast()
  const tx = final(world.sends.at(-1)!)
  assert.ok(tx.feePayerSignature, 'Demo Issuer co-signed')
  assert.equal(tx.maxFeePerGas, cap)
  const reserved = await world.budgets()
  assert.equal(reserved.float, String(ceilingOf(cap)))
  await world.mine(wallet.owner, d.sponsor, 2n)
  const settled = await wallet.get(`/api/operations/${created.body.id}`)
  assert.equal(settled.body.state, 'finalized')
  assert.ok(isAddressEqual(settled.body.receipt.payer, d.sponsor))
  const after = await world.budgets()
  assert.deepEqual([after.float, after.reserved, after.spent], ['0', '0', '2'])
})

test('a sponsor refusal leaves nothing and permits only an explicit wallet-paid fee', async () => {
  world.script.baseFee = cap // base + tip exceeds the cap.
  const before = await world.budgets()
  const refused = await wallet.request('transfer')
  assert.equal(refused.status, 422)
  assert.match(refused.body.error, new RegExp('^' + sponsorRefusal))
  assert.deepEqual(await world.budgets(), before, 'a refusal leaves no operation or reservation')

  const created = await wallet.request('transfer', 'wallet')
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const fee = ceilingOf(cap * 2n + tip)
  assert.equal(created.body.quote.payer, wallet.owner)
  assert.equal(created.body.quote.sponsor, undefined)
  assert.equal(created.body.quote.feeToken, d.token.toLowerCase())
  assert.equal(created.body.quote.feeCeilingUnits, String(fee))

  // The browser refuses a wallet-paid quote for an instruction that did not ask for one.
  assert.throws(() => wallet.review(created.body, transfer), /sponsorship is unavailable|fields/i)
  const reviewed = wallet.review(created.body, { ...transfer, fee: 'wallet' })
  assert.equal(reviewed.payment, 'wallet')
  assert.equal(reviewed.tx.feePayer, undefined)

  // A sponsored handoff of the wallet-paid review is rejected; nothing is bound.
  const handoff = wallet.sign({ ...reviewed, tx: { ...reviewed.tx, feePayer: true } })
  assert.equal((await wallet.bind(created.body, handoff)).status, 409)
  assert.equal((await world.budgets()).attempts, before.attempts)

  const signed = wallet.sign(reviewed)
  assert.ok(signed.startsWith('0x76'))
  const bound = await wallet.bind(created.body, signed)
  assert.equal(bound.status, 200, JSON.stringify(bound.body))
  const [attempt] = await world.query(
    `SELECT payer,fee_token,ceiling::text FROM sponsored_attempts WHERE operation_id=$1`,
    [created.body.id],
  )
  assert.deepEqual(attempt, {
    payer: wallet.owner,
    fee_token: d.token.toLowerCase(),
    ceiling: String(fee),
  })
  const reserved = await world.budgets()
  assert.deepEqual([reserved.float, reserved.reserved], [before.float, before.reserved])

  await world.broadcast()
  const tx = final(world.sends.at(-1)!)
  assert.equal(tx.feePayerSignature, undefined, 'final as the passkey signed it')
  assert.ok(tx.feeToken && isAddressEqual(tx.feeToken, d.token))
  assert.equal(tx.signature?.type, 'webAuthn')
  assert.equal(world.sends.at(-1), signed.toLowerCase())

  await world.mine(wallet.owner, wallet.owner, fee - 1n)
  const settled = await wallet.get(`/api/operations/${created.body.id}`)
  assert.equal(settled.body.state, 'finalized')
  assert.ok(isAddressEqual(settled.body.receipt.payer, wallet.owner), 'the actual payer')
  assert.equal(settled.body.receipt.feeUnits, String(fee - 1n))
  const after = await world.budgets()
  assert.deepEqual([after.float, after.reserved, after.spent], [before.float, '0', before.spent])
})

test('no wallet-paid preparation while the sponsor would pay', async () => {
  world.script.baseFee = cap / 4n
  const before = await world.budgets()
  const refused = await wallet.request('transfer', 'wallet')
  assert.equal(refused.status, 422)
  assert.match(refused.body.error, /^Sponsorship is available again/)
  assert.deepEqual(await world.budgets(), before)
})

test('an unsafe route is its own refusal, whoever would pay', async () => {
  world.script.authorized = false

  try {
    for (const fee of [undefined, 'wallet'] as const) {
      world.script.baseFee = fee ? cap : cap / 4n
      const refused = await wallet.request('transfer', fee)
      assert.equal(refused.status, 422)
      assert.match(refused.body.error, new RegExp('^' + unsafeRoute))
    }
  } finally {
    world.script.authorized = true
  }
})

test('a paused sender is refused at review and at signature, and nothing is reserved', async () => {
  const before = await world.budgets()
  world.script.paused = true

  try {
    for (const fee of [undefined, 'wallet'] as const) {
      world.script.baseFee = fee ? cap : cap / 4n
      const refused = await wallet.request('transfer', fee)
      assert.equal(refused.status, 422)
      assert.equal(refused.body.error, outgoingPausedReason)
      assert.equal(refusalKind(refused.body.error), 'paused')
    }
  } finally {
    world.script.paused = false
  }

  assert.deepEqual(await world.budgets(), before, 'a refusal leaves no operation or reservation')

  // Paused after the passkey reviewed: the handoff is refused before any reservation or signature.
  world.script.baseFee = cap / 4n
  const created = await wallet.request('transfer')
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const signed = wallet.sign(wallet.review(created.body, transfer))
  const reviewed = await world.budgets()
  const sent = world.sends.length
  world.script.paused = true

  try {
    const refused = await wallet.bind(created.body, signed)
    assert.equal(refused.status, 422)
    assert.equal(refused.body.error, outgoingPausedReason)
  } finally {
    world.script.paused = false
  }

  assert.deepEqual(await world.budgets(), reviewed, 'a refused handoff reserves nothing')
  await world.broadcast()
  assert.equal(world.sends.length, sent, 'nothing co-signed reaches the chain')

  // When the recovery request ends, the same review binds and settles.
  const bound = await wallet.bind(created.body, signed)
  assert.equal(bound.status, 200, JSON.stringify(bound.body))
  await world.broadcast()
  await world.mine(wallet.owner, d.sponsor, 2n)
  const settled = await wallet.get(`/api/operations/${created.body.id}`)
  assert.equal(settled.body.state, 'finalized')
})

test('an idempotency key never switches its fee payer', async () => {
  world.script.baseFee = cap
  const key = crypto.randomUUID()
  const body = { amount: '1', recipient, feePayment: 'wallet' }
  const created = await wallet.post('/api/transfers', body, key)
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const replay = await wallet.post('/api/transfers', { amount: '1', recipient }, key)
  assert.equal(replay.status, 409)
  assert.match(replay.body.error, /another fee payer/)

  // The same key and fee payer replays the original operation; then it settles as signed.
  const same = await wallet.post('/api/transfers', body, key)
  assert.equal(same.body.id, created.body.id)
  const reviewed = wallet.review(created.body, { ...transfer, fee: 'wallet' })
  assert.equal((await wallet.bind(created.body, wallet.sign(reviewed))).status, 200)
  await world.broadcast()
  await world.mine(wallet.owner, wallet.owner, 1n)
  const settled = await wallet.get(`/api/operations/${created.body.id}`)
  assert.equal(settled.body.state, 'finalized')
})

test('a refused sponsored redemption binds only as an explicit wallet-paid one', async () => {
  world.script.baseFee = cap
  await world.back('2.00')
  const cash = await world.cash()
  const refused = await wallet.request('redemption')
  assert.equal(refused.status, 422)
  assert.match(refused.body.error, new RegExp('^' + sponsorRefusal))
  const created = await wallet.request('redemption', 'wallet')
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const reviewed = wallet.review(created.body, { ...redemption, fee: 'wallet' })
  assert.equal(reviewed.tx.calls.length, 2)
  const bound = await wallet.bind(created.body, wallet.sign(reviewed))
  assert.equal(bound.status, 200, JSON.stringify(bound.body))
  await world.broadcast()
  const tx = final(world.sends.at(-1)!)
  assert.equal(tx.feePayerSignature, undefined)
  const [attempt] = await world.query(
    `SELECT payer FROM sponsored_attempts WHERE operation_id=$1`,
    [created.body.id],
  )
  assert.equal(attempt!.payer, wallet.owner)

  // The finalized burn opens one payable; replayed settlement and payout passes pay it once.
  const fee = ceilingOf(cap * 2n + tip) - 1n
  await world.mineRedemption(wallet.owner, wallet.owner, fee)
  const burned = await world.redemption(created.body.id)
  assert.deepEqual(
    [burned.state, burned.attempts, burned.burns, burned.fee_payers, burned.payables],
    ['burned', '1', '1', wallet.owner, '1'],
  )
  assert.equal(burned.payouts, null, 'nothing is paid before the payout worker')
  await world.replay()
  await world.payout()
  await world.payout()
  await world.replay()
  const paid = await world.redemption(created.body.id)
  assert.deepEqual(
    [paid.state, paid.attempts, paid.burns, paid.fee_payers, paid.payables],
    ['settled', '1', '1', wallet.owner, '1'],
  )
  assert.match(paid.payouts!, /^[\da-f-]{36}$/, 'exactly one bank payout')
  assert.equal(await world.cash(), cash - Number(paid.cents), 'exactly one cash debit')

  const settled = await wallet.get(`/api/operations/${created.body.id}`)
  assert.equal(settled.body.state, 'finalized')
  const receipt = settled.body.receipt
  assert.ok(isAddressEqual(receipt.payer, wallet.owner), 'the wallet paid its own fee')
  assert.ok(isAddressEqual(receipt.feeToken, d.token), 'in demoUSD')
  assert.equal(receipt.feeUnits, String(fee))
  assert.equal(receipt.reference, paid.reference)
  assert.equal(receipt.bankReceipt, paid.payouts)
})

test('an underfunded issuer refuses no payment, whoever pays the fee', async () => {
  world.script.issuerGas = false

  try {
    // The sponsor co-signs as usual: the issuer's gas only pays for mints.
    world.script.baseFee = cap / 4n
    const sponsored = await wallet.request('transfer')
    assert.equal(sponsored.status, 200, JSON.stringify(sponsored.body))
    const handoff = wallet.sign(wallet.review(sponsored.body, transfer))
    assert.equal((await wallet.bind(sponsored.body, handoff)).status, 200)
    await world.broadcast()
    await world.mine(wallet.owner, d.sponsor, 2n)
    const paid = await wallet.get(`/api/operations/${sponsored.body.id}`)
    assert.equal(paid.body.state, 'finalized')

    // After a sponsor refusal the owner's own fee is prepared, bound and settled.
    world.script.baseFee = cap
    const created = await wallet.request('transfer', 'wallet')
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const reviewed = wallet.review(created.body, { ...transfer, fee: 'wallet' })
    const bound = await wallet.bind(created.body, wallet.sign(reviewed))
    assert.equal(bound.status, 200, JSON.stringify(bound.body))
    await world.broadcast()
    await world.mine(wallet.owner, wallet.owner, 1n)
    const settled = await wallet.get(`/api/operations/${created.body.id}`)
    assert.equal(settled.body.state, 'finalized')
  } finally {
    world.script.issuerGas = true
  }
})
