// MUTANTS: deliberately broken services, for showing that the S6 checkers fail (criterion C6).
// Nothing here reaches the public app. Each mutant rewrites the service's own SQL as the simulated
// storage sends it (SimulatedStorage `rewrite`, the port the simulator controls), and may alter
// the seed's own database before the run, so the service code runs unmodified and only this
// simulation can switch a mutant on. Every mutant counts the statements it rewrote: a seed in
// which it rewrote none did not exercise it.
import type { Address } from 'viem'

export interface ServiceMutant {
  /** What the broken service does. */
  readonly description: string
  /** DDL run on the seed's database before the service starts. */
  readonly schema?: string
  /** Rewrites one statement; returns it unchanged when the mutant does not apply. */
  rewrite(sql: string): string
  /** Statements rewritten so far. */
  readonly applied: number
}

/** Where the redirected-mint mutant sends user deposits: no actor, no system account. */
export const mutantSink = '0x00000000000000000000000000000000005e7c0d' as Address

// operations.ts: the idempotency lookup of create().
const lookup = 'o.kind=$2 AND o.request_key=$3'

// issuance.ts: the claim and the bind, the only statements that load a mint's recipient.
const claimColumns = 'SELECT o.id,o.reference,o.recipient,o.units,j.failures'
const bindColumns = 'SELECT o.reference,o.recipient,o.units FROM mint_jobs'
const redirected = `CASE WHEN o.kind='deposit' THEN '${mutantSink}' ELSE o.recipient END AS recipient`

function counted(
  description: string,
  rewrite: (sql: string) => string | undefined,
  schema?: string,
): ServiceMutant {
  let applied = 0
  return {
    description,
    ...(schema && { schema }),
    get applied() {
      return applied
    },
    rewrite(sql: string) {
      const changed = rewrite(sql)

      if (changed === undefined || changed === sql) return sql

      applied++
      return changed
    },
  }
}

export const serviceMutants = {
  /**
   * Duplicate credit: the deposit handler's idempotency lookup never finds the original, and the
   * schema has lost its (owner, kind, request_key) backstop, so a retry with the same
   * Idempotency-Key opens a second funded deposit: a second bank credit and a second mint for
   * one instruction. Transfers, redemptions and the corporate seed keep their idempotency.
   */
  'duplicate-credit': () =>
    counted(
      'a same-key deposit retry opens a second funded deposit',
      (sql) =>
        sql.includes(lookup) ? sql.replace(lookup, `${lookup} AND o.kind<>'deposit'`) : undefined,
      'ALTER TABLE operations DROP CONSTRAINT operations_owner_kind_request_key_key',
    ),
  /**
   * Redirected mint: the issuer loads every user deposit's recipient as the mutant sink, so it
   * signs mint(ref, sink, units) instead of minting to the operation's owner.
   */
  'redirected-mint': () =>
    counted('the issuer mints user deposits to an address the operation does not name', (sql) =>
      sql.includes(claimColumns)
        ? sql.replace(claimColumns, `SELECT o.id,o.reference,${redirected},o.units,j.failures`)
        : sql.includes(bindColumns)
          ? sql.replace(bindColumns, `SELECT o.reference,${redirected},o.units FROM mint_jobs`)
          : undefined,
    ),
} as const

export type MutantName = keyof typeof serviceMutants
export const mutantNames = Object.keys(serviceMutants) as MutantName[]
