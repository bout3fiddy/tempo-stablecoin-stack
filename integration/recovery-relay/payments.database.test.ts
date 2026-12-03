import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, keccak256, toHex, type Address } from 'viem'
import { Abis } from 'viem/tempo'
import { enrollment, replacement } from '../../chain/recovery/plan.ts'
import { testDatabase } from '../../db/test-database.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastOne } from '../../server/submission/broadcast.ts'
import { canonical } from '../../server/chain/finality.ts'
import { sponsoredService } from '../../server/main/sponsored.ts'
import type { WalletAuthority } from '../../server/relay/recovery-payment.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import { deployment, recipient, ScriptedChain, sponsorKey } from '../../sim/sponsored/world.ts'
import { registry } from './authority.ts'
import { actors, History, policy } from './world.ts'

test('recovery signer through payment binding and migrated SQL outbox', async () => {
  const seed = Number(process.env.RECOVERY_TEST_SEED ?? 42431)
  await fc.assert(fc.asyncProperty(fc.nat(0x7fffffff), exercisePayment), {
    seed,
    examples: [[seed]],
    numRuns: 3,
    endOnFailure: true,
  })
})

async function exercisePayment(seed: number) {
  const { db, close } = await testDatabase()

  try {
    await migrateService(db, system.files)
    const history = new History()
    history.timestamp = Math.floor(Date.now() / 1000)

    const scenarios = ['legacy', 'primitive', 'enrolled', 'limited', 'redeem'] as const

    for (const [index, scenario] of scenarios.entries()) {
      const phase = scenario === 'redeem' ? 'limited' : scenario
      const keys = actors(seed + index)
      const { a, b, h, owners, grant, random, publicA } = keys
      const owner = owners.a.toLowerCase() as Address
      await db.transaction((t) =>
        t.query('INSERT INTO credentials VALUES($1,$2,$3,$4,0)', [
          owner,
          publicA,
          policy.rpId,
          owner,
        ]),
      )
      const window = {
        validAfter: history.timestamp - 100,
        validBefore: history.timestamp + 10,
        ...(scenario === 'limited' && { recoveryPeriodSeconds: 20 }),
      }
      const plan = replacement(owners, grant, window)
      const initial = enrollment(owners).config
      history.config = phase === 'enrolled' ? initial : plan.nextConfig
      history.grant = grant
      history.expiry = plan.expiry
      const primitive = phase === 'primitive' || phase === 'legacy'
      const state: WalletAuthority = primitive
        ? { phase: 'primitive' }
        : phase === 'enrolled'
          ? { phase, owners }
          : { phase, owners, grant, replacementWindow: window }

      // Keep the old prepared redemption case: final handoff must still reject it after cutover.
      const authority =
        scenario === 'legacy'
          ? undefined
          : scenario === 'redeem'
            ? { client: history.client, clock: history.clock, load: async () => state }
            : await registry(db, history, keys, window, scenario, owner)
      let debitAfterVerification = false
      const { ops, sponsored } = sponsoredService(
        db,
        deployment,
        policy,
        sponsorKey,
        {
          ...(authority && { authority }),
          quote: async (op, _calls, _payer, simulation) => {
            if (scenario !== 'redeem')
              assert.equal(simulation?.phase, scenario === 'legacy' ? undefined : phase)

            return {
              nonce: history.nonce,
              gas: 100000n,
              maxFeePerGas: 100n,
              maxPriorityFeePerGas: 1n,
              observedAt: history.timestamp,
              routing: {
                receiver: op.kind === 'transfer' ? op.recipient : policy.controller,
                blockNumber: 7n,
                blockHash: toHex(7n, { size: 32 }),
                authorized: true,
                blockedReason: 0,
              },
            }
          },
          preflight: async (r, _payer, pinned) => {
            if (!pinned && debitAfterVerification) history.remaining = 5n

            return {
              ...r.routing,
              observedAt: history.timestamp,
              simulationPassed: true,
              routeCapacityUnits: feeUnits(100n),
              sponsorUnits: feeUnits(100n),
              issuerGasReady: true,
            }
          },
        },
        async () => {
          throw Error('unexpected mint')
        },
        system,
      )
      const op =
        scenario === 'redeem'
          ? await ops.create(owner, 'redemption', 'redeem', {
              amount: '1.00',
              alias: 'fake:checking',
            })
          : await ops.create(owner, 'transfer', 'transfer', { amount: '0.000006', recipient })

      if (scenario === 'limited') {
        assert.equal(op.intent!.validBefore, window.validBefore + 20)
        const projection = await sponsored.project(op)
        assert.ok('quote' in projection && projection.quote && 'signing' in projection.quote)
        assert.equal(projection.quote.signing.phase, 'limited')
        history.expiry--
        await assert.rejects(sponsored.project(op), /Finalized recovery authority unavailable/)
        history.expiry++
      }

      const i = op.intent!
      const tx = TxEnvelopeTempo.from({
        chainId: policy.chainId,
        calls: i.calls.map(({ to, data }) => ({ to, data, value: 0n })),
        nonce: BigInt(i.nonce),
        nonceKey: BigInt(i.nonceKey),
        validAfter: i.validAfter,
        validBefore: i.validBefore,
        gas: BigInt(i.gas),
        maxFeePerGas: BigInt(i.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(i.maxPriorityFeePerGas),
        feePayerSignature: null,
      })
      const sign = async (
        as: 'a' | 'b' | 'h' | 'root',
        envelope: TxEnvelopeTempo.TxEnvelopeTempo = tx,
      ) => {
        const payload = TxEnvelopeTempo.getSignPayload(envelope)
        const digest = AccountConfig.getSignPayload({ account: owner, config: initial, payload })
        const assertion = SignatureEnvelope.from(await (as === 'h' ? h : a).sign({ hash: digest }))
        assert.equal(assertion.type, 'webAuthn')
        const signature =
          as === 'b'
            ? SignatureEnvelope.from(await b.sign({ hash: payload }))
            : as === 'root'
              ? SignatureEnvelope.from(await a.sign({ hash: payload }))
              : SignatureEnvelope.from({
                  type: 'configurable',
                  account: owner,
                  config: initial,
                  signatures: [assertion],
                })
        return TxEnvelopeTempo.serialize(envelope, { format: 'feePayer', sender: owner, signature })
      }
      const accept = async (role: Parameters<typeof sign>[0], envelope = tx) =>
        sponsored.accept(owner, op.id, {
          quoteId: i.quoteId,
          signedTransaction: await sign(role, envelope),
        })
      await assert.rejects(accept(primitive ? 'a' : 'root'), /Rejected signed action/)

      if (scenario === 'redeem') {
        await assert.rejects(accept('b'), /Rejected signed action/)
        const attempts = await db.transaction((tx) =>
          tx.query('SELECT FROM signed_attempts WHERE operation_id=$1', [op.id]),
        )
        assert.equal(attempts.rows.length, 0)
        continue
      }

      if (phase === 'enrolled') {
        await assert.rejects(accept('b'), /Rejected signed action/)
        await assert.rejects(accept('h'), /Rejected signed action/)
        history.config = plan.nextConfig
        await assert.rejects(accept('a'), /Unexpected configurable account commitment/)
        history.config = initial
      } else if (!primitive) {
        debitAfterVerification = true
        await assert.rejects(accept('b'), /Payment authority changed/)
        debitAfterVerification = false
        history.remaining = grant.capUnits
        await assert.rejects(accept('a'), /Rejected signed action/)
        history.remaining = 5n
        await assert.rejects(accept('b'), /Rejected signed action/)
        history.remaining = grant.capUnits
        await assert.rejects(
          accept('b', { ...tx, calls: [{ ...plan.calls[0], value: 0n }] }),
          /Rejected signed action/,
        )
        await assert.rejects(
          accept('b', { ...tx, calls: [{ ...plan.calls[1], value: 0n }] }),
          /Rejected signed action/,
        )
        const approve = encodeFunctionData({
          abi: Abis.tip20,
          functionName: 'approve',
          args: [recipient, 6n],
        })
        await assert.rejects(
          accept('b', { ...tx, calls: [{ to: policy.token, data: approve, value: 0n }] }),
          /Rejected signed action/,
        )
      }

      const valid = await sign(primitive ? 'root' : phase === 'limited' ? 'b' : 'a')
      const submit = () =>
        sponsored.accept(owner, op.id, { quoteId: i.quoteId, signedTransaction: valid })
      const count = 2 + random.scheduling.int(3)
      const results = await Promise.all(Array.from({ length: count }, submit))
      assert.equal(new Set(results.map((r) => r.hash)).size, 1)
      const { rows } = await db.transaction((t) =>
        t.query(
          `SELECT id, encode(signed_bytes,'hex') AS bytes,
        network_hash FROM signed_attempts WHERE operation_id=$1`,
          [op.id],
        ),
      )
      assert.equal(rows.length, 1)
      const bytes = `0x${rows[0]!.bytes}` as const
      assert.equal(keccak256(bytes), results[0]!.hash)
      assert.equal(
        TxEnvelopeTempo.deserialize(bytes as `0x76${string}`).signature?.type,
        primitive ? 'webAuthn' : phase === 'limited' ? 'keychain' : 'configurable',
      )
      const chain = new ScriptedChain(history.timestamp)
      chain.height = 7n
      const writer = outbox(db, deployment, chain, {}, () => system.entropy.uuid())
      let sends = 0
      await broadcastOne(
        {
          ...writer,
          network: {
            chainId: policy.chainId,
            lookup: async () => 'absent',
            send: async (raw) => {
              sends++
              assert.equal(raw, bytes)
              return keccak256(raw)
            },
          },
        },
        rows[0]!.id,
      )
      assert.equal(sends, 1)
      const hash = keccak256(bytes)
      const mined = chain.delivered(hash, chain.height, owner, recipient)
      mined.logs[0]!.data = toHex(6n, { size: 32 })
      const confirmed = await canonical(chain, policy.chainId, hash)
      assert.ok(confirmed)

      for (let replay = 0; replay < 2; replay++)
        await db.transaction((tx) => writer.reconcile(tx, confirmed))

      assert.equal((await ops.status(owner, op.id)).state, 'finalized')
      const budget = await db.transaction((t) =>
        t.query('SELECT reserved,spent FROM wallet_budget WHERE owner=$1', [owner]),
      )
      assert.equal(Number(budget.rows[0]!.spent), 1)
      assert.equal(Number(budget.rows[0]!.reserved), 0)

      if (phase === 'limited') {
        history.remaining -= 6n
        history.nonce++

        for (const units of [5, 4]) {
          const prepare = () =>
            ops.create(owner, 'transfer', `next-${units}`, {
              amount: `0.00000${units}`,
              recipient,
            })

          if (units === 5) {
            await assert.rejects(prepare(), /Amount exceeds remaining allowance/)
            continue
          }

          const next = await prepare()
          const intent = next.intent!
          const envelope = {
            ...tx,
            nonce: BigInt(intent.nonce),
            validAfter: intent.validAfter,
            validBefore: intent.validBefore,
            calls: intent.calls.map((c) => ({ ...c, value: 0n })),
          }
          const signedTransaction = await sign('b', envelope)
          const bind = sponsored.accept(owner, next.id, {
            quoteId: intent.quoteId,
            signedTransaction,
          })

          assert.equal((await bind).status, 'queued')
        }
      }
    }
  } finally {
    await close()
  }
}
