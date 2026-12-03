import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { Pool } from 'pg'
import { migrate, postgres, type Database } from './index.ts'
import { system } from '../shared/runtime/index.ts'

export const backend = process.env.DATABASE_URL ? 'PostgreSQL pool' : 'PGlite (one connection)'

// initdb is most of the cost of `new PGlite()`. A process runs it once: the first cluster is
// checkpointed and its empty data directory copied before anyone uses it. Every later instance
// starts its own server on a private in-memory copy of that pristine directory. Only initdb
// output is shared, never a migrated or used database; a copy matches a fresh `new PGlite()`
// (settings, catalogs, roles, next OID and XID).
let pristine: Promise<Blob> | undefined

/** A new, empty PGlite cluster; equivalent to `new PGlite()` once ready. The caller closes it. */
export async function freshPGlite(): Promise<PGlite> {
  if (pristine) return PGlite.create({ loadDataDir: await pristine })

  const pg = new PGlite()
  const copy = pg.exec('CHECKPOINT').then(() => pg.dumpDataDir('none'))
  pristine = copy

  try {
    await copy
  } catch (error) {
    pristine = undefined
    await pg.close()
    throw error
  }

  return pg
}

/** Private schema per suite on the supplied database. Never drop or truncate application tables. */
export async function testDatabase(beforeMigration?: (db: Database) => Promise<void>) {
  const url = process.env.DATABASE_URL
  let db: Database
  let close: () => Promise<void>

  if (url) {
    const schema = 'test_' + randomUUID().replaceAll('-', '')
    const admin = new Pool({ connectionString: url, max: 1 })
    await admin.query(`CREATE SCHEMA ${schema}`)

    // Select the private schema per connection, as the service does with its own options,
    // instead of one extra SET LOCAL round trip in every transaction.
    const pool = new Pool({ connectionString: url, max: 8, options: `-c search_path=${schema}` })
    db = postgres(pool)
    close = async () => {
      try {
        await pool.end()
        await admin.query(`DROP SCHEMA ${schema} CASCADE`)
      } finally {
        await admin.end()
      }
    }

    // A URL `options` parameter would override ours: never migrate into a shared schema.
    try {
      const { rows } = await pool.query('SELECT current_schema() AS name')

      if (rows[0]?.name !== schema)
        throw new Error('DATABASE_URL must not override the private test search_path')
    } catch (error) {
      await close()
      throw error
    }
  } else {
    const pg = await freshPGlite()
    db = {
      transaction: (work) =>
        pg.transaction((tx) =>
          work({
            query: (text, args) => tx.query(text, args),
            exec: async (text) => {
              await tx.exec(text)
            },
          }),
        ),
    }
    close = () => pg.close()
  }

  try {
    await beforeMigration?.(db)
    await migrate(db, system.files)
  } catch (error) {
    await close()
    throw error
  }

  return { db, close }
}
