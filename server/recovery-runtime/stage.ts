import { LedgerPinMismatch, LedgerUnavailable } from '../recovery-bridge/tls.ts'
import { RecoveryRefusal } from '../recovery-store/database.ts'

// Exit codes distinguish startup boundaries even with the container log driver disabled.
// Never propagate driver messages: they can contain signed packets, IAM tokens or SQL values.
// deploy/recovery/start status names these codes; keep the two tables identical.
// deployment (21) is now only a ledger answer whose public pins or frame differ; the bridge-*
// codes say where the authority's ledger exchange stopped (LedgerUnavailable in tls.ts).
const codes = {
  process: 20,
  deployment: 21,
  journal: 22,
  'commit-boundary': 23,
  'external-fence': 24,
  signer: 25,
  repair: 26,
  service: 27,
  socket: 28,
  'ledger-leaf': 29,
  'repair-assets': 30,
  'repair-database': 31,
  'repair-invariant': 32,
  'bridge-identity': 33,
  'bridge-connect': 34,
  'bridge-tls': 35,
  'bridge-response': 36,
  'bridge-refused': 37,
  'commit-boundary-token': 38,
  'commit-boundary-network': 39,
  'commit-boundary-timeout': 40,
  'commit-boundary-tls': 41,
  'commit-boundary-authentication': 42,
  'commit-boundary-database': 43,
  'commit-boundary-connect': 44,
  'commit-boundary-session': 45,
  'commit-boundary-target': 46,
  'commit-boundary-hook-sql': 47,
  'commit-boundary-hook-refused': 48,
  'commit-boundary-hook-other': 49,
  'commit-boundary-disconnected': 50,
  'commit-boundary-commit': 51,
  'commit-boundary-unwitnessed': 52,
  'commit-boundary-busy': 53,
} as const

type Stage = keyof typeof codes

// The commit-boundary probe runs one empty transaction through the installed manager. Its
// RecoveryFailure says which step stopped; work cannot fail there, so it stays the plain code.
// A refusal without a failure came from outside the manager: the probe's own check that the
// manager invoked the hook (the legacy-store negative control).
function commitBoundaryStage(error: unknown): Stage {
  if (!(error instanceof RecoveryRefusal)) return 'commit-boundary'

  if (error.failure === undefined) return 'commit-boundary-unwitnessed'

  if (error.failure === 'work') return 'commit-boundary'

  // The return type makes the typecheck refuse a RecoveryFailure without an exit code here.
  return `commit-boundary-${error.failure}`
}

class StartupFailure extends Error {
  constructor(readonly stage: Stage) {
    super('Private authority unavailable at ' + stage)
  }
}

export async function atStage<T>(stage: Stage, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof StartupFailure) throw error

    if (stage === 'deployment' && error instanceof LedgerPinMismatch) {
      throw new StartupFailure('ledger-leaf')
    }

    if (stage === 'deployment' && error instanceof LedgerUnavailable) {
      throw new StartupFailure(`bridge-${error.phase}`)
    }

    if (stage === 'commit-boundary') throw new StartupFailure(commitBoundaryStage(error))

    if (stage === 'repair' && error instanceof RecoveryRefusal) {
      const database = error.message === 'Recovery database operation did not complete'
      throw new StartupFailure(database ? 'repair-database' : 'repair-invariant')
    }

    if (stage === 'repair' && error instanceof Error && 'code' in error) {
      if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ELOOP') {
        throw new StartupFailure('repair-assets')
      }
    }

    throw new StartupFailure(stage)
  }
}

export function stopAuthority(halt: (code: number, reason: string) => never, error: unknown) {
  if (error instanceof StartupFailure) halt(codes[error.stage], error.message)

  halt(1, 'Private recovery authority unavailable')
}
