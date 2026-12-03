// Negative control for revisionFence.verifyCommitBoundary: the older manager accepts the same
// connection shape, checks out a real backend and commits the work, but ignores the callback.
import type { PoolClient } from 'pg'
import {
  recoveryDatabase as database,
  type RecoveryIamConnection,
} from '../../server/recovery-store/database.ts'

export { requireRecovery } from '../../server/recovery-store/database.ts'

export let completed = 0

export function recoveryDatabase(target: RecoveryIamConnection) {
  const { host, port, user, ca, getAuthToken } = target
  const db = database({ host, port, user, ca, getAuthToken })
  return {
    ...db,
    async transaction<T>(work: (tx: PoolClient) => Promise<T>) {
      const result = await db.transaction(work)
      completed++
      return result
    },
  }
}
