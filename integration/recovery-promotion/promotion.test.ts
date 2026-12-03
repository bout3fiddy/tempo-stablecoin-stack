// From this folder: PROMOTION_SEED=42431 node --import tsx --test promotion.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { TxEnvelopeTempo } from 'ox/tempo'
import { decodeFunctionData, keccak256, toHex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { prepareReplacement, weekSeconds } from '../../chain/recovery/plan.ts'
import {
  authorizePromotion,
  preparePromotion,
  reviewPromotion,
  verifyPromotionReceipt,
  type PromotionIntent,
} from '../../chain/recovery/promotion.ts'
import { approvals, rp, sponsored, wallet } from './fixture.ts'
import { chainWorld } from './world.ts'

const token = '0x20C0000000000000000000000000000000000001'
const scalar = (n: number) => toHex(n, { size: 32 })
const keys = wallet([scalar(1), scalar(2), scalar(3), scalar(4), scalar(5)])
const fee = {
  gas: 3_000_000n,
  maxFeePerGas: 10n,
  maxPriorityFeePerGas: 1n,
  feeToken: token,
} as const
const grant = { b: keys.b.address, token, capUnits: 10n } as const
const start = 1_800_000_000
const originalPlan = prepareReplacement(
  keys.owners,
  grant,
  { validAfter: start, validBefore: start + 300 },
  { ...fee, nonce: 1n },
)
const old = await approvals(keys, originalPlan.currentConfig, originalPlan.payload)

function makeIntent(inclusionDelay: number, epoch: number, id: number): PromotionIntent {
  const validAfter = start + inclusionDelay + weekSeconds
  return {
    owners: keys.owners,
    grant,
    original: {
      transactionHash: keccak256(old.h),
      finalizedAt: BigInt(start + inclusionDelay),
      expiry: originalPlan.expiry,
      epoch,
    },
    currentEpoch: epoch,
    intentNonce: toHex(id, { size: 32 }),
    window: { validAfter, validBefore: validAfter + 90 },
    fee,
  }
}

function checkCalls(tx: ReturnType<typeof preparePromotion>['transaction']) {
  assert.equal(tx.calls.length, 2)
  const [revoke, update] = tx.calls
  assert.equal(revoke?.to, Addresses.accountKeychain)
  assert.deepEqual(decodeFunctionData({ abi: Abis.accountKeychain, data: revoke.data }), {
    functionName: 'revokeKey',
    args: [keys.b.address],
  })
  assert.equal(update?.to, Addresses.configurableAccount)
  const decoded = decodeFunctionData({ abi: Abis.configurableAccount, data: update.data })
  assert.equal(decoded.functionName, 'updateConfig')
  const [current, threshold, owners] = decoded.args
  assert.deepEqual(current, originalPlan.nextConfig)
  assert.equal(threshold, 2)
  assert.deepEqual(
    new Map(owners.map((o) => [o.owner, o.weight])),
    new Map([
      [keys.h.address, 1],
      [keys.c.address, 1],
      [keys.b.address, 2],
    ]),
  )
}

async function journey(intent: PromotionIntent) {
  const { client, clock, state, height } = chainWorld(intent, keys.sponsor.address)
  const review = () => reviewPromotion(client, clock, intent)
  const after = intent.window.validAfter
  assert.throws(
    () => preparePromotion({ ...intent, window: { ...intent.window, validAfter: after - 1 } }),
    /before end/,
  )
  assert.throws(
    () =>
      preparePromotion({ ...intent, original: { ...intent.original, expiry: BigInt(after + 1) } }),
    /before end/,
  )
  assert.throws(
    () => preparePromotion({ ...intent, currentEpoch: intent.currentEpoch + 1 }),
    /epoch/,
  )
  state.time--
  await assert.rejects(review, /outside native window/)
  state.time++

  for (const [fault, reason] of [
    ['grant', /Retired key remains active/],
    ['admin', /signed replacement actions/],
    ['primitive', /primitive root/],
    ['nonce', /unused intent/],
    ['anchor time', /recovery mismatch/],
  ] as const) {
    state.fault = fault
    await assert.rejects(review, reason)
  }

  state.fault = 'none'
  const plan = await review()
  checkCalls(plan.transaction)
  const approvalsHC = await approvals(keys, plan.currentConfig, plan.payload)
  const proofs = { ...approvalsHC, b: await keys.b.sign({ hash: plan.possession }) }
  const authorize = (edits: Partial<typeof proofs>, terms = intent) =>
    authorizePromotion(client, clock, terms, { ...proofs, ...edits }, rp)
  await assert.rejects(authorize({ h: old.h }), /H assertion/)
  await assert.rejects(authorize({ c: old.c }), /C approval/)
  const wrapped = await keys.wrapped.sign({ hash: plan.possession })
  await assert.rejects(authorize({ b: wrapped }), /unwrapped B/)
  await assert.rejects(authorize({ b: proofs.h }), /B possession/)
  const reissue = { ...intent, intentNonce: keccak256(intent.intentNonce) }
  await assert.rejects(authorize({}, reissue), /B possession/)
  const newB = await keys.b.sign({ hash: preparePromotion(reissue).possession })
  await assert.rejects(authorize({ b: newB }, reissue), /H assertion/)
  state.fault = 'admin'
  await assert.rejects(authorize({}), /signed replacement actions/)
  state.fault = 'none'
  const { signature, transaction } = await authorize({})
  const expected = sponsored(keys, transaction, signature)
  const decoded = TxEnvelopeTempo.deserialize(expected.bytes)
  assert.equal(decoded.validAfter, intent.window.validAfter)
  assert.equal(decoded.validBefore, intent.window.validBefore)
  assert.equal(decoded.chainId, 42431)
  assert.equal(decoded.keyAuthorization, undefined)
  assert.equal(decoded.authorizationList?.length ?? 0, 0)
  const final = () => verifyPromotionReceipt(client, clock, intent, expected)
  state.hash = expected.hash
  await assert.rejects(
    verifyPromotionReceipt(client, clock, intent, {
      ...expected,
      hash: intent.original.transactionHash,
    }),
    /Wrong finalized promotion bytes/,
  )

  for (const [fault, reason] of [
    ['orphan', /noncanonical/],
    ['pending', /could not be found/],
    ['reverted', /Unsuccessful recovery receipt/],
    ['not revoked', /not revoked/],
    ['config', /account commitment/],
    ['missing revoke', /atomic revocation/],
    ['admin', /signed replacement actions/],
  ] as const) {
    state.fault = fault
    await assert.rejects(final, reason)
  }

  state.fault = 'none'
  state.time = BigInt(intent.window.validBefore)
  await assert.rejects(final, /settlement/)
  state.time--
  assert.equal((await final()).blockNumber, height)
  const changed = TxEnvelopeTempo.from({ ...transaction, calls: transaction.calls.slice(1) })
  const split = sponsored(keys, changed, signature)
  await assert.rejects(verifyPromotionReceipt(client, clock, intent, split), /differs from intent/)
}

test('short grant survives late inclusion and expires before an explicit promotion', async () => {

  // Late inclusion: expiry controls the short case; the post-finalization delay controls
  // the near-week case. Neither duration may extend the historical maximum grant lifetime.
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: weekSeconds }), async (period) => {
      const expiresAfter = Math.min(weekSeconds, 120 + period)
      const matureAfter = Math.max(expiresAfter, 119 + period)
      const window = { validAfter: start, validBefore: start + 120, recoveryPeriodSeconds: period }
      const limited = prepareReplacement(keys.owners, grant, window, { ...fee, nonce: 1n })
      assert.equal(limited.expiry, BigInt(start + expiresAfter))
      const intent = makeIntent(119, 1, period)
      intent.original.expiry = limited.expiry
      intent.replacementWindow = window
      intent.window = { validAfter: start + matureAfter, validBefore: start + matureAfter + 90 }
      await journey(intent)
    }),
    { seed: 42431, examples: [[20], [weekSeconds - 1]], numRuns: 4 },
  )
})

test('post-week promotion binds one intent through interrupted finality reads', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 299 }),
      fc.integer({ min: 1, max: 1000 }),
      fc.integer({ min: 1, max: 2 ** 30 }),
      async (lag, epoch, id) => journey(makeIntent(lag, epoch, id)),
    ),
    {
      seed: Number(process.env.PROMOTION_SEED ?? 42431),
      numRuns: 4,
      endOnFailure: true,
      examples: [[5, 11, 1]], // B spent the entire cap in the recovery block.
    },
  )
})
