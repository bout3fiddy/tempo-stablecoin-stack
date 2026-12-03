// Seeded faults (S5; criterion C5). One `faults` stream of the seed
// drives every fault, BUGGIFY-style: each fault point sits at a seam, is enabled or not for the
// whole run, and fires with a probability drawn for the run. Each point draws its opportunities
// from its own child of the faults stream, so enabling one point (or a whole class) never shifts
// what another point does, and a mutant run differs from its real run only where the mutant acts.
// After the fault phase the plan heals: every point stops firing, the chain's own faults stop,
// the host clock returns to true time and slow I/O ends; the run then continues to quiescence.
//
// The catalogue below is the whole set. Injection points:
//   - crash: Simulator.inject (any step), the Hooks (server/main/ports.ts) after a deposit's
//     credit, after a mint is bound and inside settlement, the bank's afterPayoutCommit, and the
//     reply of a mint or spend broadcast (sim/faulted.ts provider);
//   - database: StorageFaults (sim/storage.ts), every injected fault real to PostgreSQL;
//   - chain: the simulated chain's own knobs (sim/chain/chain.ts Faults), fed from this stream;
//   - clock: the host wall clock of the service processes (sim/process.ts HostClock), and slow
//     statements, requests and timer races.
// Disk durability is the crash class's other property: payment state lives only in PostgreSQL,
// so a process death loses exactly the transactions that had not committed (sim/process.ts).
import type { Faults as ChainFaults } from './chain/chain.ts'
import type { Random } from './random.ts'
import type { Simulator } from './scheduler.ts'

export const faultClasses = ['crash', 'database', 'chain', 'clock'] as const
export type FaultClass = (typeof faultClasses)[number]

export interface FaultPoint {
  class: FaultClass
  /** Where the fault is injected. */
  at: string
  /** What happens when it fires. */
  does: string
  /** The opportunity a probability applies to. */
  per: string
  /** Per-run probability, drawn uniformly from this range when the point is enabled. */
  range: readonly [number, number]
}

