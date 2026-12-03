import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { encodeEventTopics, toHex } from 'viem'
import { testDatabase } from '../../db/test-database.ts'
import { journalStore } from './journal.ts'
import { Abis, Addresses } from 'viem/tempo'
import { weekSeconds } from '../../chain/recovery/plan.ts'
import {
  recoverySponsor,
  updatePlan,
  updateIntent,
  type RecoveryPurpose,
  type RecoveryUpdate,
} from '../../server/relay/recovery-update.ts'
import { recoveryDelivery } from '../../server/submission/recovery.ts'
import { deployment, sponsorKey } from '../../sim/sponsored/world.ts'
import { possession } from './possession.ts'
import { History, actors, policy } from './world.ts'

test('purpose-bound updates, lost acknowledgements and finality', async () => {
  const seed = Number(process.env.RECOVERY_TEST_SEED ?? 42431)
  await fc.assert(fc.asyncProperty(fc.nat(0x7fffffff), exerciseDelivery), {
    seed,
    examples: [[seed]],
    numRuns: 3,
    endOnFailure: true,
  })
})

async function exerciseDelivery(seed: number) {
  const { db, close } = await testDatabase()

  try {
    await exerciseUpdates(seed, await journalStore(db))
  } finally {
    await close()
  }
}

async function exerciseUpdates(seed: number, store: Awaited<ReturnType<typeof journalStore>>) {
  const history = new History()
  const keys = actors(seed)
  const { owners, grant } = keys
  const { client, clock } = history
  const sponsor = deployment.sponsor
  const wallet = { owners, policyVersion: 'test-policy' }
  const pins = {
    sponsor,
    cap: grant.capUnits,
    token: policy.token,
    policyVersion: wallet.policyVersion,
    wallet: async () => wallet,
  }
  const originalWindow = { validAfter: history.timestamp + 1, validBefore: history.timestamp + 61 }

  for (const kind of ['enroll', 'replace', 'promote'] as const) {
    const purpose: RecoveryPurpose =
      kind === 'enroll'
        ? { kind }
        : kind === 'replace'
          ? { kind, grant }
          : {
              kind,
              grant,
              originalWindow,
              replacementBlock: history.replacementBlock,
              replacementHash: history.issued!,
            }

    if (kind === 'promote') {
      history.timestamp += weekSeconds
    }

    const journal = store.restart()
    const update: RecoveryUpdate = {
      id: kind,
      wallet: { ...wallet },
      purpose,
      sponsor,
      window: { validAfter: history.timestamp, validBefore: history.timestamp + 60 },
      fee: {
        feeToken: policy.token,
        nonce: BigInt(history.nonce),
        gas: 100000n,
        maxFeePerGas: 100n,
        maxPriorityFeePerGas: 1n,
      },
    }
    const plan = updatePlan(update)
    const payload = TxEnvelopeTempo.getSignPayload(plan.transaction)
    const digest =
      plan.current &&
      AccountConfig.getSignPayload({ account: owners.a, config: plan.current, payload })
    const approvals = digest
      ? { h: await keys.h.sign({ hash: digest }), c: await keys.c.sign({ hash: digest }) }
      : { a: await keys.a.sign({ hash: payload }) }
    const proof = await possession(update, keys)
    const work = { update, possession: proof, reviewed: updateIntent(update), replayContext: '1' }
    await store.write(work)
    const bind = recoverySponsor(client, clock, policy, pins, sponsorKey, {
      async bindOnce(id, build) {
        await journal.bindOnce(id, build)
        throw Error('lost commit acknowledgement')
      },
    })
    await assert.rejects(
      bind(
        kind,
        digest
          ? { a: await keys.a.sign({ hash: payload }) }
          : { a: await keys.h.sign({ hash: payload }) },
      ),
      /Rejected recovery sponsorship/,
    )

    for (const changed of [
      { ...update, sponsor: owners.a },
      { ...update, fee: { ...update.fee, feeToken: owners.c } },
      { ...update, window: { ...update.window, validBefore: update.window.validBefore - 1 } },
      { ...update, fee: { ...update.fee, maxFeePerGas: 99n } },
      { ...update, wallet: { ...update.wallet, policyVersion: 'superseded' } },
      ...(purpose.kind === 'replace'
        ? [{ ...update, purpose: { ...purpose, grant: { ...grant, capUnits: 11n } } }]
        : []),
    ]) {
      await store.write({ ...work, update: changed })
      await assert.rejects(bind(kind, approvals), /Rejected recovery sponsorship/)
    }

    await store.write(work)

    if (digest) {
      await assert.rejects(
        bind(kind, {
          h: await keys.h.sign({ hash: digest }),
          c: await keys.c.sign({ hash: payload }),
        }),
        /Rejected recovery sponsorship/,
      )
    }

    if (kind === 'promote') {
      history.replacementTime += 60
      await assert.rejects(bind(kind, approvals), /Rejected recovery sponsorship/)
      history.replacementTime -= 60
    }

    assert.equal(await journal.read(kind), null)
    const race = await Promise.allSettled([bind(kind, approvals), bind(kind, approvals)])
    const failures = race.map((result) =>
      result.status === 'rejected' ? result.reason.message : 'unexpected success',
    )
    assert.deepEqual(
      failures.sort(),
      ['Recovery operation no longer pending', 'lost commit acknowledgement'].sort(),
    )
    const saved = await journal.read(kind)
    assert.ok(saved)
    await assert.rejects(bind(kind, approvals), /no longer pending/)
    const collision = `${kind}:second`
    await store.write({ ...work, update: { ...update, id: collision } })
    await assert.rejects(bind(collision, approvals), /Recovery nonce already bound/)
    history.receipt = null
    history.sends.length = 0

    history.nonce++
    await assert.rejects(
      recoveryDelivery(client, clock, store.restart(), pins)(kind),
      /nonce no longer current/,
    )
    assert.equal(history.sends.length, 0)
    history.nonce--

    // Seed chooses the lost response for one attempt. More passes cannot send past the budget.
    const dropped = keys.random.scheduling.int(3)

    for (let pass = 0; pass < 5; pass++) {
      history.failSend = pass === dropped
      const deliver = recoveryDelivery(client, clock, store.restart(), pins)(kind)

      if (history.failSend) await assert.rejects(deliver, /outcome unknown/)
      else await deliver
    }

    assert.deepEqual(history.sends, [saved.bytes, saved.bytes, saved.bytes])
    history.block++
    history.timestamp++
    const blockNumber = history.block
    history.receipt = {
      status: 'success',
      blockNumber,
      blockHash: toHex(blockNumber, { size: 32 }),
      from: owners.a,
      feePayer: sponsor,
      feeToken: policy.token,
      transactionHash: saved.hash,
      transactionIndex: 0,
      gasUsed: 90000n,
      effectiveGasPrice: 99n,
      logs: [],
    }
    const deliver = recoveryDelivery(client, clock, journal, pins)

    // A finalized receipt alone must not advance the journal before the exact state is visible.
    await assert.rejects(deliver(kind), /Unexpected configurable account commitment/)
    assert.equal((await store.state(kind)).resolved, false)
    history.config = plan.next

    if (purpose.kind === 'replace') {
      history.issued = saved.hash
      history.grant = grant
      history.expiry = BigInt(update.window.validAfter + weekSeconds)
      history.replacementBlock = blockNumber
      history.replacementTime = history.timestamp
      history.original = {
        type: 'tempo',
        hash: saved.hash,
        blockHash: history.receipt.blockHash,
        from: owners.a,
        calls: plan.transaction.calls,
        ...update.window,
      }
    }

    if (kind === 'promote') {
      await assert.rejects(deliver(kind), /Wrapped B not revoked/)
      history.revoked = true
    }

    await assert.rejects(deliver(kind), /Unverified recovery fee debit/)
    history.receipt.logs = [
      {
        address: policy.token,
        blockNumber,
        blockHash: toHex(blockNumber, { size: 32 }),
        transactionHash: saved.hash,
        logIndex: 0,
        removed: false,
        data: toHex(1, { size: 32 }),
        topics: encodeEventTopics({
          abi: Abis.tip20,
          eventName: 'Transfer',
          args: { from: sponsor, to: Addresses.feeManager },
        }),
      },
    ]
    await deliver(kind)
    await deliver(kind)
    const final = await store.state(kind)
    assert.ok(final.resolved && !final.reserved)
    assert.equal(Number(final.fee), 1)
    history.nonce++

    if (kind === 'replace') history.block++
  }
}
