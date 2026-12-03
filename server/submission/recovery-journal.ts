import { keccak256, type Address, type Hex } from 'viem'
import type { Database, Sql } from '../../db/index.ts'
import { lockWallet } from '../payments/operations.ts'
import { requirePolicy } from '../relay/prepare.ts'
import type { LockedUpdate, RecoveryBinding } from '../relay/recovery-update.ts'
import { recoverySendLimit, type RecoveryQueue, type SavedUpdate } from './recovery.ts'

type Evidence = Parameters<RecoveryQueue['settleOnce']>[2]

// Storage hooks for the authoritative recovery journal. Never encode an ownership change as a
// payment. The journal owns its schema, purpose admission, immutable review and fee accounting.
// Each hook must use the supplied SQL transaction (no RPC or independent commits).
export interface RecoveryRows {
  wallet(tx: Sql, id: string): Promise<Address>
  pending(tx: Sql, id: string): Promise<LockedUpdate | null>

  // Includes closed attempts. There is no retry with a new signature or a reused sender nonce.
  boundNonce(tx: Sql, account: Address, nonce: bigint): Promise<boolean>
  insert(tx: Sql, saved: SavedUpdate): Promise<void>

  // Check capacity, reserve the ceiling and consume the approval if current on the DB clock.
  consume(tx: Sql, work: LockedUpdate): Promise<boolean>
  attempt(
    tx: Sql,
    id: string,
  ): Promise<{
    saved: SavedUpdate
    sends: number
    resolved: boolean
  } | null>

  // These writes include a DB-clock expiry fence on spendSend, and the one-time fee ledger
  // transition on settle. Only settle may release the reservation or change the wallet phase.
  spendSend(tx: Sql, id: string, hash: Hex, previous: number): Promise<boolean>
  settle(tx: Sql, id: string, hash: Hex, evidence: Evidence): Promise<void>
}

export function recoveryOutbox(db: Database, rows: RecoveryRows): RecoveryBinding & RecoveryQueue {
  function locked<T>(id: string, f: (tx: Sql, account: Address) => Promise<T>) {
    requirePolicy(/^[\w:.-]{1,128}$/.test(id), 'Invalid recovery operation ID')
    return db.transaction(async (tx) => {
      const account = (await rows.wallet(tx, id)).toLowerCase() as Address
      await lockWallet(tx, account)
      return f(tx, account)
    })
  }

  return {
    bindOnce(id, build) {
      return locked(id, async (tx, account) => {
        const work = await rows.pending(tx, id)
        requirePolicy(
          work && work.update.id === id && work.update.wallet.owners.a.toLowerCase() === account,
          'Recovery operation no longer pending',
        )
        requirePolicy(
          !(await rows.attempt(tx, id)) &&
            !(await rows.boundNonce(tx, account, work.update.fee.nonce)),
          'Recovery nonce already bound',
        )

        // No bytes leave this transaction on a failed commit. A lost commit acknowledgement
        // is resolved only by reading the saved hash; retries never invoke the signer again.
        const { bytes, hash } = await build(work)
        requirePolicy(
          bytes.startsWith('0x76') && bytes.length <= 32770 && keccak256(bytes) === hash,
          'Invalid recovery binding',
        )
        requirePolicy(
          await rows.consume(tx, work),
          'Recovery approval expired or budget unavailable',
        )
        await rows.insert(tx, { update: work.update, reviewed: work.reviewed, bytes, hash })
        return hash
      })
    },
    read(id) {
      return db.transaction(async (tx) => {
        const a = await rows.attempt(tx, id)
        return a && !a.resolved ? a.saved : null
      })
    },
    claimSend(id, hash, limit) {
      return locked(id, async (tx) => {
        const a = await rows.attempt(tx, id)
        requirePolicy(
          a &&
            a.saved.hash === hash &&
            Number.isSafeInteger(a.sends) &&
            a.sends >= 0 &&
            a.sends <= recoverySendLimit &&
            limit === recoverySendLimit,
          'Invalid recovery send claim',
        )

        if (a.resolved || a.sends === recoverySendLimit) return false

        return rows.spendSend(tx, id, hash, a.sends)
      })
    },
    settleOnce(id, hash, evidence) {
      return locked(id, async (tx) => {
        const a = await rows.attempt(tx, id)
        requirePolicy(a && a.saved.hash === hash, 'Recovery settlement hash mismatch')

        if (!a.resolved) await rows.settle(tx, id, hash, evidence)
      })
    },
  }
}
