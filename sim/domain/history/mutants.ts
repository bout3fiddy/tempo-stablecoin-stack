// MUTANTS of the wallet history (server/payments/history.ts), for showing that the history
// properties fail. Nothing here reaches the app: each rewrites the history SQL as it is sent (the
// simulated storage's `rewrite` port in a service run, the same rewrite on the case connection of
// pages.database.test.ts), so the service code runs unmodified and only a test switches one on.
// Each counts the statements it changed: a run in which it changed none did not exercise it.

const rewrites = {
  /** The feed loses its owner filter: other wallets' requests join every history. */
  'owner-blind': (sql: string) =>
    sql.replace(
      "o.token=$2 AND o.owner=$3 AND o.kind<>'corporate_deposit'",
      "o.token=$2 AND o.kind<>'corporate_deposit'",
    ),
  /** The order fingerprint is a constant: a walk across a status change is never refused. */
  'no-fingerprint': (sql: string) =>
    sql.replace(
      /SELECT left\(md5\([\s\S]*\),16\) AS "order"$/,
      `SELECT '0000000000000000' AS "order"`,
    ),
  /** Logs of one block are listed oldest first while the keyset still pages newest first. */
  'log-ascending': (sql: string) =>
    sql.replace(
      'ORDER BY p.tier,p.ab DESC,p.al DESC,p.rank',
      'ORDER BY p.tier,p.ab DESC,p.al ASC,p.rank',
    ),
  /** A request with two matching legs and no exact log claims both: an ambiguous merge. */
  'claim-ambiguous': (sql: string) => sql.replace('ELSE candidates=1 END', 'ELSE true END'),
  /** A leg two requests claim links to both: one movement shown twice. */
  'claim-shared': (sql: string) => sql.replace('WHERE claims=1)', 'WHERE claims>=1)'),
  /** Movements are no longer bounded by the walk's pinned block. */
  'pin-blind': (sql: string) => sql.replaceAll('=$3 AND t.block_number<=$4::bigint', '=$3'),
  /** The request keyset includes its own cursor: the last request of a page opens the next. */
  'keyset-inclusive': (sql: string) =>
    sql.replace('>($6::int,-$7::bigint', '>=($6::int,-$7::bigint'),
} as const

export type HistoryMutant = keyof typeof rewrites
export const historyMutantNames = Object.keys(rewrites) as HistoryMutant[]

export interface Rewrite {
  (sql: string): string
  /** Statements changed so far. */
  readonly applied: number
}

/** A counting rewrite for `mutant`, or the identity when none. */
export function historyMutant(mutant?: HistoryMutant): Rewrite {
  let applied = 0
  const rewrite = (sql: string) => {
    // Only the history statements (both carry the link relation), never another query.
    if (!mutant || !sql.includes('chosen AS (')) return sql

    const changed = rewrites[mutant](sql)

    if (changed !== sql) applied++

    return changed
  }
  return Object.defineProperty(rewrite, 'applied', { get: () => applied }) as Rewrite
}
