import assert from 'node:assert/strict'
import { Secp256k1, Signature } from 'ox'
import { AccountConfig, SignatureEnvelope } from 'ox/tempo'
import { hexToBytes, keccak256, toHex, type Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import { promotionIdentity } from '../../server/recovery-promotion/identity.ts'
import { approvedPromotion } from '../../server/recovery-promotion/packet.ts'
import { context, type Context } from '../../server/recovery-service/context.ts'
import { recoveryService } from '../../server/recovery-service/index.ts'
import type { Ports, PromotionClaim } from '../../server/recovery-service/model.ts'
import { system } from '../../shared/runtime/index.ts'
import { fixtureUrl } from '../recovery-store/world.ts'
import { fixture, type Fixture } from './fixture.ts'
import { seedSource } from './restart.ts'

function bindings(db: Database, f: Fixture, privateDb: () => Context) {
  const canonical = toHex(f.chain.height, { size: 32 })
  let sent: Hex | null = null
  let signatures = 0
  const unused = async () => {
    throw new Error('Unexpected replacement capability')
  }

  async function locked(ref: PromotionClaim) {
    assert.equal(ref.source, f.op.id)
    assert.equal(ref.generation, f.settings.generation)
    const r = await privateDb().tx((tx) =>
      tx.query(
        `SELECT digest,b,h FROM recovery.promotion WHERE source=$1 AND id=$2 AND claim=$3
       AND phase='signing'`,
        [ref.source, ref.id, ref.claimId],
      ),
    )
    assert.deepEqual(r.rows, [{ digest: f.plan.digest, ...f.proofs }])
    return approvedPromotion(f.intent, f.settings.origin, f.proofs)
  }

  const ports: Ports = {
    currentGeneration: () => f.settings.generation,
    reviewPolicy: async () => f.pins,
    fees: async () => f.fee,
    verifyEnrollment: unused,
    preflight: unused,
    verifyFinal: unused,
    mail: unused,
    delivered: unused,
    signClaim: unused,
    sponsorPacket: unused,
    activateLimited: unused,
    currentConfig: async () => AccountConfig.getCommitment(f.plan.currentConfig),
    finalizedHeight: async () => ({ chainId: 42431, number: f.chain.height }),

    // These journeys always land or end in their window: nothing here may lapse.
    lapse: async () => null,
    blockHash: async () => canonical,
    receipt: async (hash) =>
      hash === sent
        ? { transactionHash: hash, number: f.chain.height, blockHash: canonical, status: 'success' }
        : null,
    async broadcast(bytes) {
      const r = await privateDb().tx((tx) =>
        tx.query(
          `SELECT 1 FROM recovery.promotion WHERE phase='sealed' AND source=$1 AND final_bytes=$2`,
          [f.op.id, bytes],
        ),
      )
      assert.equal(r.rowCount, 1)
      assert.equal(keccak256(bytes), f.hash)
      assert.equal(sent, null)
      sent = f.hash
      throw new Error('Promotion accepted; broadcast reply lost')
    },
    promotion: {
      connect: () => f.chain.client,
      activate: promotionIdentity(db, f.chain.clock, f.settings, () => f.chain.client),
      async cosign(ref) {
        await locked(ref)
        assert.equal(++signatures, 1)
        return Signature.toDerBytes(
          Secp256k1.sign({
            payload: f.plan.digest,
            privateKey: toHex(11n, { size: 32 }),
          }),
        )
      },
      async sponsor(ref, sender) {
        const packet = await locked(ref)
        const c = await f.c.sign({ hash: f.plan.digest })

        // Ox may preserve checksum casing from the independent review in the serialized hex.
        // Compare the signed bytes, not the spelling of the embedded wallet address.
        const expected = SignatureEnvelope.serialize(packet.sender(c))
        assert.deepEqual(hexToBytes(sender), hexToBytes(expected))
        return Secp256k1.sign({ payload: packet.feePayload, privateKey: f.payer })
      },
    },
  }
  return ports
}

export async function httpJourney(
  db: Database,
  populate: (db: Database, f: Fixture) => Promise<unknown>,
  seed: bigint,
) {
  const f = await fixture(db, seed)
  f.settings.connectionString = fixtureUrl()
  const operation = keccak256(f.intent.intentNonce)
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
    scheduler: { ...system.scheduler, every: () => ({ cancel() {} }) },
  }
  const ports = bindings(db, f, () => peer)
  const peer = await context(f.settings, ports, runtime)
  const boot = () => recoveryService(f.settings, ports, runtime)
  let service: Awaited<ReturnType<typeof boot>> | undefined
  const post = async (route: string, fields = {}, code = 200) => {
    const origin = f.settings.origin
    const response = await service!.fetch(
      new Request(`${origin}/api/recovery/promotion-${route}`, {
        method: 'POST',
        headers: { origin, host: new URL(origin).host, 'content-type': 'application/json' },
        body: JSON.stringify({ operation, ...fields }),
      }),
    )
    assert.equal(response.status, code)
    return response.json()
  }

  try {
    service = await boot()
    await seedSource(peer, f, operation)
    await populate(db, f)
    f.chain.state.time--
    await post('open', {}, 400)
    assert.deepEqual(await post('status'), { phase: 'none' })
    f.chain.state.time++
    assert.equal(await service.advance(), false)
    assert.deepEqual(await post('status'), { phase: 'none' })
    const review = await post('open')
    assert.equal(review.digest, f.plan.digest)
    assert.equal(review.possession, f.plan.possession)
    assert.equal(review.b.id, f.b.key.id)
    assert.equal(review.h.id, f.h.key.id)
    const { id } = review
    await service.close()
    service = await boot()
    assert.deepEqual(await post('status'), { phase: 'review', review })

    // A caller cannot substitute its own signing payload, even with otherwise valid proofs.
    await post('approve', { id, ...f.proofs, digest: f.plan.digest }, 400)
    await post('approve', { id, ...f.proofs, operation: f.intent.intentNonce }, 400)
    await post('approve', { id, ...f.proofs, h: f.op.approval }, 400)
    await post('approve', { id, ...f.proofs, b: f.proofs.h }, 400)
    assert.deepEqual(await post('status'), { phase: 'review', review })
    assert.deepEqual(await post('approve', { id, ...f.proofs }), { id, phase: 'pending' })
    await post('approve', { id, ...f.proofs }, 400)
    await assert.rejects(service.advance())
    await service.close()
    service = await boot()
    assert.deepEqual(await post('status'), { id, phase: 'pending' })
    f.chain.state.hash = f.hash
    f.chain.state.time += 60n
    assert.equal(await service.advance(), true)
    assert.deepEqual(await post('status'), { id, phase: 'recorded' })
    const r = await db.transaction((tx) =>
      tx.query('SELECT transaction_hash FROM recovery_promotions'),
    )
    assert.deepEqual(r.rows, [{ transaction_hash: f.hash }])
  } finally {
    await service?.close()
    await peer.close()
  }
}
