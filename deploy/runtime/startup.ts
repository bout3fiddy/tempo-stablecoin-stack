import { requireThat } from '../../chain/deploy/network.ts'
import type { Database, Sql } from '../../db/index.ts'

export type StartupMode = 'start' | 'preflight'
type Check = () => void | Promise<void>

interface Gates {
  history: () => Promise<boolean>
  ledger: Check
  policy: Check
  secrets: Check
  chain: Check
  migrate: Check
  grants: Check
}

// Only constant stage names cross the process boundary, never an underlying error message.
export class Refusal extends Error {}

export async function at<T>(stage: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Refusal) throw error

    throw new Refusal(stage)
  }
}

// The migrator transaction includes the commit. Never read the sheet through that pool, in
// planning mode, or after an unsuccessful commit. Report failures do not roll back migrations.
export async function checkAdmission(
  mode: StartupMode,
  withDatabase: (
    role: 'service' | 'migrator',
    work: (db: Database) => Promise<void>,
  ) => Promise<void>,
  prepare: (tx: Sql) => Promise<void>,
  report: (db: Database) => Promise<void>,
) {
  await at('database', () => withDatabase('migrator', (db) => db.transaction(prepare)))

  if (mode === 'start') await at('backing report', () => withDatabase('service', report))
}

// Invoked under the same migration lock and transaction as the writes below. No runtime
// substitution of gates; the test seam is private to this build, not an environment switch.
export async function checkedStartup(mode: StartupMode, gates: Gates) {
  const pending = await at('migration checksum', gates.history)
  await at('ledger', gates.ledger)
  await at('public policy', gates.policy)
  await at('secrets', gates.secrets)
  await at('chain', gates.chain)

  if (mode === 'preflight') return

  requireThat(mode === 'start', 'invalid startup mode')

  if (pending) await at('migration', gates.migrate)

  await at('grants', gates.grants)
}
