// From the repository root, run sh server/recovery-store/migrate.sh with RECOVERY_DATABASE_URL.
import { fileURLToPath } from 'node:url'
import type { Files } from '../../shared/runtime/index.ts'
import { recoveryDatabase, requireRecovery, type RecoveryConnection } from './database.ts'

export async function migrateRecovery(target: RecoveryConnection, files: Files) {
  const path = fileURLToPath(new URL('./001-journal.sql', import.meta.url))
  const sql = files.read(path, 64 * 1024).toString('utf8')
  const db = recoveryDatabase(target)

  try {
    await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('recovery-migration', 0))")
      const inventory = await tx.query(`SELECT EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE n.nspname NOT IN ('recovery', 'information_schema')
          AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f','S')
      ) AS unrelated, to_regnamespace('recovery') IS NOT NULL AS installed`)
      const state = inventory.rows[0]
      requireRecovery(state)
      requireRecovery(state.unrelated === false)

      if (state.installed) {
        const version = await tx.query('SELECT version FROM recovery.version')
        requireRecovery(version.rows.length === 1)
        requireRecovery(version.rows[0]?.version === 1)
      } else {

        // Only the standalone loopback store bootstraps an empty journal here. In production
        // the operator creates the schema, cursor at zero and revision triggers together before
        // service startup. Never initialize or repair a missing production cursor on this path.
        requireRecovery(typeof target === 'string')
        await tx.query(sql)
      }

      // Lapse (intent-lapse.sql) is schema only. The operator installs it in production
      // (init.sql); only the loopback store reads and applies it here, and production refuses
      // to run without it.
      const lapsed = await tx.query(`SELECT EXISTS (SELECT FROM pg_constraint
        WHERE conname='intent_lapse_state' AND conrelid='recovery.intent'::regclass) AS installed`)

      if (lapsed.rows[0]?.installed !== true) {
        requireRecovery(typeof target === 'string')
        const lapse = fileURLToPath(new URL('./intent-lapse.sql', import.meta.url))
        await tx.query(files.read(lapse, 16 * 1024).toString('utf8'))
      }

      // The veto receipt (intent-veto.sql) is installed the same way, after the lapse step.
      const receipt = await tx.query(`SELECT EXISTS (SELECT FROM pg_constraint
        WHERE conname='intent_veto_receipt' AND conrelid='recovery.intent'::regclass) AS installed`)

      if (receipt.rows[0]?.installed !== true) {
        requireRecovery(typeof target === 'string')
        const veto = fileURLToPath(new URL('./intent-veto.sql', import.meta.url))
        await tx.query(files.read(veto, 16 * 1024).toString('utf8'))
      }
    })
  } finally {
    await db.close()
  }
}
