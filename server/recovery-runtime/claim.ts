import type { Address } from 'viem'
import { reviewedVetoSeconds } from '../../shared/protocol/recovery-service.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Operation, Settings } from '../recovery-service/model.ts'
import { activeIntentStates } from '../recovery-service/outflow.ts'
import * as servicePacket from '../recovery-service/packet.ts'
import type { LockedUpdate } from '../relay/recovery-update.ts'
import type { RecoveryAuthority } from '../recovery-store/contract.ts'
import { recoveryDatabase, requireRecovery as check } from '../recovery-store/database.ts'
import { commitment } from '../recovery-store/contract.ts'
import { inboxDigest } from '../recovery-bridge/protocol.ts'
import type { DeliveryJournal } from './mail.ts'
import type { SigningClaim } from './signing.ts'

// KMS takes a private journal handle, not caller-provided signing terms. Re-read the committed
// claim and independently check its original enrollment. No pool or ledger credential is shared
// with an application process. A busy signer cannot queue additional database connections.
export function signingClaims(
  settings: Settings,
  clock: Runtime['clock'],
  verifyEnrollment: RecoveryAuthority['verifyEnrollment'],
) {
  const db = recoveryDatabase(settings.database ?? settings.connectionString)

  async function load(id: string, claim: string, signal: AbortSignal): Promise<SigningClaim> {
    signal.throwIfAborted()
    const op = await db.transaction(async (tx) => {
      const result = await tx.query<Operation & { wait_ms: string }>(
        `SELECT o.*,i.wait_ms FROM recovery.operation o
         JOIN recovery.intent i USING(id,wallet,generation,epoch,config)
         JOIN recovery.enrollment e USING(wallet,generation,epoch,config,chain_id)
         WHERE i.id=$1 AND i.claim=$2 AND i.generation=$3 AND i.chain_id=42431
           AND i.state='signing' AND i.delivery_hash IS NOT NULL
           AND i.not_before_ms >= i.requested_ms + i.wait_ms AND i.not_before_ms <= $4
           AND i.expires_ms > $4 AND i.earliest_ms=(o.review->>'validAfter')::bigint*1000
           AND i.expires_ms=(o.review->>'validBefore')::bigint*1000
           AND i.digest=o.review->>'digest' AND i.replacement=o.keys->'B'->>'address'
           AND i.material=o.approval AND o.source IS NOT NULL AND o.phase='notice'
           AND e.verified AND e.inbox=o.inbox AND e.holder=o.keys->'H'->>'address'
           AND e.cosigner=$5`,
        [id, claim, settings.generation, clock.now(), settings.cosigner.toLowerCase()],
      )
      const row = result.rows[0]
      check(result.rowCount === 1)
      check(row)
      check(row.review)
      const seconds = row.review.vetoSeconds
      const waitMs = reviewedVetoSeconds(seconds) * 1000
      check(seconds === undefined ? Number(row.wait_ms) >= waitMs : Number(row.wait_ms) === waitMs)
      return row
    })
    const review = op.review
    check(op.approval)
    check(review?.action === 'replace')
    check(op.keys.H)
    check(op.keys.B)

    // j27 verifies the actual WebAuthn response against the committed review and original counter.
    // A pre-j27 service module cannot authorize KMS, even for an otherwise valid journal claim.
    check('verifiedUpdate' in servicePacket)
    check(typeof servicePacket.verifiedUpdate === 'function')
    const verify: (row: Operation, pins: Settings) => Promise<LockedUpdate> =
      servicePacket.verifiedUpdate as (row: Operation, pins: Settings) => Promise<LockedUpdate>
    const work = await verify(op, settings)
    check(work.update.id === id)
    check(work.update.purpose.kind === 'replace')
    check(work.possession.intent === work.reviewed)
    check(work.possession.role === 'B')
    const signed = servicePacket.packet(op, settings)
    signed.holderSignature(op.approval)
    const proof = await verifyEnrollment(op.wallet, settings.generation, signal)
    check(proof.wallet === op.wallet)
    check(proof.inbox === op.inbox)
    check(proof.config === op.config)
    check(proof.holder === op.keys.H.address)
    check(proof.cosigner === settings.cosigner.toLowerCase())
    signal.throwIfAborted()
    return {
      owners: { a: op.wallet, h: proof.holder, c: settings.cosigner },
      grant: {
        b: op.keys.B.address as Address,
        token: settings.token,
        capUnits: settings.capUnits,
      },
      fee: {
        gas: BigInt(review.fee.gas),
        nonce: BigInt(review.fee.nonce),
        maxFeePerGas: BigInt(review.fee.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(review.fee.maxPriorityFeePerGas),
        feeToken: settings.token,
      },
      window: work.update.window,
      digest: signed.scope.digest,
      h: op.approval,
      generation: settings.generation,
    }
  }

  async function inboxNotice(id: string, inbox: string, token: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const generation = settings.generation.toString()
    const hash = commitment(`demoUSD/recovery/${generation}/inbox:${id}/${token}`)
    const { rows } = await db.transaction((tx) =>
      tx.query<{ wallet: Address; bridge_id: string }>(
        `SELECT wallet,bridge_id FROM recovery.operation WHERE id=$1 AND inbox=$2 AND inbox_hash=$3
       AND generation=$4 AND source IS NULL AND phase='verify-inbox' AND expires_ms>$5`,
        [id, inbox, hash, generation, clock.now()],
      ),
    )
    const r = rows[0]
    check(r)
    check(rows.length === 1)
    signal.throwIfAborted()
    return {
      id,
      bridgeId: r.bridge_id,
      wallet: r.wallet,
      inbox,
      digest: inboxDigest(id, generation, token),
    }
  }

  async function purpose(id: string, claim: string | null, signal: AbortSignal) {
    signal.throwIfAborted()
    const { rows } = await db.transaction((tx) =>
      tx.query<Operation>(
        `SELECT o.* FROM recovery.operation o WHERE o.id=$1 AND o.generation=$2
       AND o.inbox_verified AND o.approval IS NOT NULL AND o.final_bytes IS NULL
       AND ((o.source IS NULL AND o.phase='uncertain' AND $3::uuid IS NULL) OR
         (o.source IS NOT NULL AND o.phase='notice' AND EXISTS (SELECT FROM recovery.intent i
          WHERE i.id=o.id AND i.wallet=o.wallet AND i.generation=o.generation AND i.epoch=o.epoch
          AND i.config=o.config AND i.claim=$3 AND i.state='signing' AND i.material=o.approval
          AND i.delivery_hash IS NOT NULL AND i.not_before_ms<=$4 AND i.expires_ms>$4)))`,
        [id, settings.generation, claim, clock.now()],
      ),
    )
    const op = rows[0]
    check(op?.review)
    check(op.possession)
    check(rows.length === 1)
    await servicePacket.verifiedUpdate(op, settings)
    signal.throwIfAborted()
    return { review: op.review, keys: op.keys, possession: op.possession }
  }

  // Write-once evidence for an existing current-generation intent. A replayed or duplicate event
  // changes nothing; evidence for an unknown intent is dropped with its queue message.
  const deliveries: DeliveryJournal = {
    async record(evidence) {
      check(evidence.deliveredMs > 0)
      check(evidence.recipient === evidence.recipient.toLowerCase())
      await db.transaction((tx) =>
        tx.query(
          `INSERT INTO recovery.notice_delivery(intent_id,message_id,recipient,delivered_ms)
          SELECT $1,$2,$3,$4 WHERE EXISTS
            (SELECT FROM recovery.intent WHERE id=$1 AND generation=$5)
          ON CONFLICT DO NOTHING`,
          [
            evidence.intentId,
            evidence.messageId,
            commitment('recipient:' + evidence.recipient),
            evidence.deliveredMs,
            settings.generation,
          ],
        ),
      )
    },
    async find(intentId, inbox) {
      const { rows } = await db.transaction((tx) =>
        tx.query<{ message_id: string }>(
          `SELECT message_id FROM recovery.notice_delivery WHERE intent_id=$1 AND recipient=$2`,
          [intentId, commitment('recipient:' + inbox.toLowerCase())],
        ),
      )
      check(rows.length <= 1)
      return rows[0] ? { messageId: rows[0].message_id } : null
    },
  }

  // The outflow signer's own read of what the journal wants now (recovery-service/outflow.ts):
  // blocked exactly while this generation holds an active replacement intent for the wallet.
  async function activeIntent(wallet: Address, signal: AbortSignal) {
    signal.throwIfAborted()
    check(/^0x[0-9a-fA-F]{40}$/.test(wallet))
    const active = await db.transaction(async (tx) => {
      const { rows } = await tx.query<{ active: boolean }>(
        `SELECT EXISTS (SELECT FROM recovery.intent WHERE wallet=$1 AND generation=$2
           AND state=ANY($3::text[])) AS active`,
        [wallet.toLowerCase(), settings.generation, activeIntentStates],
      )
      check(rows.length === 1)
      check(typeof rows[0]!.active === 'boolean')
      return rows[0]!.active
    })
    signal.throwIfAborted()
    return active
  }

  return { load, inboxNotice, purpose, deliveries, activeIntent, close: db.close }
}
