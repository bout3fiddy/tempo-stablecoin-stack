// Pre-existing, week-old replacement for the promotion journey. The two native databases import
// the same signed historical packet. This is fixture history, not evidence of live testnet use.
import assert from 'node:assert/strict'
import { AccountConfig } from 'ox/tempo'
import { Secp256k1 } from 'ox'
import { bytesToHex, keccak256, toHex } from 'viem'
import { Account } from 'viem/tempo'
import { enrollment } from '../../chain/recovery/plan.ts'
import { Random } from '../../sim/random.ts'
import { authenticator } from '../../sim/domain/authenticator.ts'
import { system } from '../../shared/runtime/index.ts'
import { pinnedSigner } from '../../server/recovery-bridge/cosigner.ts'
import { publicBindings } from '../../server/recovery-bridge/pins.ts'
import { account, rpId, site } from '../../server/recovery-bridge/protocol.ts'
import {
  recoveryKey,
  recoveryCeremonies,
  type PendingCeremony,
} from '../../server/recovery-credential/index.ts'
import { makeReview } from '../../server/recovery-service/review.ts'
import { possessionOperation } from '../../server/recovery-service/possession.ts'
import { packet, verifiedUpdate } from '../../server/recovery-service/packet.ts'
import type { Operation, ReviewPolicy, Settings } from '../../server/recovery-service/model.ts'

const party = { origin: site, rpId }

export function actor(seed: bigint) {
  const auth = authenticator(new Random(seed))
  const account = Account.fromHeadlessWebAuthn(bytesToHex(new Random(seed).bytes(32)), party)
  return { auth, account, key: recoveryKey(auth.id, auth.publicKey, rpId, 0) }
}

export async function matureSource(policy: ReviewPolicy) {
  const a = actor(401n),
    h = actor(402n),
    b = actor(403n)
  const { pins } = publicBindings(system.env)
  const settings: Settings = {
    ...pins,
    generation: 1n,
    origin: site,

    // Saved reviews retain the signer's address exactly as prepareRecovery supplied it.
    cosigner: pinnedSigner(system.env.RECOVERY_EXPECTED_SIGNER!),
    connectionString: 'postgresql://localhost/demousd_recovery',
  }
  const owners = { a: account(a.auth.wallet), h: account(h.auth.wallet), c: settings.cosigner }
  const config = AccountConfig.getCommitment(enrollment(owners).config)
  const now = system.clock.now() - 10 * 86400000
  const op: Operation = {
    id: system.entropy.uuid(),
    source: system.entropy.uuid(),
    wallet: owners.a,
    keys: { A: a.key, H: h.key, B: b.key },
    generation: '1',
    epoch: 1,
    config,
    phase: 'limited',
    inbox: 'holder@example.invalid',
    inbox_verified: true,
    expires_ms: '0',
    review: null,
    possession: null,
    approval: null,
    final_bytes: null,
    tx_hash: null,
  }
  const fee = {
    nonce: 1n,
    gas: 3000000n,
    maxFeePerGas: 3n,
    maxPriorityFeePerGas: 1n,
    feeToken: settings.token,
  }
  const review = makeReview(op, settings, fee, policy, now)
  op.review = review
  const ceremony = possessionOperation(op, settings)
  let pending: PendingCeremony | null = null
  const verify = recoveryCeremonies(
    site,
    {
      async issue(p) {
        assert.equal(pending, null)
        pending = p
        return true
      },
      async takeOnce(id, replay) {
        assert.equal(pending?.operationId, id)
        assert.equal(pending?.replayContext, replay)
        const p = pending
        pending = null
        return p
      },
    },
    { ...system, clock: { ...system.clock, now: () => now } },
  )
  const headers = new Headers({ host: rpId, origin: site })
  const { options } = await verify.begin(headers, ceremony)
  const proofJSON = JSON.stringify(b.auth.assert(options.challenge, { ...party, counter: 1 }))
  const result = await verify.finish(headers, ceremony, proofJSON)
  op.keys.B = result.credential
  op.possession = { previousCounter: 0, verifiedAtMs: now, pending: result.pending, proofJSON }
  await verifiedUpdate(op, settings)
  op.approval = await h.account.sign({ hash: review.digest })
  const signed = packet(op, settings)
  const c = await Account.fromSecp256k1(toHex(1n, { size: 32 })).sign({ hash: review.digest })
  const bytes = signed.envelope(
    signed.senderSignature(c),
    Secp256k1.sign({
      payload: signed.feePayload,
      privateKey: toHex(881n, { size: 32 }),
    }),
  )
  signed.verifyEnvelope(bytes)
  return {
    op,
    bytes,
    hash: keccak256(bytes),
    bearer: bytesToHex(system.entropy.bytes(32)),
    finalizedAt: review.validAfter + 4,
    blockHash: keccak256(keccak256(bytes)),
    review,
  }
}

export type MatureSource = Awaited<ReturnType<typeof matureSource>>
