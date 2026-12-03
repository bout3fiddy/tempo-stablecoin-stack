import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { decodeFunctionData, encodeFunctionData, type Hex } from 'viem'
import { operation, walletSnapshot } from './api'
import { paymentAbi, reference, review, signReviewed, type Instruction } from './review'
import { displayUnits, units } from './terms'
import { id, m, owner, recipient, transfer } from './samples.test-support'
import { tokenUnits } from '../../shared/units'

const wallet = { id: 'AA', publicKey: '0x00' as Hex, rpId: 'localhost', address: owner } as const
const ctx = { owner, deployment: m } as const

test('tampered quote or calldata never reaches the signer', async () => {
  const { call, quote, instruction } = transfer()
  const encode = (to: typeof owner | typeof recipient, n: bigint) =>
    encodeFunctionData({
      abi: paymentAbi,
      functionName: 'transfer',
      args: [to, n],
    })
  const mutations = [
    { calls: [{ ...call, data: encode(owner, 1000001n) }] },
    { calls: [{ ...call, data: encode(recipient, 1000002n) }] },
    { calls: [{ ...call, data: call.data + '00' }] },
    { calls: [{ ...call, value: '1' }] },
    { calls: [call, call] },
    { calls: [{ ...call, to: m.controller }] },
    { calls: [] },
    { formatVersion: undefined },
    { formatVersion: 2 },
    { formatVersion: '1' },
    { chainId: 1 },
    { from: recipient },
    { operationId: crypto.randomUUID() },
    { feeToken: recipient },
    { sponsor: recipient },
    { feeCeilingUnits: '99' },
    { gas: '100001' },
    { feeCeilingUnits: '100001' },
    { nonce: '-1' },
    { nonceKey: '0' },
    { nonceKey: String((1n << 192n) - 1n) },
    { validAfter: undefined },
    { validAfter: quote.validBefore },
    { maxPriorityFeePerGas: '1000000001' },
    { validBefore: '1' },
    { keyAuthorization: {} },
  ]
  let signs = 0,
    posts = 0

  for (const mutation of mutations) {
    assert.throws(() => review({ ...quote, ...mutation }, instruction, m))
    await assert.rejects(
      signReviewed(
        review(quote, instruction, m).key,
        async () => ({ ...quote, ...mutation }),
        instruction,
        m,
        wallet,
        async () => {
          posts++
        },
        async () => {
          signs++
          return '0x78'
        },
      ),
    )
  }

  assert.equal(signs, 0)
  assert.equal(posts, 0)
})

test('quote expiry is strictly future and at most 300 seconds from client time', () => {
  const { instruction, quote } = transfer()
  const check = (delta: number) =>
    review(
      { ...quote, validAfter: '1000', validBefore: String(1000 + delta) },
      instruction,
      m,
      1_000_999,
    )

  for (const delta of [1, 240, 300]) assert.equal(check(delta).tx.validBefore, 1000 + delta)

  for (const delta of [-1, 0, 301]) assert.throws(() => check(delta), /expired/)

  // Up to 30 seconds of client clock lag behind Tempo block time is tolerated on validAfter.
  for (const lag of [1, 15, 30]) {
    assert.equal(
      review(
        { ...quote, validAfter: String(1000 + lag), validBefore: String(1000 + lag + 120) },
        instruction,
        m,
        1_000_000,
      ).tx.validAfter,
      1000 + lag,
    )
  }

  assert.throws(
    () =>
      review(
        { ...quote, validAfter: '1031', validBefore: '1151' },
        instruction,
        m,
        1_000_000,
      ),
    /expired/,
  )
})

test('signer mismatch and expiry during the prompt prevent submission', async (t) => {
  const { instruction, quote } = transfer()
  const key = review(quote, instruction, m).key
  let signs = 0,
    posts = 0
  const invoke = (signer: typeof owner | typeof recipient) =>
    signReviewed(
      key,
      async () => quote,
      instruction,
      m,
      { ...wallet, address: signer },
      async () => {
        posts++
      },
      async () => {
        signs++
        t.mock.method(Date, 'now', () => Number(quote.validBefore) * 1000)
        return '0x78'
      },
    )
  await assert.rejects(invoke(recipient), /does not own/)
  assert.equal(signs, 0)
  await assert.rejects(invoke(owner), /expired during verification/)
  assert.equal(signs, 1)
  assert.equal(posts, 0)
})

