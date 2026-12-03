import { Secp256k1, Signature } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { preparePromotion, reviewPromotion } from '../../chain/recovery/promotion.ts'
import { limitedExpiry } from '../../chain/recovery/plan.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import type { Database, Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { lockWallet } from '../payments/operations.ts'
import { approvedPromotion } from '../recovery-promotion/packet.ts'
import { checkPromotionPolicy } from '../relay/recovery-update.ts'
import type { Policy } from '../relay/prepare.ts'
import { reserve } from './fee-budget.ts'
import { promotionDelivery } from './promotion-delivery.ts'
import { promotionEvidence, type PromotionEvidence } from './promotion-evidence.ts'
import { authenticatePurpose } from './purpose.ts'
import { verifySourceAnchor } from './source-anchor.ts'
import {
  account,
  data,
  height,
  requireBridge,
  type PublicPins,
} from './protocol.ts'

async function checkedSource(
  tx: Sql,
  evidence: PromotionEvidence,
  pins: PublicPins,
  policyVersion: string,
) {
  const { source, credentialId, intent } = evidence
  const { owners, grant, original, replacementWindow } = intent
  const { rows } = await tx.query(
    `SELECT p.evidence,p.settled,a.block_hash,a.block_number::text AS block_number
     FROM recovery_bridge.packet p
     JOIN recovery_activations a ON a.operation_id=p.id::text AND a.transaction_hash=p.hash
     JOIN recovery_signers b ON b.id=a.id WHERE p.id=$1 AND p.generation=$2 AND p.hash=$3
     AND p.wallet=$4 AND p.nonce_key=0 AND p.settled IS NOT NULL AND a.id=$5
     AND a.token=$6 AND a.cap_units=$7 AND a.expires_at=to_timestamp($8)
     AND b.role='B' AND b.signer=$9`,
    [
      source,
      pins.generation,
      original.transactionHash,
      owners.a,
      credentialId,
      pins.token,
      pins.capUnits,
      String(original.expiry),
      grant.b,
    ],
  )
  requireBridge(rows.length === 1)
  const row = rows[0]!

  const link = {
    settled: data(row.settled, 32),
    anchor: { hash: data(row.block_hash, 32), number: height(row.block_number) },
    transactionHash: original.transactionHash,
  }

  // Re-run the j27 possession proof from the original immutable replacement. A packet selected
  // by a recovery peer cannot introduce a different B, H, anchor, epoch, cap or policy version.
  const { update, review } = await authenticatePurpose(row.evidence, source, pins.generation)
  requireBridge(update.purpose.kind === 'replace')
  requireBridge(update.purpose.grant.b === grant.b)
  requireBridge(update.wallet.owners.a === owners.a)
  requireBridge(update.wallet.owners.h === owners.h)
  requireBridge(update.wallet.owners.c === owners.c)
  requireBridge(owners.c === pins.cosigner)
  requireBridge(review.epoch === original.epoch)
  requireBridge(update.wallet.policyVersion === policyVersion)
  requireBridge(update.sponsor === pins.sponsor)
  requireBridge(update.window.validAfter === replacementWindow.validAfter)
  requireBridge(update.window.validBefore === replacementWindow.validBefore)
  requireBridge(update.window.recoveryPeriodSeconds === replacementWindow.recoveryPeriodSeconds)
  requireBridge(original.expiry === BigInt(limitedExpiry(update.window)))
  requireBridge(grant.token === pins.token)
  requireBridge(grant.capUnits === BigInt(pins.capUnits))
  return link
}

