import type { PoolClient } from 'pg'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Address, Hex } from 'viem'
import { recoveryDatabase, RecoveryRefusal, requireRecovery } from './database.ts'
import {
  timestamp,
  validateScope,
  walletId,
  type IntentScope,
  type RecoveryAuthority,
  type RecoverySettings,
} from './contract.ts'

export type EnrollmentRow = {
  epoch: number
  generation: string
  chain_id: number
  config: Hex
  inbox: string
  verified: boolean
  holder: Hex
  cosigner: Hex
}
export type IntentRow = {
  wallet: Address
  epoch: number
  generation: string
  chain_id: number
  id: string
  digest: Hex
  material: Hex
  replacement: Hex
  config: Hex
  expires_ms: string
  earliest_ms: string
  not_before_ms: string | null
  state:
    | 'notice'
    | 'delivering'
    | 'waiting'
    | 'signing'
    | 'sealed'
    | 'vetoed'
    | 'expired'
    | 'superseded'
    | 'finalized'
    | 'reverted'
    | 'lapsed'
  veto_hash: Hex | null
  claim: string | null
  tx_hash: Hex | null
  final_bytes: Hex | null
  wait_ms: string
}
export const expirable = ['notice', 'delivering', 'waiting', 'signing'] as const
export const activeStates = [...expirable, 'sealed'] as const

function generationFence(
  generation: bigint,
  authority: RecoveryAuthority,
  scheduler: Runtime['scheduler'],
) {
  let reads = 0
  return async function fence(signal = scheduler.timeout(3000)) {
    if (reads >= 8) throw new RecoveryRefusal('Recovery generation source busy')

    requireRecovery(!signal.aborted)
    let expire!: () => void
    const expired = new Promise<never>((_, reject) => {
      expire = () => reject(new RecoveryRefusal())
    })
    signal.addEventListener('abort', expire, { once: true })
    reads++

    // Retain admission until the provider settles even if it ignores abort. Never share the
    // result: every decision observes the independent source again.
    const reading = async () => {
      try {
        return await authority.currentGeneration(signal)
      } finally {
        reads--
      }
    }

    try {
      const current = await Promise.race([reading(), expired])
      requireRecovery(!signal.aborted)
      requireRecovery(current === generation)
    } catch {
      throw new RecoveryRefusal('Recovery generation unavailable or changed')
    } finally {
      signal.removeEventListener('abort', expire)
    }
  }
}

export function recoveryContext(
  settings: RecoverySettings,
  authority: RecoveryAuthority,
  runtime: Pick<Runtime, 'entropy' | 'scheduler'>,
  clock?: () => number,
) {
  const { chainId, waitMs, generation } = settings
  requireRecovery(Number.isSafeInteger(chainId))
  requireRecovery(chainId > 0)
  requireRecovery(chainId <= 2147483647)
  requireRecovery(typeof generation === 'bigint')
  requireRecovery(generation > 0n)
  requireRecovery(generation <= 9223372036854775807n)
  requireRecovery(Number.isSafeInteger(waitMs))
  requireRecovery(waitMs > 0)
  requireRecovery(waitMs <= 30 * 86400000)
  const fence = generationFence(generation, authority, runtime.scheduler)
  let inFlight = 0

  async function external<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (inFlight >= 8) throw new RecoveryRefusal('Recovery authority busy')

    inFlight++

    try {

      // Preserve one I/O budget, including the two independent generation reads.
      const signal = runtime.scheduler.timeout(3000)
      await fence(signal)
      requireRecovery(!signal.aborted)
      const result = await work(signal)
      requireRecovery(!signal.aborted)
      await fence(signal)
      return result
    } catch {
      throw new RecoveryRefusal('Recovery authority unavailable or refused')
    } finally {
      inFlight--
    }
  }

  const iam = settings.database
  requireRecovery((iam === undefined) !== (settings.connectionString === undefined))
  requireRecovery(iam === undefined || typeof iam?.getAuthToken === 'function')
  const db = recoveryDatabase(
    iam === undefined
      ? settings.connectionString
      : { ...iam, getAuthToken: () => external(() => iam.getAuthToken()) },
  )

  async function now(tx: PoolClient) {
    if (clock) return timestamp(clock())

    const r = await tx.query('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text ms')
    return timestamp(Number(r.rows[0]?.ms))
  }

  function walletTransaction<T>(
    wallet: Address,
    work: (tx: PoolClient, enrollment: EnrollmentRow | undefined) => Promise<T>,
  ) {
    const key = walletId(wallet)
    return db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [key])
      await fence()
      const r = await tx.query<EnrollmentRow>('SELECT * FROM recovery.enrollment WHERE wallet=$1', [
        key,
      ])
      const result = await work(tx, r.rows[0])
      await fence()
      return result
    })
  }

  function verified(row: EnrollmentRow | undefined): EnrollmentRow {
    requireRecovery(row?.verified)
    requireRecovery(row.chain_id === chainId)
    requireRecovery(BigInt(row.generation) === generation)
    return row
  }

  function intentTransaction<T>(
    scope: IntentScope,
    states: readonly string[],
    mode: 'live' | 'reconcile',
    work: (tx: PoolClient, row: IntentRow, enrollment: EnrollmentRow) => Promise<T>,
  ) {
    validateScope(scope)
    const { wallet, id, digest, epoch } = scope
    return walletTransaction(wallet, async (tx, enrolled) => {
      const enrollment = verified(enrolled)
      const r = await tx.query<IntentRow>(
        `SELECT * FROM recovery.intent
        WHERE wallet=$1 AND id=$2 AND digest=$3 AND epoch=$4 AND chain_id=$5`,
        [walletId(wallet), id, digest, epoch, chainId],
      )
      const row = r.rows[0]
      requireRecovery(row)
      requireRecovery(states.includes(row.state))

      if (mode === 'live') {
        requireRecovery(row.generation === enrollment.generation)
        requireRecovery(epoch === enrollment.epoch)
        requireRecovery(row.config === enrollment.config)
        requireRecovery((await now(tx)) < Number(row.expires_ms))
      } else {
        requireRecovery(row.state === 'sealed')
      }

      return work(tx, row, enrollment)
    })
  }

  return {
    walletTransaction,
    intentTransaction,
    verified,
    now,
    external,
    fence,
    chainId,
    generation,
    waitMs,
    authority,
    entropy: runtime.entropy,
    close: db.close,
  }
}

export type Context = ReturnType<typeof recoveryContext>
