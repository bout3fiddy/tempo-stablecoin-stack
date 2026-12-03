import type { Address, Hex } from 'viem'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { recoveryKey } from '../recovery-credential/operation.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import type { EnrollmentOrigin } from '../recovery-runtime/enrollment.ts'
import {
  account,
  inboxDigest,
  requireBridge,
  rpId,
  type PublicPins,
  type NoticeCommitment,
} from './protocol.ts'

export async function bindOriginalInbox(
  tx: Sql,
  pins: PublicPins,
  id: string,
  wallet: string,
  inbox: string,
  at: number,
) {
  requireBridge(validMailbox(inbox))
  await lock(tx, 'recovery:inbox-capacity')
  await tx.query(
    `DELETE FROM recovery_bridge.inbox WHERE bridge_id IN
    (SELECT bridge_id FROM recovery_bridge.inbox WHERE accepted_hash IS NULL
     AND expires_at<=least($1,clock_timestamp()) ORDER BY expires_at LIMIT 8)`,
    [new Date(at)],
  )
  const { rows } = await tx.query(
    `INSERT INTO recovery_bridge.inbox
    (bridge_id,generation,wallet,inbox,expires_at) SELECT $1,$2,$3::ledger.wallet_address,$4,$5
    WHERE (SELECT count(*) FROM recovery_bridge.inbox)<100000 AND
    (SELECT count(*) FROM recovery_bridge.inbox WHERE wallet=$3::ledger.wallet_address
      AND generation=$2)<8
    RETURNING bridge_id`,
    [id, pins.generation, wallet, inbox, new Date(at + 16 * 60 * 1000)],
  )
  requireBridge(rows.length === 1)
}

export function inboxWitness(db: Database, runtime: Runtime, pins: PublicPins) {

  // Only a pinned recovery peer may stage the original mail challenge before submission to SES.
  // Staging is NOT a delivery or verification. The private endpoint accepts a hash, not its token.
  async function stage(notice: NoticeCommitment, signal: AbortSignal) {
    signal.throwIfAborted()
    await db.transaction(async (tx) => {
      const { rows } = await tx.query(
        `UPDATE recovery_bridge.inbox SET operation_id=$1,proof_hash=$2
        WHERE bridge_id=$3 AND generation=$4 AND wallet=$5 AND inbox=$6 AND expires_at>$7
        AND operation_id IS NULL AND accepted_hash IS NULL RETURNING operation_id`,
        [
          notice.id,
          notice.digest,
          notice.bridgeId,
          pins.generation,
          notice.wallet,
          notice.inbox,
          new Date(runtime.clock.now()),
        ],
      )
      requireBridge(rows.length === 1)
      signal.throwIfAborted()
    })
  }

  // A deliberate same-origin holder POST supplies the matching high-entropy challenge. This only
  // records independent evidence; the recovery journal must still consume its own token itself.

  async function acceptInbox(id: string, token: string) {
    const digest = inboxDigest(id, pins.generation, token)
    await db.transaction(async (tx) => {
      const { rows } = await tx.query(
        `UPDATE recovery_bridge.inbox SET accepted_hash=proof_hash
        WHERE operation_id=$1 AND generation=$2 AND proof_hash=$3 AND expires_at>$4
        RETURNING operation_id`,
        [id, pins.generation, digest, new Date(runtime.clock.now())],
      )
      requireBridge(rows.length === 1)
    })
  }

  const enrollment: EnrollmentOrigin = async (wallet, generation, signal) => {
    requireBridge(String(generation) === pins.generation)
    signal.throwIfAborted()
    const { rows } = await db.transaction((tx) =>
      tx.query<{
        id: string
        public_key: Hex
        counter: string
        holder_id: string
        holder_key: Hex
        holder_counter: string
        signer: Address
        inbox: string
      }>(
        `SELECT c.id,c.public_key,c.counter,h.id AS holder_id,h.public_key AS holder_key,
        h.counter AS holder_counter,h.signer,i.inbox FROM recovery_bridge.inbox i
        JOIN credentials c ON c.wallet=i.wallet JOIN recovery_signers h ON h.wallet=c.wallet
        AND h.operation_id=i.operation_id::text AND h.role='H'
        WHERE c.rp_id=$1 AND i.wallet=$2 AND i.generation=$3 AND i.accepted_hash=i.proof_hash
        LIMIT 2`,
        [rpId, account(wallet), generation.toString()],
      ),
    )
    signal.throwIfAborted()

    if (!rows.length) return null

    const r = rows[0]
    requireBridge(rows.length === 1)
    requireBridge(r)
    requireBridge(validMailbox(r.inbox))
    const daily = recoveryKey(r.id, r.public_key, rpId, Number(r.counter))
    const holder = recoveryKey(r.holder_id, r.holder_key, rpId, Number(r.holder_counter))
    requireBridge(daily.address === account(wallet))
    requireBridge(holder.address === r.signer)
    return { wallet, generation, daily, holder, cosigner: pins.cosigner, inbox: r.inbox }
  }
  return { stage, acceptInbox, enrollment }
}
