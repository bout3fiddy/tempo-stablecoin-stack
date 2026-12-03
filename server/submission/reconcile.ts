import { isAddressEqual, type Hex } from 'viem'
import { settlement, type FinalizedEvidence, type Outcome } from './broadcast.ts'
import type { Attempt } from './outbox.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export type AttemptKey = Pick<Attempt, 'operationId' | 'generation' | 'chainId' | 'hash'>
type Terminal = Extract<Outcome, { state: 'terminal' }>

/** Trusted indexer only. All observations refer to this one canonical finalized checkpoint.
 * `history` covers the entire validity interval; `events` checks immutable operation terms/ref
 * from deployment, including effects under other hashes. Missing ranges are never absence.
 */
export interface RetryProof extends AttemptKey {
  blockNumber: bigint
  blockHash: Hex
  finalizedTimestamp: number
  sender: Attempt['sender']
  nonceKey: bigint
  finalizedNonce: bigint
  history: 'absent' | 'only-matched-revert' | 'incomplete'
  events: 'no-operation-effect' | 'matched' | 'incomplete'
}

export type Decision =
  | Terminal
  | {
      state: 'expired' | 'retry-reverted'
      proof: RetryProof
      releaseUnits: FeeUnits
      nextGeneration: number
    }

export interface ReconciliationStore {
  // Read a committed attempt by full key, including stalled and terminal attempts.
  readAttempt(key: AttemptKey): Promise<Attempt>

  // No lease required. Lock and CAS full key + state; invalidate leases. Apply the same fee
  // ledger transition as finish, or retire the live generation and advance exactly once.
  // retry-reverted additionally requires a prior settled revert at/before proof.blockNumber.
  // A replay after commit/ack loss is a no-op, never a second release or generation advance.
  resolve(key: AttemptKey, decision: Decision): Promise<void>
}

function matches(key: AttemptKey, other: AttemptKey) {
  return (
    key.operationId === other.operationId &&
    key.generation === other.generation &&
    key.chainId === other.chainId &&
    key.hash.toLowerCase() === other.hash.toLowerCase()
  )
}

function verifyRetryProof(key: AttemptKey, a: Attempt, checked: RetryProof, reverted: boolean) {
  check(matches(key, checked), 'Insufficient retry proof')
  check(Number.isSafeInteger(checked.finalizedTimestamp), 'Insufficient retry proof')
  check(checked.finalizedTimestamp > 0, 'Insufficient retry proof')
  if (!reverted) check(checked.finalizedTimestamp >= a.validBefore, 'Insufficient retry proof')
  check(typeof checked.blockNumber === 'bigint', 'Insufficient retry proof')
  check(checked.blockNumber >= 0n, 'Insufficient retry proof')
  check(/^0x[\da-f]{64}$/i.test(checked.blockHash), 'Insufficient retry proof')
  check(isAddressEqual(checked.sender, a.sender), 'Insufficient retry proof')
  check(checked.nonceKey === a.nonceKey, 'Insufficient retry proof')
  check(
    checked.finalizedNonce === BigInt(a.nonce) + BigInt(reverted),
    'Insufficient retry proof',
  )
  if (!reverted) check(checked.history === 'absent', 'Insufficient retry proof')
  check(checked.events === 'no-operation-effect', 'Insufficient retry proof')
  check(Number.isSafeInteger(key.generation + 1), 'Insufficient retry proof')
}

/** No network send, signer, or wall-clock expiry shortcut is available to the scanner. */
export async function reconcileOne(
  store: ReconciliationStore,
  key: AttemptKey,
  checked: FinalizedEvidence | RetryProof,
) {
  const a = await store.readAttempt(key)
  check(matches(key, a), 'Reconciliation target changed')

  if ('debit' in checked) {
    const decision = settlement(a, checked)
    check(decision.state === 'terminal', 'Invalid finalized receipt evidence')
    return store.resolve(key, decision)
  }

  const reverted = checked.history === 'only-matched-revert'
  verifyRetryProof(key, a, checked, reverted)
  return store.resolve(key, {
    state: reverted ? 'retry-reverted' : 'expired',
    proof: checked,
    releaseUnits: reverted ? feeUnits(0n) : a.ceiling,
    nextGeneration: key.generation + 1,
  })
}