test('redemption is an exact ordered two-call batch with an operation-derived reference', () => {
  const { route: _route, ...quote } = transfer().quote
  const terms = { kind: 'redemption', amount: '3.00', alias: 'fake:checking' } as const
  const instruction: Instruction = { id, owner, terms }
  const approve = (n: bigint) => ({
    to: m.token,
    value: '0',
    data: encodeFunctionData({
      abi: paymentAbi,
      functionName: 'approve',
      args: [m.controller, n],
    }),
  })
  const burn = (ref: Hex) => ({
    to: m.controller,
    value: '0',
    data: encodeFunctionData({
      abi: paymentAbi,
      functionName: 'redeem',
      args: [ref, 3000000n],
    }),
  })
  const a = approve(3000000n),
    b = burn(reference(m, id, 'redemption'))
  assert.equal(review({ ...quote, calls: [a, b] }, instruction, m).tx.calls.length, 2)

  for (const calls of [
    [a],
    [b, a],
    [a, b, b],
    [approve(2n ** 256n - 1n), b],
    [a, burn(reference(m, crypto.randomUUID(), 'redemption'))],
  ]) {
    assert.throws(() => review({ ...quote, calls }, instruction, m))
  }
})

test('every unit survives display → reviewed signing input → finalized receipt', async () => {
  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 1n, max: 2n ** 128n }), async (n) => {
      const amount = displayUnits(tokenUnits(n))
      const { quote, instruction: i } = transfer(amount)
      let signedUnits: bigint | undefined
      await signReviewed(
        review(quote, i, m).key,
        async () => quote,
        i,
        m,
        wallet,
        async () => {},
        async (tx) => {
          const { args } = decodeFunctionData({ abi: paymentAbi, data: tx.calls[0]!.data })
          signedUnits = args[1]
          return '0x78'
        },
      )
      const receipt = {
        reference: reference(m, id, 'transfer'),
        units: String(signedUnits),
        delivery: {
          outcome: 'credited',
          entered: recipient,
          master: recipient,
          actualAddress: recipient,
          logIndex: '1',
        },
        payer: m.sponsor,
        feeToken: m.token,
        feeUnits: '42',
        block: '21',
        blockHash: `0x${'aa'.repeat(32)}`,
        hash: `0x${'bb'.repeat(32)}`,
      }
      const raw = { ...i, chainId: m.chainId, token: m.token, state: 'finalized', receipt }
      const op = operation(raw, ctx, i)
      assert.equal(op.receipt?.units, n)
      assert.equal(displayUnits(op.receipt.units), amount)
      assert.throws(() => operation({ ...raw, state: 'submitted' }, ctx))
      assert.throws(() =>
        operation({ ...raw, receipt: { ...receipt, units: String(n + 1n) } }, ctx),
      )
    }),
    { seed: 10425, numRuns: 180 },
  )
})

test('no rounding bank or token input; unavailable finalized snapshot is not a zero', () => {
  for (const s of ['0', '-1', '1e2', '1.0000001', ' 10', '0x10', 'NaN']) {
    assert.throws(() => units(s, 'transfer'))
  }

  for (const s of ['100.01', '0.001', '9.999']) assert.throws(() => units(s, 'redemption'))

  const raw = {
    owner,
    token: m.token,
    chainId: m.chainId,
    finalized: null,
    pending: [],
    history: { block: null, items: [], next: null },
  }
  assert.equal(walletSnapshot(raw, ctx).finalized, null)
  assert.deepEqual(walletSnapshot(raw, ctx).history, raw.history)

  // A server without the unified feed reports history as unavailable, never as empty.
  assert.equal(walletSnapshot({ ...raw, history: undefined }, ctx).history, null)
  assert.throws(() => walletSnapshot({ ...raw, history: { ...raw.history, block: '3' } }, ctx))
  assert.throws(() => walletSnapshot({ ...raw, owner: recipient }, ctx))
})
