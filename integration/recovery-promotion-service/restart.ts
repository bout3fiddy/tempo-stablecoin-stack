import assert from 'node:assert/strict'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { hexToBytes, keccak256, toHex, type Hex } from 'viem'
import type { LapseProof, LapseTerms } from '../../chain/recovery/lapse.ts'
import { replacedConfig } from '../../chain/recovery/plan.ts'
import type { Database } from '../../db/index.ts'
import { context, type Context } from '../../server/recovery-service/context.ts'
import type { Ports } from '../../server/recovery-service/model.ts'
import { migratePromotion, promotionJournal } from '../../server/recovery-promotion/journal.ts'
import { source } from '../../server/recovery-promotion/source.ts'
import { promotionIdentity } from '../../server/recovery-promotion/identity.ts'
import { promotionWorkflow } from '../../server/recovery-promotion/workflow.ts'
import { system } from '../../shared/runtime/index.ts'
import { fixtureUrl } from '../recovery-store/world.ts'
import { fixture, type Fixture } from './fixture.ts'

// Replay the persisted boundary after a finalized replacement. The source packet is genuine,
// including the RP-bound H, C and sponsor signatures. The recovery and ledger DBs are separate.
export async function seedSource(ctx: Context, f: Fixture, bearer: Hex) {
  const o = f.op
  const gen = ctx.settings.generation
  await ctx.tx(async (tx) => {
    await tx.query(
      `INSERT INTO recovery.enrollment
      (wallet,epoch,generation,chain_id,holder,cosigner,config,inbox,verified)
      VALUES ($1,1,$2,42431,$3,$4,$5,$6,false)`,
      [o.wallet, gen, f.h.key.address, f.settings.cosigner.toLowerCase(), o.config, o.inbox],
    )

    for (const parent of [true, false]) {
      await tx.query(
        `INSERT INTO recovery.operation(id,bearer,locator,bridge_id,source,generation,
        wallet,inbox,epoch,config,phase,keys,inbox_verified,expires_ms,review,approval,possession)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10,$11,true,$12,$13,$14,$15)`,
        [
          parent ? o.source : o.id,
          parent ? keccak256(bearer) : ctx.tokenHash('operation', bearer),
          parent ? keccak256(keccak256(bearer)) : null,
          parent ? system.entropy.uuid() : null,
          parent ? null : o.source,
          gen,
          o.wallet,
          o.inbox,
          o.config,
          parent ? 'used' : 'limited',
          o.keys,
          f.signed.terms.expiresMs,
          parent ? null : o.review,
          parent ? null : o.approval,
          parent ? null : o.possession,
        ],
      )
    }

    await tx.query(
      `INSERT INTO recovery.intent(id,wallet,epoch,generation,config,chain_id,digest,
      replacement,expires_ms,earliest_ms,requested_ms,wait_ms,material,state,delivery_hash,
      not_before_ms,final_bytes,tx_hash,block_hash,block_number)
      VALUES ($1,$2,1,$3,$4,42431,$5,$6,$7,$8,1,86400000,$9,'finalized',$10,$8,$11,$12,$13,4)`,
      [
        o.id,
        o.wallet,
        gen,
        o.config,
        f.review.digest,
        f.b.key.address,
        f.signed.terms.expiresMs,
        f.signed.terms.earliestMs,
        o.approval,
        keccak256(bearer),
        f.replacementBytes,
        f.intent.original.transactionHash,
        toHex(4n, { size: 32 }),
      ],
    )
    await source(ctx, tx, o.id)
  })
}