export const catalogue = {
  'crash.step': {
    class: 'crash',
    at: 'Simulator.inject, before any scheduler step',
    does: 'the live service process dies; restarts after a virtual delay',
    per: 'step',
    range: [0.0002, 0.002],
  },
  'crash.afterFinalityBeforeSettlement': {
    class: 'crash',
    at: 'Hooks.afterFinalityBeforeSettlement (server/storage/receipts.ts), inside the mint tx',
    does: 'dies with the settlement transaction open: PostgreSQL rolls it back',
    per: 'hook call',
    range: [0.5, 0.95],
  },
  'crash.afterPayoutCommit': {
    class: 'crash',
    at: 'bank afterPayoutCommit (server/payments/bank.ts), after the payout commits',
    does: 'dies before the payout reply reaches the payout worker',
    per: 'hook call',
    range: [0.5, 0.95],
  },
  'crash.mintReply': {
    class: 'crash',
    at: 'reply to an issuer broadcast (eth_sendRawTransaction[Sync])',
    does: 'the mint reached the node; the process dies before the reply',
    per: 'mint broadcast',
    range: [0.3, 0.8],
  },
  'crash.spendReply': {
    class: 'crash',
    at: 'reply to a sponsored transfer or redemption broadcast',
    does: 'the spend is submitted; the process dies before acknowledging it',
    per: 'spend broadcast',
    range: [0.3, 0.8],
  },
  'db.connectionLoss': {
    class: 'database',
    at: 'StorageFaults.send: before a statement reaches its backend',
    does: 'pg_terminate_backend; the open transaction rolls back, the driver errors',
    per: 'statement',
    range: [0.002, 0.02],
  },
  'db.statementTimeout': {
    class: 'database',
    at: 'StorageFaults.send: in place of a statement',
    does: 'the statement fails with SQLSTATE 57014, aborting its transaction',
    per: 'statement',
    range: [0.002, 0.02],
  },
  'db.lockTimeout': {
    class: 'database',
    at: 'StorageFaults.lockTimeoutMs: when a statement starts a lock wait',
    does: 'lock_timeout fires within 0-1000 virtual ms (pg_cancel_backend, 55P03)',
    per: 'lock wait',
    range: [0.2, 0.8],
  },
  'db.commitAckLost': {
    class: 'database',
    at: 'StorageFaults.commitAck: after a COMMIT succeeds',
    does: 'the backend is terminated before the reply: committed, but the client errors',
    per: 'commit',
    range: [0.01, 0.08],
  },
  'db.fenceLoss': {
    class: 'database',
    at: 'Simulator.inject: terminates the lifetime fence session',
    does: 'the fence halts the process (runtime.halt), which then restarts',
    per: 'step',
    range: [0.0001, 0.0005],
  },
  'chain.rpcError': {
    class: 'chain',
    at: 'simulated chain: a request',
    does: 'fails before the node (half) or loses its answer after it (half)',
    per: 'RPC',
    range: [0.01, 0.1],
  },
  'chain.slow': {
    class: 'chain',
    at: 'simulated chain: an answer',
    does: 'delayed by up to 3 virtual seconds',
    per: 'RPC',
    range: [0.05, 0.3],
  },
  'chain.drop': {
    class: 'chain',
    at: 'simulated chain: mempool admission',
    does: 'the transaction is silently dropped',
    per: 'admission',
    range: [0.05, 0.3],
  },
  'chain.duplicate': {
    class: 'chain',
    at: 'simulated chain: mempool admission',
    does: 'the submission is gossiped to the mempool again later',
    per: 'admission',
    range: [0.05, 0.3],
  },
  'chain.reorder': {
    class: 'chain',
    at: 'simulated chain: block production',
    does: 'eligible mempool transactions are taken in shuffled order',
    per: 'block',
    range: [0.1, 0.5],
  },
  'chain.ambiguousSync': {
    class: 'chain',
    at: 'simulated chain: eth_sendRawTransactionSync',
    does: 'times out whether or not the transaction is included',
    per: 'sync send',
    range: [0.1, 0.5],
  },
  'chain.redeliver': {
    class: 'chain',
    at: 'simulated chain: Sync resubmission of an included transaction',
    does: 're-delivers the stored receipt',
    per: 'resubmission',
    range: [0.2, 0.8],
  },
  'chain.finalityStall': {
    class: 'chain',
    at: 'simulated chain: block production',
    does: 'finality does not advance at this block',
    per: 'block',
    range: [0.5, 0.95],
  },
  'clock.jump': {
    class: 'clock',
    at: 'Simulator.inject: the service host wall clock (sim/process.ts HostClock)',
    does: 'steps to a new skew within 10 min of true time; monotonic time never moves back',
    per: 'step',
    range: [0.002, 0.008],
  },
  'clock.slowStatement': {
    class: 'clock',
    at: 'StorageFaults.latencyMs: before a statement may be sent',
    does: 'held back 1-500 virtual ms (slow I/O)',
    per: 'statement',
    range: [0.02, 0.2],
  },
  'clock.slowRequest': {
    class: 'clock',
    at: 'browser-service network, each direction',
    does: 'delivered 1-2000 virtual ms late (slow I/O)',
    per: 'request or response',
    range: [0.05, 0.3],
  },
  'clock.timerRace': {
    class: 'clock',
    at: 'Simulator.timerRace',
    does: 'the next timer may fire before ready I/O completions (I/O slower than time)',
    per: 'step',
    range: [0.05, 0.3],
  },

  // Appended, not grouped with the crash points above: the plan draws every point in catalogue
  // order, so a point added at the end leaves every earlier point's draws, and so every pinned
  // witness and regression seed, unchanged.
  'crash.afterCreditBeforeJob': {
    class: 'crash',
    at: 'Hooks.afterCreditBeforeJob (server/payments/operations.ts), inside the deposit tx',
    does: 'dies after the bank credit, before the mint job: PostgreSQL rolls back both',
    per: 'hook call',
    range: [0.3, 0.8],
  },
  'crash.afterBindBeforeSubmit': {
    class: 'crash',
    at: 'Hooks.afterBindBeforeSubmit (server/workers/issuance.ts), after the mint is bound',
    does: 'dies with the signed mint stored but never sent: a restart must send those bytes',
    per: 'hook call',
    range: [0.3, 0.8],
  },
} as const satisfies Record<string, FaultPoint>

export type PointName = keyof typeof catalogue
export const pointNames = Object.keys(catalogue) as PointName[]

/**
 * Deliberately broken services, one per fault class, each a one-line edit of production code
 * applied at a port: a statement rewrite (the storage `rewrite` hook), an RPC rewrite (the
 * service's chain transport), the service runtime's clock, or the database adapter. Each is
 * caught by a property with its class's faults on, and the real code passes the same seeds.
 */
export const faultMutants = {
  'payout-blind-lookup': {
    class: 'crash',
    edit:
      "server/payments/bank.ts payout(): ...WHERE operation_id=$1 AND kind='redemption' " +
      '+ AND false (the bank forgets a payout it already posted)',
    property: 'liveness',
  },
  'create-blind-idempotency': {
    class: 'database',
    edit:
      'server/payments/operations.ts create(): ...o.kind=$2 AND o.request_key=$3 + AND false ' +
      '(the idempotency check never finds the original request)',
    property: 'liveness',
  },
  'settle-on-latest': {
    class: 'chain',
    edit: "server/chain/live.ts head(): blockTag 'finalized' -> 'latest' (trusts the unfinal head)",
    property: 'finality',
  },
  'wall-clock-durations': {
    class: 'clock',
    edit: 'runtime.clock.monotonic() -> wall clock (the supervisor times passes on the wall clock)',
    property: 'progress',
  },
  'ack-before-commit': {
    class: 'disk',
    edit: "db/index.ts transaction(): await client.query('COMMIT') -> void client.query('COMMIT')",
    property: 'durability',
  },
} as const

