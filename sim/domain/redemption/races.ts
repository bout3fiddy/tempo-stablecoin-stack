// Redemption races under the S3 statement scheduler (S8a-2), on real
// PostgreSQL: each actor holds its own connection and the seed decides which statement runs next,
// a lock wait being seen in pg_locks, as in the claim demonstration (sim/demo.ts). One burned
// redemption ($3 of a funded $5), and two of the real workers at once:
//   - settle-settle: two scan replays settle the same receipt, then the payout worker pays;
//   - pay-pay: two payout workers pay the same settled redemption;
//   - pay-settle: a payout worker (bank payment, then acknowledgement) and a scan replay;
//   - report-credit: the operator's backing report reads while deposits are credited.
// Properties: no worker fails; the redemption ends settled with its three events, one delivery,
// one payable linked to one bank payout and one debit of its cents; the report is one snapshot:
// its totals are the sums over the sources it lists.
import { createBank } from '../../../server/payments/index.ts'
import { createReport } from '../../../server/admin/report.ts'
import { payRedemption } from '../../../server/redemption/payout.ts'
import { settleRedemption } from '../../../server/redemption/settle.ts'
import { EventLog } from '../../log.ts'
import { virtualRuntime } from '../../runtime.ts'
import { Simulator } from '../../scheduler.ts'
import { SimulatedStorage, type Cluster } from '../../storage.ts'
import { cursor, deployment, hash, redemptions } from './ledger.ts'
import { tokenUnits } from '../../../shared/units.ts'

export const raceKinds = ['settle-settle', 'pay-pay', 'pay-settle', 'report-credit'] as const
export type RaceKind = (typeof raceKinds)[number]

// MUTANTS: SQL rewrites at the simulated storage, never the app. Settlement without its operation
// lock survives 100 of 100 settle-settle seeds: the payable's row lock and its ON CONFLICT guard
// serialize concurrent settlements anyway, so it is not one of them.
const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim()
export const raceMutants = {
  /** The bank pays without locking the payable. */
  'pay-unlocked': (s: string) =>
    s === 'SELECT cents::text,alias FROM burn_payables WHERE operation_id=$1 FOR UPDATE'
      ? 'SELECT cents::text,alias FROM burn_payables WHERE operation_id=$1'
      : undefined,
  /** The payout's acknowledgement does not lock the operation. */
  'ack-unlocked': (s: string) =>
    s === 'SELECT id FROM operations WHERE id=$1 FOR NO KEY UPDATE'
      ? 'SELECT id FROM operations WHERE id=$1'
      : undefined,
  /** The backing report reads each query at its own snapshot. */
  'report-read-committed': (s: string) =>
    s === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
      ? 'SET TRANSACTION READ ONLY'
      : undefined,
} as const satisfies Record<string, (sql: string) => string | undefined>
export type RaceMutant = keyof typeof raceMutants
export const raceMutantNames = Object.keys(raceMutants) as RaceMutant[]
/** The race each mutant is aimed at. */
export const mutantRace: Record<RaceMutant, RaceKind> = {
  'pay-unlocked': 'pay-pay',
  'ack-unlocked': 'pay-settle',
  'report-read-committed': 'report-credit',
}

export interface RaceOptions {
  kind?: RaceKind
  mutant?: RaceMutant
  log?: EventLog
  database?: string
}

export interface RaceRun {
  seed: bigint
  kind: RaceKind
  hash: string
  statements: number
  lockWaits: number
  mutantApplied?: number
  violations: string[]
}