export function promotionLedger(
  db: Database,
  client: Client,
  runtime: Runtime,
  pins: PublicPins,
  policy: Policy,
  policyVersion: string,
  feeKey: Hex,
) {
  const transport = promotionDelivery(db, client, runtime, pins, policy)

  async function sponsor(
    id: string,
    claim: string,
    sender: Hex,
    value: unknown,
    signal: AbortSignal,
  ) {
    const evidence = promotionEvidence(value)
    const { intent, proofs } = evidence
    const { owners, fee } = intent
    checkPromotionPolicy(intent, policy, policy.origin)
    requireBridge(account(fee.feeToken) === pins.token)
    requireBridge(owners.c === pins.cosigner)
    const packet = approvedPromotion(intent, policy.origin, proofs)
    const decoded = SignatureEnvelope.from(sender)
    requireBridge(decoded.type === 'configurable')
    requireBridge(decoded.signatures.length === 2)
    const approval = decoded.signatures.find((s) => s.type === 'secp256k1')
    requireBridge(approval)
    const c = SignatureEnvelope.serialize(approval)
    const signed = packet.sender(c)
    requireBridge(SignatureEnvelope.serialize(signed).toLowerCase() === sender)
    const link = await db.transaction((tx) => checkedSource(tx, evidence, pins, policyVersion))
    const head = await chainSnapshot(client, runtime.clock)
    await verifySourceAnchor(client, head.number, link)
    const plan = await reviewPromotion(client, runtime.clock, intent)
    requireBridge(await verifyOwners(client, owners.a, plan.payload, signed, head.number))
    const balance = await client.readContract({
      address: pins.token,
      abi: Abis.tip20,
      functionName: 'balanceOf',
      args: [pins.sponsor],
      blockNumber: head.number,
    })
    requireBridge((await client.getBlock({ blockNumber: head.number })).hash === head.hash)
    const json = JSON.stringify(value)
    return db.transaction(async (tx) => {
      await lockWallet(tx, owners.a)
      signal.throwIfAborted()
      const existing = await tx.query(
        `SELECT bytes, hash, evidence=$4::jsonb AS same FROM
        recovery_bridge.packet WHERE id=$1 AND claim=$2 AND generation=$3 AND settled IS NULL
        AND lapsed IS NULL`,
        [id, claim, pins.generation, json],
      )

      if (existing.rows.length) {
        const row = existing.rows[0]!
        const bytes = data(row.bytes, 1, 16384) as TxEnvelopeTempo.Serialized
        requireBridge(row.same)
        requireBridge(keccak256(bytes) === row.hash)
        packet.verify(bytes, pins.sponsor)
        const prior = TxEnvelopeTempo.deserialize(bytes)
        requireBridge(prior.signature)
        requireBridge(SignatureEnvelope.serialize(prior.signature).toLowerCase() === sender)
        requireBridge(prior.feePayerSignature)
        return Signature.toHex(prior.feePayerSignature)
      }

      const unresolved = await tx.query(
        `SELECT 1 FROM recovery_bridge.packet WHERE wallet=$1
        AND nonce_key<>0 AND settled IS NULL AND lapsed IS NULL LIMIT 1`,
        [owners.a],
      )
      requireBridge(!unresolved.rows.length)
      const day = await reserve(
        tx,
        { ...intent, wallet: { owners }, sponsor: pins.sponsor },
        policy,
        balance,
        head.number,
      )
      signal.throwIfAborted()
      const signature = Secp256k1.sign({ privateKey: feeKey, payload: packet.feePayload })
      const bytes = packet.envelope(c, signature, pins.sponsor)
      const hash = keccak256(bytes)
      const result = await tx.query(
        `INSERT INTO recovery_bridge.packet
        (id,generation,claim,wallet,nonce_key,nonce,evidence,bytes,hash,day)
        SELECT $1,$2,$3,$4,$5,0,$6,$7,$8,$9 WHERE clock_timestamp()<to_timestamp($10)
        AND floor(extract(epoch FROM clock_timestamp())/86400)=$9::integer RETURNING hash`,
        [
          id,
          pins.generation,
          claim,
          owners.a,
          String(plan.transaction.nonceKey),
          json,
          bytes,
          hash,
          day,
          intent.window.validBefore,
        ],
      )
      requireBridge(result.rows[0]?.hash === hash)
      signal.throwIfAborted()
      return Signature.toHex(signature)
    })
  }

  async function sealed(id: string, claim: string, digest: Hex, signal: AbortSignal) {
    const result = await db.transaction((tx) =>
      tx.query(
        `SELECT bytes,hash,evidence FROM
      recovery_bridge.packet WHERE id=$1 AND claim=$2 AND generation=$3 AND nonce_key<>0`,
        [id, claim, pins.generation],
      ),
    )
    signal.throwIfAborted()
    const row = result.rows[0]

    if (!row) return null

    const e = promotionEvidence(row.evidence)
    requireBridge(preparePromotion(e.intent).digest === digest)
    const bytes = data(row.bytes, 1, 16384)
    requireBridge(keccak256(bytes) === row.hash)
    approvedPromotion(e.intent, policy.origin, e.proofs).verify(bytes, pins.sponsor)
    return bytes
  }

  return { sponsor, sealed, ...transport }
}
