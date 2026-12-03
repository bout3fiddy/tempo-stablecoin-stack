import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Pool, QueryResultRow } from 'pg'
import type { Files } from '../shared/runtime/index.ts'

export interface Sql {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    args?: unknown[],
  ): Promise<{
    rows: R[]
  }>

  /** Trusted migration SQL only. May contain multiple statements. */
  exec(sql: string): Promise<void>
}

export interface Database {
  transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>
}

/** The caller owns the pool and its shutdown. One connection per whole transaction. */
export function postgres(pool: Pool): Database {
  let inFlight = 0
  return {
    async transaction(work) {
      if (inFlight >= 64) throw new Error('Database admission limit')

      inFlight++
      let client

      try {
        client = await pool.connect()
      } catch (error) {
        inFlight--
        throw error
      }

      let discard = false

      try {
        await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED;
          SET LOCAL synchronous_commit=on;
          SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'`)
        const value = await work({
          query: (text, args) => client.query(text, args),
          exec: async (text) => {
            await client.query(text)
          },
        })

        // PostgreSQL answers COMMIT with ROLLBACK if work swallowed a statement failure.
        const result = await client.query('COMMIT')

        if (result.command !== 'COMMIT') throw new Error('Transaction did not commit')

        return value
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          discard = true
        }

        throw error
      } finally {
        inFlight--
        client.release(discard)
      }
    },
  }
}

export async function lock(tx: Sql, key: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
}

export const baseMigrations = [
  '001-payments.sql',
  '002-delivery.sql',
  '003-session-credential.sql',
  '004-wallet-recovery.sql',
  '005-recovery-promotions.sql',
] as const

export async function migrate(db: Database, files: Pick<Files, 'read'>): Promise<void> {
  const migrations = baseMigrations.map((name) => {
    const path = fileURLToPath(new URL(`./migrations/${name}`, import.meta.url))
    const text = files.read(path, 524288).toString('utf8')
    return { name, text, digest: createHash('sha256').update(text).digest('hex') }
  })
  await db.transaction(async (tx) => {
    await lock(tx, 'demousd:migrations')
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)

    for (const { name, text, digest } of migrations) {
      const { rows } = await tx.query('SELECT sha256 FROM schema_migrations WHERE name=$1', [name])

      if (rows[0]) {
        if (rows[0].sha256 !== digest) throw new Error('Migration checksum mismatch')

        continue
      }

      await tx.exec(text)
      await tx.query('INSERT INTO schema_migrations(name,sha256) VALUES ($1,$2)', [name, digest])
    }
  })
}