export async function runRace(
  cluster: Cluster,
  seed: bigint,
  options: RaceOptions = {},
): Promise<RaceRun> {
  const database = options.database ?? (await cluster.create())
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const runtime = virtualRuntime(sim)
  // The seed's race unless one is named: a replay of a seed is its race, mutant or not.
  const kind = options.kind ?? sim.random.workload.fork('race').pick(raceKinds)
  const mutant = options.mutant && raceMutants[options.mutant]
  let applied = 0
  const storage = new SimulatedStorage(sim, cluster, database, {
    ...(mutant && {
      rewrite: (sql: string) => {
        const out = mutant(flat(sql))

        if (out === undefined) return sql

        applied++
        return out
      },
    }),
  })
  const { db } = storage
  const violations: string[] = []

  try {
    const main = sim.spawn('main', async () => {
      const r = redemptions(db, runtime)
      const bank = createBank(db, { id: () => runtime.entropy.uuid() })
      await r.fund(500n)
      const { op, proof } = await r.redemption(300n)
      const settle = () => db.transaction((tx) => settleRedemption(tx, proof))
      const pay = () => payRedemption(db, bank, op.id)
      /** Two workers at once, each its own actor with its own connections. */
      const race = async (a: () => Promise<unknown>, b: () => Promise<unknown>) => {
        const results = await Promise.allSettled([sim.spawn('a', a), sim.spawn('b', b)])

        for (const [i, x] of results.entries())
          if (x.status === 'rejected')
            violations.push(`worker ${'ab'[i]} failed: ${(x.reason as Error).message}`)
      }

      if (kind === 'report-credit') {
        await db.transaction((tx) => cursor(tx, proof.finalizedHead))
        const report = createReport(db, deployment, async (_d, pin, accounts) => ({
          head: BigInt(pin.number),
          blockHash: pin.hash,
          lpShares: 0n,
          lpSupply: 0n,
          poolId: hash(1),
          supply: tokenUnits(0n),
          balances: new Map(accounts.map((a) => [a, tokenUnits(0n)])),
        }))
        const reads: Awaited<ReturnType<typeof report>>[] = []
        // Deposits commit one after another while the report reads: some land between its
        // queries, which one snapshot must not see.
        await race(
          async () => {
            for (let i = 0; i < 4; i++) reads.push(await report())
          },
          async () => {
            for (const cents of [200n, 100n, 50n, 25n]) await r.fund(cents)
          },
        )

        if (!reads.length) violations.push('no report read completed')

        for (const got of reads) {
          if (got.state !== 'available') violations.push(`the report is ${got.state}`)
          else {
            const sources = got.sources
            const sum = (pick: (s: (typeof sources)[number]) => bigint) =>
              sources.reduce((n, s) => n + pick(s), 0n)
            const cash = sum((s) => BigInt(s.deltaCents ?? 0))
            const funded = sum((s) => (s.funded && s.mintBlock === null ? BigInt(s.cents) : 0n))

            if (String(cash) !== got.cashCents || String(funded) !== got.fundedCents)
              violations.push(
                `the report's totals (cash ${got.cashCents}, funded ${got.fundedCents}) are not ` +
                  `its sources' (cash ${cash}, funded ${funded})`,
              )

            if (got.sourceCounts.total !== String(sources.length))
              violations.push(
                `the report counts ${got.sourceCounts.total} sources and lists ${sources.length}`,
              )
          }
        }

        return
      }

      if (kind === 'settle-settle') {
        await race(settle, settle)
        await pay()
      } else {
        await settle()
        await race(pay, kind === 'pay-pay' ? pay : settle)
      }

      const { rows } = await db.transaction((tx) =>
        tx.query(
          `SELECT o.state,
          (SELECT count(*)::int FROM finalized_events WHERE operation_id=$1) AS events,
          (SELECT count(*)::int FROM finalized_deliveries WHERE operation_id=$1) AS deliveries,
          (SELECT count(*)::int FROM burn_payables WHERE operation_id=$1) AS payables,
          (SELECT count(*)::int FROM burn_payables WHERE operation_id=$1
            AND receipt_id IS NOT NULL) AS linked,
          (SELECT count(*)::int FROM bank_movements WHERE operation_id=$1
            AND kind='redemption') AS payouts,
          (SELECT coalesce(sum(delta_cents),0)::text FROM cash_movements WHERE delta_cents<0)
            AS debited
          FROM operations o WHERE o.id=$1`,
          [op.id],
        ),
      )
      const got = rows[0]
      const want = {
        state: 'settled',
        events: 3,
        deliveries: 1,
        payables: 1,
        linked: 1,
        payouts: 1,
        debited: '-300',
      }

      if (JSON.stringify(got) !== JSON.stringify(want))
        violations.push(`the redemption ended as ${JSON.stringify(got)}`)
    })
    main.catch((error: unknown) => violations.push(`main: ${(error as Error).message}`))
    await sim.run()
  } finally {
    await storage.close()

    if (!options.database) await cluster.drop(database)
  }

  return {
    seed,
    kind,
    hash: sim.log.hash,
    statements: storage.statements,
    lockWaits: storage.waits.length,
    ...(mutant && { mutantApplied: applied }),
    violations,
  }
}

/** The exact command that replays a race (a script: the CLI's domain registry runs it too). */
export const raceReplay = (seed: bigint | string, options: { mutant?: string } = {}) =>
  `npm run sim -- --scenario redemption-race${options.mutant ? ` --mutant ${options.mutant}` : ''} ` +
  `--seed ${seed}`
