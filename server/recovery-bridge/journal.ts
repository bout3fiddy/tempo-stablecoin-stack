import { createHash } from 'node:crypto'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import type { Database, Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { lockWallet } from '../payments/operations.ts'
import { reserveRecoverySigner } from '../identity/reserve.ts'
import type { Policy } from '../relay/prepare.ts'
import { recoverySponsor, type UpdateApprovals } from '../relay/recovery-update.ts'
import { reserve, settle } from './fee-budget.ts'
import { releaseReservation } from './lapse.ts'
import { promotionLedger } from './promotion-ledger.ts'
import { recoveryDelivery, type RecoveryQueue } from '../submission/recovery.ts'
import { authenticatePurpose, readReview } from './purpose.ts'
import { account, data, requireBridge, type PublicPins } from './protocol.ts'
import { encodeMessage } from './tls.ts'
import { publicPolicy } from './policy.ts'

async function attempt(tx: Sql, id: string) {
  const { rows } = await tx.query(
    `SELECT evidence->'review' AS review,bytes,hash,generation,
    claim,wallet,nonce,sends,settled,lapsed,day FROM recovery_bridge.packet WHERE id=$1`,
    [id],
  )
  const r = rows[0]

  if (!r) return null

  const { update, reviewed } = readReview(r.review)
  const bytes = data(r.bytes, 1, 16384)
  const hash = data(r.hash, 32)
  requireBridge(update.id === id)
  requireBridge(r.wallet === update.wallet.owners.a)
  requireBridge(keccak256(bytes) === hash)
  requireBridge(String(update.fee.nonce) === r.nonce)
  requireBridge(r.generation === r.review.generation)
  return {
    saved: { update, reviewed, bytes, hash },
    resolved: r.settled !== null || r.lapsed !== null,
    generation: r.generation,
    claim: r.claim,
    day: Number(r.day),
    sends: Number(r.sends),
  }
}

export function purposeJournal(
  db: Database,
  client: Client,
  runtime: Runtime,
  pins: PublicPins,
  policy: Policy,
  feeKey: Hex,
) {
  const policyVersion = createHash('sha256')
    .update(encodeMessage(publicPolicy(policy)))
    .digest('hex')
  const queue: RecoveryQueue = {
    read: (id) =>
      db.transaction(async (tx) => {
        const a = await attempt(tx, id)
        requireBridge(a)
        requireBridge(a.generation === pins.generation)
        return a.resolved ? null : a.saved
      }),
    claimSend: (id, hash, limit) =>
      db.transaction(async (tx) => {
        const r = await tx.query(
          `UPDATE recovery_bridge.packet SET sends=sends+1 WHERE id=$1
        AND hash=$2 AND generation=$3 AND sends<$4 AND settled IS NULL AND lapsed IS NULL
        AND clock_timestamp()<
        to_timestamp((evidence->'review'->>'validBefore')::bigint) RETURNING id`,
          [id, hash, pins.generation, limit],
        )
        return r.rows.length === 1
      }),
    settleOnce: (id, hash, proof) =>
      db.transaction(async (tx) => {
        const a = await attempt(tx, id)
        requireBridge(a)
        requireBridge(a.saved.hash === hash)
        requireBridge(a.generation === pins.generation)
        const u = a.saved.update
        const owner = u.wallet.owners.a
        await lockWallet(tx, owner)
        const done = await tx.query(
          `UPDATE recovery_bridge.packet SET settled=$3 WHERE id=$1
        AND hash=$2 AND settled IS NULL AND lapsed IS NULL RETURNING id`,
          [id, hash, proof.blockHash],
        )

        if (!done.rows.length) return

        await settle(tx, u, a.day, proof)

        // A finalized revert, checked against the unchanged config, can never take effect: like
        // a lapse it releases the signer and submission rows this packet reserved.
        if (proof.status === 'reverted') {
          await releaseReservation(tx, id, owner, hash, proof)
        }
      }),
  }
  const deliver = recoveryDelivery(client, runtime.clock, queue, {
    ...pins,
    policyVersion,
  })

  async function seal(
    id: string,
    claim: string | null,
    sender: Hex,
    approval: UpdateApprovals,
    evidence: unknown,
    signal: AbortSignal,
    arm: (tx: Sql) => Promise<void>,
  ) {
    const work = await authenticatePurpose(evidence, id, pins.generation)
    const { update: u, review } = work
    const wallet = u.wallet.owners.a
    requireBridge(u.purpose.kind === (claim === null ? 'enroll' : 'replace'))
    requireBridge(u.sponsor === pins.sponsor)
    requireBridge(u.fee.feeToken === pins.token)
    requireBridge(u.wallet.owners.c === pins.cosigner)
    requireBridge(u.wallet.policyVersion === policyVersion)
    requireBridge(review.quoteSeconds === policy.quoteSeconds)
    requireBridge(review.minSigningSeconds === policy.minSigningSeconds)
    const head = await chainSnapshot(client, runtime.clock)
    const balance = await client.readContract({
      address: pins.token,
      abi: Abis.tip20,
      functionName: 'balanceOf',
      args: [pins.sponsor],
      blockNumber: head.number,
    })
    return db.transaction(async (tx) => {
      await lockWallet(tx, wallet)
      const existing = await attempt(tx, id)

      if (existing) {
        requireBridge(existing.saved.reviewed === work.reviewed)
        requireBridge(existing.claim === claim)
        requireBridge(existing.generation === pins.generation)
        requireBridge(!existing.resolved)
        const same = await tx.query(
          `SELECT id FROM recovery_bridge.packet
          WHERE id=$1 AND evidence=$2::jsonb`,
          [id, JSON.stringify(evidence)],
        )
        requireBridge(same.rows.length === 1)
        requireSender(existing.saved.bytes, sender)
        return existing.saved.bytes
      }

      const prior = await tx.query(
        `SELECT 1 FROM recovery_bridge.inbox i WHERE i.generation=$1
        AND i.wallet=$2 AND i.proof_hash=i.accepted_hash AND (i.operation_id::text=$3 OR
        ($4 AND EXISTS (SELECT FROM recovery_signers h WHERE h.wallet=i.wallet AND h.role='H'
        AND h.operation_id=i.operation_id::text AND h.signer=$5))) LIMIT 2`,
        [pins.generation, wallet, id, claim !== null, u.wallet.owners.h],
      )
      requireBridge(prior.rows.length === 1)

      // All packet inserts hold this wallet lock until COMMIT. The unique index also survives
      // process death. Refuse a different operation already occupying this nonce before signing.
      const lane = await tx.query(
        `SELECT id FROM recovery_bridge.packet WHERE wallet=$1
        AND nonce_key=0 AND nonce=$2 AND lapsed IS NULL`,
        [wallet, String(u.fee.nonce)],
      )
      requireBridge(lane.rows.length === 0)
      await reserveRecoverySigner(tx, policy.origin, work.ceremony, work.possession)
      const day = await reserve(tx, u, policy, balance, head.number)
      const pinsForSigning = {
        sponsor: pins.sponsor,
        cap: BigInt(pins.capUnits),
        policyVersion,
        async wallet(owner: typeof wallet) {
          const { rows } = await tx.query(
            `SELECT c.wallet,h.signer FROM credentials c
            JOIN recovery_signers h USING(wallet) WHERE h.role='H' AND c.wallet=$1`,
            [owner],
          )
          requireBridge(rows.length === 1)
          requireBridge(rows[0])
          return {
            owners: { a: account(rows[0].wallet), h: account(rows[0].signer), c: pins.cosigner },
            policyVersion,
          }
        },
      }
      const sign = recoverySponsor(client, runtime.clock, policy, pinsForSigning, feeKey, {
        async bindOnce(lockedId, build) {
          requireBridge(lockedId === id)
          signal.throwIfAborted()
          const final = await build(work)
          requireBridge(keccak256(final.bytes) === final.hash)
          requireSender(final.bytes, sender)
          signal.throwIfAborted()
          const saved = await tx.query(
            `INSERT INTO recovery_bridge.packet
            (id,generation,claim,wallet,nonce,evidence,bytes,hash,day)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE clock_timestamp()<to_timestamp($10)
            AND floor(extract(epoch FROM clock_timestamp())/86400)=$9::integer RETURNING hash`,
            [
              id,
              pins.generation,
              claim,
              wallet,
              String(u.fee.nonce),
              JSON.stringify(evidence),
              final.bytes,
              final.hash,
              day,
              u.window.validBefore,
            ],
          )
          requireBridge(saved.rows[0]?.hash === final.hash)

          if (claim !== null) await arm(tx)

          signal.throwIfAborted()
          return final.hash
        },
      })
      const hash = await sign(id, approval)
      const saved = await attempt(tx, id)
      requireBridge(saved)
      requireBridge(saved.saved.hash === hash)
      return saved.saved.bytes
    })
  }

  const promotion = promotionLedger(
    db,
    client,
    runtime,
    pins,
    policy,
    policyVersion,
    feeKey,
  )
  return {
    attempt,
    seal,
    promotion,
    policyVersion,
    async ready(signal: AbortSignal) {
      await db.transaction((tx) =>
        tx.query('SELECT id,nonce_key FROM recovery_bridge.packet LIMIT 0'),
      )
      signal.throwIfAborted()
    },
    async deliver(hash: Hex, signal: AbortSignal) {
      const { rows } = await db.transaction((tx) =>
        tx.query(
          `SELECT id,nonce_key FROM recovery_bridge.packet
        WHERE hash=$1 AND generation=$2`,
          [hash, pins.generation],
        ),
      )
      requireBridge(rows[0])
      requireBridge(rows.length === 1)
      signal.throwIfAborted()

      if (rows[0].nonce_key !== '0') await promotion.deliver(hash, signal)
      else await deliver(rows[0].id)

      const result = await db.transaction((tx) =>
        tx.query(
          `SELECT settled FROM recovery_bridge.packet
        WHERE hash=$1 AND generation=$2`,
          [hash, pins.generation],
        ),
      )
      signal.throwIfAborted()
      requireBridge(result.rows.length === 1)
      const block = result.rows[0]!.settled
      return block === null ? null : data(block, 32)
    },
  }
}

export function requireSender(bytes: Hex, sender: Hex) {
  const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
  requireBridge(tx.signature)
  requireBridge(SignatureEnvelope.serialize(tx.signature).toLowerCase() === sender)
  requireBridge(tx.feePayerSignature)
  return tx.feePayerSignature
}

export type PurposeJournal = ReturnType<typeof purposeJournal>
