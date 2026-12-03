import type { Pool } from 'pg'
import type { Sql } from '../../db/index.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Runtime } from '../../shared/runtime/index.ts'

const key = 'demousd:service-lifetime:v1'

/** The lock the lifetime fence holds; owner upgrades and the simulator take the same key. */
export const fenceKey = key

/**
 * The service lifetime fence port: runs `work` while this instance alone holds the ledger. A
 * busy fence refuses ('ledger busy'); losing it while held ends the instance through
 * `runtime.halt`. Production holds a session advisory lock (`sessionFence`); the simulator
 * provides the same lock on a scheduled connection (sim/storage.ts), so a lost fence is a
 * simulated halt.
 */
export type Fence = <T>(work: () => Promise<T>) => Promise<T>

// Owner upgrades must not overlap a running scanner or signer, either.
export async function fenceUpgrade(tx: Sql) {
  const { rows } = await tx.query(
    'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok',
    [key],
  )
  requireThat(rows[0]?.ok === true, 'ledger busy')
}

// Dedicated backend, never returned to the pool with a lock. Losing this session is fatal:
// graceful shutdown after loss could let another process scan while a submission is in flight.
export function sessionFence(pool: Pool, runtime: Pick<Runtime, 'halt'>): Fence {
  return async (work) => {
    const lease = await pool.connect()
    const lost = () => runtime.halt(1, 'Ledger fence lost')
    lease.on('error', lost)
    lease.on('end', lost)

    try {
      const { rows } = await lease.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',
        [key],
      )
      requireThat(rows[0]?.ok === true, 'ledger busy')

      try {
        return await work()
      } finally {
        const unlocked = await lease.query(
          'SELECT pg_advisory_unlock(hashtextextended($1,0)) AS ok',
          [key],
        )
        requireThat(unlocked.rows[0]?.ok === true, 'ledger fence lost')
      }
    } finally {
      lease.off('error', lost)
      lease.off('end', lost)
      lease.release(true)
    }
  }
}

export function withFence<T>(pool: Pool, work: () => Promise<T>, runtime: Pick<Runtime, 'halt'>) {
  return sessionFence(pool, runtime)(work)
}
