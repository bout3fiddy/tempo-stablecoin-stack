// Start at the persisted, finalized replacement boundary. Neither DB is an application database.
// Real HTTP parser, journal, review, proof verification, sealing and identity cutover. Only
// RPC and external signer responses are local to this test; no network transaction.
import assert from 'node:assert/strict'
import { Secp256k1, Signature } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { hexToBytes, keccak256, toHex, type Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import { reserveRecoverySigner } from '../../server/identity/reserve.ts'
import { httpIntake } from '../../server/main/listener.ts'
import { promotionIdentity } from '../../server/recovery-promotion/identity.ts'
import { context } from '../../server/recovery-service/context.ts'
import { recoveryService } from '../../server/recovery-service/index.ts'
import type { Ports } from '../../server/recovery-service/model.ts'
import { verifiedUpdate } from '../../server/recovery-service/packet.ts'
import { system } from '../../shared/runtime/index.ts'
import { fixtureUrl } from '../recovery-store/world.ts'
import { fixture, type Fixture } from '../recovery-promotion-service/fixture.ts'
import { seedSource } from '../recovery-promotion-service/restart.ts'

async function seedActivation(db: Database, f: Fixture) {
  const { op, settings, intent, plan } = f
  const { ceremony, possession } = await verifiedUpdate(op, settings)
  const { transactionHash, finalizedAt, expiry } = intent.original
  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO credentials(id,public_key,rp_id,wallet,counter) VALUES($1,$2,$3,$4,0)',
      [f.a.key.id, f.a.key.publicKey, 'localhost', op.wallet],
    )
    await tx.query(
      `INSERT INTO recovery_signers(id,public_key,signer,wallet,role,counter,
      operation_id,config_commitment) VALUES($1,$2,$3,$4,'H',0,$5,$6)`,
      [f.h.key.id, f.h.key.publicKey, f.h.key.address, op.wallet, op.source, op.config],
    )
    await reserveRecoverySigner(tx, settings.origin, ceremony, possession)
    await tx.query('INSERT INTO recovery_submissions VALUES($1,$2,$3)', [
      op.id,
      op.wallet,
      transactionHash,
    ])
    await tx.query(
      `INSERT INTO recovery_activations(id,operation_id,transaction_hash,block_hash,
      block_number,config_commitment,token,cap_units,activated_at,expires_at)
      VALUES($1,$2,$3,$4,4,$5,$6,$7,to_timestamp($8),to_timestamp($9))`,
      [
        f.b.key.id,
        op.id,
        transactionHash,
        toHex(4n, { size: 32 }),
        AccountConfig.getCommitment(plan.currentConfig),
        settings.token.toLowerCase(),
        String(settings.capUnits),
        String(finalizedAt),
        String(expiry),
      ],
    )
  })
}

function peers(db: Database, f: Fixture) {
  const { settings, plan, chain } = f
  const blockHash = toHex(chain.height, { size: 32 })
  let sent: Hex | null = null
  const unused = async () => assert.fail('Unexpected replacement capability')
  const ports: Ports = {
    currentGeneration: () => settings.generation,
    reviewPolicy: async () => f.pins,
    fees: async () => f.fee,
    currentConfig: async () => AccountConfig.getCommitment(plan.currentConfig),
    verifyEnrollment: unused,
    preflight: unused,
    verifyFinal: unused,
    signClaim: unused,
    sponsorPacket: unused,
    activateLimited: unused,
    mail: unused,
    delivered: unused,
    blockHash: async () => blockHash,
    finalizedHeight: async () => ({ chainId: 42431, number: chain.height }),

    // These journeys always land or end in their window: nothing here may lapse.
    lapse: async () => null,
    receipt: async (hash) =>
      hash === chain.state.hash
        ? {
            status: 'success',
            number: chain.height,
            blockHash,
            transactionHash: hash,
          }
        : null,
    broadcast: async (bytes) => {
      assert.equal(sent, null)
      sent = keccak256(bytes)
      return sent
    },
    promotion: {
      connect: () => chain.client,
      cosign: async (ref) => {
        assert.equal(ref.source, f.op.id)
        return Signature.toDerBytes(
          Secp256k1.sign({ payload: plan.digest, privateKey: toHex(11n, { size: 32 }) }),
        )
      },
      sponsor: async (ref) => {
        assert.equal(ref.source, f.op.id)
        const payload = TxEnvelopeTempo.getFeePayerSignPayload(plan.transaction, {
          sender: f.intent.owners.a,
        })
        return Secp256k1.sign({ payload, privateKey: f.payer })
      },
      activate: promotionIdentity(db, chain.clock, settings, () => chain.client),
    },
  }

  function finalize() {
    assert.ok(sent)
    chain.state.hash = sent
    chain.state.time += 60n
    return sent
  }

  return { ports, finalize }
}

export async function promotionService(db: Database, seed: bigint) {
  const f = await fixture(db, seed)
  const operation = keccak256(f.intent.intentNonce)
  f.settings.connectionString = fixtureUrl()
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
  const { ports, finalize } = peers(db, f)
  const ctx = await context(f.settings, ports, runtime)

  try {
    await seedSource(ctx, f, operation)
    await seedActivation(db, f)
  } finally {
    await ctx.close()
  }

  const api = await recoveryService(f.settings, ports, runtime)
  let port = 0
  const intake = httpIntake({ hostname: '127.0.0.1', port: 0 }, api.fetch, (value) => {
    port = value
  })

  try {
    await intake.open()
    intake.listening!()
    assert.ok(port > 0)
  } catch (error) {
    await api.close()
    throw error
  }

  return {
    f,
    operation,
    port,
    finalize,
    advance: api.advance,
    async close() {
      try {
        await intake.close()
      } finally {
        await api.close()
      }
    },
  }
}
