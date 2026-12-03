// MUTANTS of the scanner simulations: deliberately broken scanners, settlement and migrations, to
// show that each property fails when the behaviour it states is lost. Nothing here reaches the
// public app. A SQL mutant rewrites the service's own SQL as the simulated storage sends it (and
// may alter the seed's database first); a port mutant wraps the database port the scenario hands
// a scanner. The service code runs unmodified, and only the simulation switches a mutant on. Each
// counts what it changed: a seed in which it changed nothing did not exercise it.
import type { Database } from '../../db/index.ts'

export interface ScannerMutant {
  readonly description: string
  /** DDL on the seed's database before the scenario writes (after its migrations). */
  readonly schema?: string
  /** Rewrites one statement; returns it unchanged when the mutant does not apply. */
  rewrite(sql: string): string
  /** Wraps the database port of one scanner instance (port mutants). */
  port?(db: Database): Database
  readonly applied: number
}

function counted(
  description: string,
  rewrite: (sql: string) => string | undefined,
  extra: { schema?: string; port?: (db: Database, count: () => void) => Database } = {},
): ScannerMutant {
  let applied = 0
  const count = () => void applied++
  return {
    description,
    ...(extra.schema && { schema: extra.schema }),
    ...(extra.port && { port: (db: Database) => extra.port!(db, count) }),
    get applied() {
      return applied
    },
    rewrite(sql: string) {
      const changed = rewrite(sql)

      if (changed === undefined || changed === sql) return sql

      count()
      return changed
    },
  }
}

const replaced = (pattern: RegExp, by: string) => (sql: string) =>
  pattern.test(sql) ? sql.replace(pattern, () => by) : undefined

/** The scanner's cursor read (reconcile.ts `read`), before the page and inside it. */
const cursorRead = /stream='replay-anchor'/

export const scannerMutants = {
  /** reconcile.ts: the dense position is written once and never advances. */
  'frozen-partial': () =>
    counted(
      'the dense page position never advances past its first window',
      replaced(
        new RegExp(
          String.raw`DO UPDATE SET next_tx=excluded\.next_tx,\s*` +
            String.raw`next_log=excluded\.next_log,large=excluded\.large`,
        ),
        'DO NOTHING',
      ),
    ),
  /** reconcile.ts: a partly paged block is published: the dense position moves the cursor. */
  'publish-partial': () =>
    counted(
      'a page that ends inside a block moves the activity cursor to it',
      replaced(
        /^\s*INSERT INTO scan_partial VALUES/,
        `WITH published AS (INSERT INTO scan_cursors VALUES($1,$2,'activity',$3,$4)
        ON CONFLICT(chain_id,emitter,stream) DO UPDATE SET block_number=excluded.block_number,
        block_hash=excluded.block_hash) INSERT INTO scan_partial VALUES`,
      ),
    ),
  /** reconcile.ts: a replayed legacy exception locator is never cleared. */
  'keep-exception': () =>
    counted(
      'a replayed scan exception is kept',
      replaced(/^\s*DELETE FROM scan_exceptions WHERE/, 'SELECT FROM scan_exceptions WHERE'),
    ),
  /** reconcile.ts: token activity loses its key, so a rescan inserts it again. */
  'duplicate-activity': () =>
    counted(
      'token activity is inserted again on a rescan',
      replaced(/\s*ON CONFLICT\(chain_id,token,tx_hash,log_index\)[\s\S]*$/, ''),
      { schema: 'ALTER TABLE token_activity DROP CONSTRAINT token_activity_pkey' },
    ),
  /** outbox.ts `reconcile`: the scanner reads the attempt without locking it. */
  'unlocked-reconcile': () =>
    counted(
      'the scanner settles an attempt it read without a row lock',
      replaced(/AND a\.network_hash=\$4 FOR UPDATE OF a$/, 'AND a.network_hash=$4'),
    ),
  /** outbox.ts `reconcile`: an unverified fee debit closes the attempt, releasing its nonce. */
  'release-unverified-fee': () =>
    counted(
      'a receipt whose fee is unverified releases the nonce',
      replaced(
        /^UPDATE signed_attempts SET state='stalled',lease_until=NULL,lease_owner=NULL/,
        "UPDATE signed_attempts SET state='stalled',closed_at=now(),lease_until=NULL," +
          'lease_owner=NULL',
      ),
    ),
  /** reconcile.ts: the settlement cursor ignores unverified legacy events. */
  'certify-unverified': () =>
    counted(
      'a page certifies a report cut over unverified legacy events',
      replaced(
        new RegExp(
          String.raw`AND NOT EXISTS \(SELECT FROM unverified_legacy_events\s+` +
            String.raw`WHERE chain_id=\$1::bigint AND block_number<=\$3::bigint\)`,
        ),
        'AND $1::bigint IS NOT NULL',
      ),
    ),
  /** migration 008: a 007 checkpoint over unverified legacy events stays in force. */
  'keep-007-cursors': () =>
    counted(
      "migration 008 keeps a 007 writer's checkpoints",
      replaced(/SET stream='pre-008-' \|\| stream/, 'SET stream=stream'),
    ),
  /**
   * reconcile.ts, at the database port: the page's cursor check reads the cursor this scanner
   * read before the page, not the database, so a page another scanner already committed passes.
   */
  'blind-page': () =>
    counted('the page cursor check never sees another scanner', () => undefined, {
      port: (db, count) => {
        let prior: unknown
        return {
          transaction: (work) =>
            db.transaction((tx) => {
              let paging = false
              return work({
                exec: (text) => tx.exec(text),
                query: (async (text: string, args?: unknown[]) => {
                  const key = String(args?.[0])

                  if (text.includes('pg_advisory_xact_lock') && key.startsWith('activity:'))
                    paging = true

                  if (!cursorRead.test(text)) return tx.query(text, args)

                  if (paging) {
                    count()
                    return prior
                  }

                  prior = await tx.query(text, args)
                  return prior
                }) as typeof tx.query,
              })
            }),
        }
      },
    }),
} as const

export type ScannerMutantName = keyof typeof scannerMutants
