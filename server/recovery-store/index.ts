import type { Runtime } from '../../shared/runtime/index.ts'
import type { RecoveryAuthority, RecoverySettings } from './contract.ts'
import { recoveryContext } from './context.ts'
import { enrollments } from './enrollment.ts'
import { notices } from './notice.ts'
import { lapsing, signing, reconciliation } from './signing.ts'

export type {
  RecoverySettings,
  RecoveryAuthority,
  Enrollment,
  IntentScope,
  IntentTerms,
  VerifiedTerms,
} from './contract.ts'
export { RecoveryRefusal, type RecoveryConnection, type RecoveryIamConnection } from './database.ts'
export { migrateRecovery } from './migrate.ts'

// The optional clock replaces the database wall clock for deterministic integration schedules.
export function recoveryStore(
  settings: RecoverySettings,
  authority: RecoveryAuthority,
  runtime: Pick<Runtime, 'entropy' | 'scheduler'>,
  clock?: () => number,
) {
  const ctx = recoveryContext(settings, authority, runtime, clock)
  return {
    ...enrollments(ctx),
    ...notices(ctx),
    ...signing(ctx),
    reconcile: reconciliation(ctx),
    lapse: lapsing(ctx),
    close: ctx.close,
  }
}

export type RecoveryStore = ReturnType<typeof recoveryStore>