export async function restartJourney(
  db: Database,
  ledger: (db: Database, f: Fixture) => Promise<unknown>,
  seed: bigint,
  earlySeconds: number,
  lapse = false,
) {
  assert.ok(seed > 0n && seed < 2n ** 62n)
  const f = await fixture(db, seed, 20)
  assert.equal(f.review.recoveryPeriodSeconds, 20)
  assert.equal(f.intent.original.expiry, BigInt(f.review.validBefore + 20))

  // Neither a shorter configuration at open nor a longer one on restart changes the source.
  f.settings.recoveryPeriodSeconds = 1
  f.settings.connectionString = fixtureUrl()
  const bearer = keccak256(f.intent.intentNonce)
  const runtime = {
    ...system,
    clock: { ...system.clock, ...f.chain.clock },
    entropy: {
      ...system.entropy,
      bytes: (size: number) => {
        assert.equal(size, 32)
        return hexToBytes(f.intent.intentNonce)
      },
    },
  }
  const unused = async () => {
    throw new Error('Unexpected capability')
  }
  let generation = seed
  let ctx: Context
  let accepted: Hex | null = null
  let lapseProof: LapseProof | null = null
  const lapseReads: LapseTerms[] = []
  const canonical = toHex(f.chain.height, { size: 32 })
  const ports: Ports = {
    currentGeneration: () => generation,
    reviewPolicy: async () => f.pins,
    verifyEnrollment: unused,
    currentConfig: async () => AccountConfig.getCommitment(f.plan.currentConfig),
    fees: async () => f.fee,
    preflight: unused,
    verifyFinal: unused,
    signClaim: unused,
    sponsorPacket: unused,
    activateLimited: unused,
    mail: unused,
    delivered: unused,
    finalizedHeight: async () => ({ chainId: 42431, number: f.chain.height }),

    lapse: async (terms) => {
      lapseReads.push(terms)
      return lapseProof
    },
    blockHash: async () => canonical,
    receipt: async (hash) =>
      accepted === hash
        ? { transactionHash: hash, number: f.chain.height, blockHash: canonical, status: 'success' }
        : null,
    broadcast: async (bytes) => {
      const hash = keccak256(bytes)
      const result = await ctx.tx((tx) =>
        tx.query(
          `SELECT 1 FROM recovery.promotion
        WHERE tx_hash=$1 AND final_bytes=$2 AND phase='sealed'`,
          [hash, bytes],
        ),
      )
      assert.equal(result.rowCount, 1)
      assert.equal(hash, f.hash)
      accepted = hash
      throw new Error('accepted; reply lost')
    },
  }

  async function start() {
    ctx = await context(f.settings, ports, runtime)
    await migratePromotion(ctx)
    const journal = promotionJournal(ctx, () => f.chain.client)
    const identity = promotionIdentity(db, f.chain.clock, f.settings, () => f.chain.client)
    return { journal, flow: promotionWorkflow(ctx, journal, identity) }
  }

  let service = await start()

  try {
    const proof = f.op.possession
    assert.ok(proof)

    // Corrupt only the persisted B assertion. A present object or exact H+C envelope alone
    // must not authorize promotion. A failed import leaves neither DB operation behind.
    f.op.possession = { ...proof, proofJSON: '{}' }
    await assert.rejects(
      seedSource(ctx!, f, bearer),
      /Recovery database operation did not complete/,
    )
    const missing = await ctx!.tx((tx) =>
      tx.query('SELECT id FROM recovery.operation WHERE id IN ($1,$2)', [f.op.source, f.op.id]),
    )
    assert.equal(missing.rowCount, 0)
    f.op.possession = proof
    await seedSource(ctx!, f, bearer)
    await ledger(db, f)
    f.chain.state.time -= BigInt(earlySeconds)
    await assert.rejects(service.journal.open(bearer))
    assert.equal(await service.journal.latest(bearer), null)
    f.chain.state.time += BigInt(earlySeconds)
    const { id, digest } = await service.journal.open(bearer)
    assert.equal(digest, f.plan.digest)
    await assert.rejects(service.flow.claim(bearer, id, { ...f.proofs, h: f.op.approval! }))
    await assert.rejects(service.flow.claim(bearer, id, { ...f.proofs, b: f.proofs.h }))
    const results = await Promise.allSettled([
      service.flow.claim(bearer, id, f.proofs),
      service.flow.claim(bearer, id, f.proofs),
    ])
    const claims = results.filter((r) => r.status === 'fulfilled')
    assert.equal(claims.length, 1)
    const claim = claims[0]!.value
    await assert.rejects(service.flow.seal(f.op.id, id, claim.claimId, f.bytes))
    const work = await service.flow.takeClaim(claim)
    assert.equal(work.digest, digest)
    assert.equal(work.holderSignature, f.proofs.h)
    await assert.rejects(service.flow.takeClaim(claim))
    await assert.rejects(service.flow.seal(f.op.id, id, claim.claimId, f.replacementBytes))
    const previous = TxEnvelopeTempo.deserialize(f.replacementBytes as `0x76${string}`)
    const next = TxEnvelopeTempo.deserialize(f.bytes as `0x76${string}`)
    assert.ok(
      previous.signature?.type === 'configurable' && next.signature?.type === 'configurable',
    )
    const staleC = previous.signature.signatures.find((sig) => sig.type === 'secp256k1')
    assert.ok(staleC && next.feePayerSignature)
    const signatures = next.signature.signatures.map((sig) =>
      sig.type === 'secp256k1' ? staleC : sig,
    )
    const staleBytes = TxEnvelopeTempo.serialize(f.plan.transaction, {
      signature: { ...next.signature, signatures },
      feePayerSignature: next.feePayerSignature,
    }).toLowerCase() as Hex
    await assert.rejects(service.flow.seal(f.op.id, id, claim.claimId, staleBytes))
    assert.equal(await service.flow.seal(f.op.id, id, claim.claimId, f.bytes), f.hash)

    if (lapse) {

      // Sealed, never included, window passed. Without a finalized absence proof it stays sealed
      // and keeps its source's active promotion; with one it lapses and releases it.
      const active = async () =>
        (
          await ctx!.tx((tx) =>
            tx.query(
              `SELECT phase,block_hash FROM recovery.promotion WHERE source=$1
              AND phase NOT IN ('expired','reverted','lapsed')`,
              [f.op.id],
            ),
          )
        ).rows
      f.chain.state.time = BigInt(f.intent.window.validBefore)
      assert.equal(await service.flow.advance(f.op.id, id), 'pending')
      assert.deepEqual(await active(), [{ phase: 'sealed', block_hash: null }])
      const next = TxEnvelopeTempo.deserialize(f.bytes as `0x76${string}`)
      assert.deepEqual(lapseReads, [
        {
          sender: f.intent.owners.a.toLowerCase(),
          nonceKey: next.nonceKey,
          nonce: next.nonce ?? 0n,
          validBefore: f.intent.window.validBefore,
          hash: f.hash,
          expectedConfig: AccountConfig.getCommitment(replacedConfig(f.intent.owners)),
        },
      ])
      assert.ok(next.nonceKey && next.nonceKey > 0n)
      lapseProof = { blockNumber: 9n, blockHash: canonical }
      assert.equal(await service.flow.advance(f.op.id, id), 'lapsed')
      assert.deepEqual(await active(), [])
      const row = await ctx!.tx((tx) =>
        tx.query('SELECT phase,block_hash FROM recovery.promotion WHERE id=$1', [id]),
      )
      assert.deepEqual(row.rows, [{ phase: 'lapsed', block_hash: canonical }])
      await assert.rejects(service.flow.advance(f.op.id, id))
      assert.equal(await service.flow.advanceNext(), false)
      assert.equal(accepted, null)
      return
    }

    generation++
    await assert.rejects(service.flow.advance(f.op.id, id))
    assert.equal(accepted, null)
    generation--
    await assert.rejects(service.flow.advanceNext())
    assert.equal(accepted, f.hash)
    await ctx!.close()
    f.settings.recoveryPeriodSeconds = 604800
    service = await start()
    f.chain.state.hash = f.hash
    f.chain.state.fault = 'missing revoke'
    await assert.rejects(service.flow.advance(f.op.id, id))
    const rows = await db.transaction((tx) => tx.query('SELECT id FROM recovery_promotions'))
    assert.equal(rows.rows.length, 0)
    f.chain.state.fault = 'none'
    assert.equal(await service.flow.advance(f.op.id, id), 'recorded')
    assert.equal(await service.flow.advanceNext(), false)
  } finally {
    await ctx!.close()
  }
}