export type FaultMutant = keyof typeof faultMutants
export type MutantClass = FaultClass | 'disk'

/** The class whose faults expose a mutant: the disk mutant needs process deaths. */
export const exposedBy = (m: FaultMutant): FaultClass => {
  const c = faultMutants[m].class
  return c === 'disk' ? 'crash' : c
}

const payoutLookup = "FROM bank_movements WHERE operation_id=$1 AND kind='redemption'"
const requestLookup = 'o.kind=$2 AND o.request_key=$3'

/** The statement rewrite of a SQL mutant, if it is one. */
export function sqlMutant(m: FaultMutant | undefined): ((sql: string) => string) | undefined {
  if (m === 'payout-blind-lookup')
    return (sql) => sql.replace(payoutLookup, `${payoutLookup} AND false`)

  if (m === 'create-blind-idempotency')
    return (sql) => sql.replace(requestLookup, `${requestLookup} AND false`)

  return undefined
}

export interface FaultOptions {
  /** Classes whose points may fire. Default: all. */
  classes?: readonly FaultClass[]
  /**
   * BUGGIFY: each point of an enabled class is switched on for the run with this probability
   * (default 0.5); 1 switches every point of the enabled classes on.
   */
  enable?: number | undefined
  /** Virtual milliseconds of the fault phase; the plan then heals. Default 60 s. */
  faultMs?: number | undefined
  /** Fixed probabilities that replace the drawn ones. */
  rates?: Partial<Record<PointName, number>>
}

/** The faults of one run: which points are on, at what rate, and what fired. */
export class FaultPlan {
  readonly rates: Readonly<Record<PointName, number>>
  readonly fired: Record<PointName, number>
  readonly faultMs: number
  readonly classes: readonly FaultClass[]
  healed = false
  healedAt: number | undefined
  readonly #sim: Simulator
  readonly #streams = new Map<string, Random>()
  readonly #onHeal: (() => void)[] = []

  constructor(sim: Simulator, options: FaultOptions = {}) {
    this.#sim = sim
    this.classes = options.classes ?? faultClasses
    this.faultMs = options.faultMs ?? 60_000
    const enable = options.enable ?? 0.5
    const setup = sim.random.faults.fork('plan')
    const rates = {} as Record<PointName, number>

    // Draw for every point, enabled or not, so the draws do not depend on the classes chosen.
    for (const name of pointNames) {
      const point: FaultPoint = catalogue[name]
      const on = setup.chance(enable)
      const [lo, hi] = point.range
      const rate = lo + (hi - lo) * setup.float()
      rates[name] =
        options.rates?.[name] ?? (on && this.classes.includes(point.class) ? rate : 0)
    }

    this.rates = rates
    this.fired = Object.fromEntries(pointNames.map((name) => [name, 0])) as typeof this.fired
  }

  /** The child stream of the faults stream that one point or size draws from. */
  stream(name: string): Random {
    let random = this.#streams.get(name)

    if (!random) {
      random = this.#sim.random.faults.fork(name)
      this.#streams.set(name, random)
    }

    return random
  }

  on(point: PointName): boolean {
    return !this.healed && this.rates[point] > 0
  }

  /** One opportunity for `point`: whether it fires now. Logged when it does. */
  fire(point: PointName, data: Record<string, string | number> = {}): boolean {
    if (!this.on(point) || !this.stream(point).chance(this.rates[point])) return false

    this.fired[point]++
    this.#sim.record('fault', { point, ...data })
    return true
  }

  /** A uniform integer in [lo, hi] for the size of a fault (`what` names its stream). */
  size(what: string, lo: number, hi: number): number {
    return lo + this.stream(`size:${what}`).int(hi - lo + 1)
  }

  /** The simulated chain's fault knobs, from the plan's chain points. */
  chainFaults(): Partial<ChainFaults> {
    const r = this.rates
    return {
      rpcError: r['chain.rpcError'],
      slow: r['chain.slow'],
      slowMs: r['chain.slow'] > 0 ? 3_000 : 0,
      drop: r['chain.drop'],
      duplicate: r['chain.duplicate'],
      reorder: r['chain.reorder'],
      ambiguousSync: r['chain.ambiguousSync'],
      redeliver: r['chain.redeliver'],
      finalityStall: r['chain.finalityStall'],
    }
  }

  /** Registers what healing undoes (the chain's faults, the clock offset, timer races). */
  onHeal(undo: () => void) {
    this.#onHeal.push(undo)
  }

  /** Ends the fault phase: no point fires again. */
  heal() {
    if (this.healed) return

    this.healed = true
    this.healedAt = this.#sim.now
    this.#sim.record('heal', {})

    for (const undo of this.#onHeal) undo()
  }

  /** Points that are on, with their rates (for reports). */
  enabled(): Partial<Record<PointName, number>> {
    return Object.fromEntries(
      pointNames.filter((n) => this.rates[n] > 0).map((n) => [n, this.rates[n]]),
    )
  }
}
