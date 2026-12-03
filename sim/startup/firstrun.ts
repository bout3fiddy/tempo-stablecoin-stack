// The first run under races and faults (S8): ledgers prepared from one issuer
// handoff race the operator-invoked entry (deploy/runtime/first-run-lane.ts `runFirstRun`, the
// real prepare, issue and complete of server/main/first-run.ts) on one simulated chain (world.ts).
// Each ledger has an operator who runs prepare, then issue until it is no longer pending, then
// complete (once even after a refused issue), and after completion every phase once more; each
// invocation is a process of its own. While the first issue to take a lifetime fence holds it, a
// second operator runs every phase on that ledger too. The seed draws:
//   - the mode: `race` (faults heal well within a mint's 180 s validity), `expire` (every
//     transaction is lost from the mempool past its validity; the first issue keeps going past
//     it), `stall` (the node fails every gas estimate, so each mint job retries past ten failed
//     claims) or `foreign` (another transaction from the issuer key, on another nonce lane, mints
//     the first broadcast's reference just before it: that broadcast reverts, consuming its
//     nonce, and the supply is exactly the seed, but not this ledger's mint);
//   - the issuer lane's checkpoint nonce, the operators' start times, pace and rerun delays;
//   - faults: lost replies to issuer broadcasts (accepted bytes, lost acknowledgement), a process
//     death in place of a broadcast (after the signing commit), process deaths at any step, lost
//     commit acknowledgements, RPC errors, slow answers, mempool drops and ambiguous Sync timeouts.
//
// Properties of every run (`violations`), against the chain, each ledger and the entry's output:
//   - once: across every ledger and restart the checkpoint nonce mints at most once: at most one
//     successful issuer transaction, a supply of 0 or exactly the seed, the lane nonce at most one
//     past the checkpoint;
//   - guard: every issuer signature a ledger stores is preceded by an issuer-state read that
//     reached the chain after the last refusal check of its transaction (the nonce conflict check)
//     and showed the issuer untouched, with no other statement in between;
//   - one signature: a ledger holds at most one deposit, bank credit and issuer signature, on the
//     checkpoint nonce, and every issuer transaction it broadcasts is exactly those stored bytes;
//   - reconcile: an issue invocation that starts once the ledger's stored attempt can no longer
//     execute (expired unmined, or its nonce consumed by any transaction but its own successful
//     one, a reverted receipt included) never reports pending or issued;
//   - fenced: on one ledger no two processes hold the lifetime or the upgrade fence at once;
//   - evidence: every output line has its documented form (refusals print a constant only);
//     pending and issued name the ledger's one deposit; complete prints the completion record,
//     whose mint is the ledger's own stored transaction and the chain's one mint, every time it
//     succeeds (a rerun after a lost acknowledgement or completion finds the same record);
//   - liveness: in `race` mode exactly one ledger completes and every other one ends refused:
//     prepared after the mint, changed since the handoff, or for reconciliation; in the other
//     modes none completes and every ledger ends refused so (for reconciliation in `expire` and
//     `stall`).
//
// Mutants (`mutants`), each switched by the simulation and caught on every seed of its mode:
//   - stale-guard: the issuer view answers every later read of the latest state from its first
//     answer, as a guard consulted only at the entry check would see it (guard);
//   - blind-upgrade-fence: the owner upgrade fence takes another advisory key (fenced);
//   - blind-reconciliation: the stored attempt's expiry reads a day late and the pending check
//     sees no stall (reconcile, liveness; `expire`, `stall`);
//   - reverted-as-mined: the lane's receipt source reports a reverted receipt as successful
//     (reconcile, liveness; `foreign`);
//   - forget-completion: the owner phase never finds the completion it recorded (evidence).
import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { Client } from '../../chain/deploy/network.ts'
import { runFirstRun, type FirstRunPorts } from '../../deploy/runtime/first-run-lane.ts'
import { liveSource } from '../../server/chain/live.ts'
import type { IssuerView } from '../../server/main/first-run.ts'
import { decodeEnvelope } from '../chain/chain.ts'
import { keys } from '../chain/workload.ts'
import { EventLog } from '../log.ts'
import type { Random } from '../random.ts'
import { defaultEpoch } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import type { StorageFaults } from '../storage.ts'
import { p, seedUnits, site, World, type Ledgers, type Process } from './world.ts'

export const modes = ['race', 'expire', 'stall', 'foreign'] as const
export type Mode = (typeof modes)[number]

export interface Plan {
  mode: Mode
  checkpoint: bigint
  /** Each ledger operator's start, virtual ms. */
  starts: number[]
  /** Rounds and pause (ms) of an issue invocation. */
  pace: { rounds: number; pauseMs: number }
  /** `expire`: each ledger's first issue invocation, which outlasts the mint's validity. */
  first?: { rounds: number; pauseMs: number } | undefined
  /** Operator's wait before a rerun, ms. */
  rerun: readonly [number, number]
  /** The second operator starts this long after the first ledger's issue takes its fence. */
  probeMs: number
  /** Every fault stops here, except the `expire` loss, which lasts `lostMs`. */
  healMs: number
  rpcError: number
  slow: number
  drop: number
  ambiguousSync: number
  /** Per issuer broadcast: the reply is lost; the process dies instead of sending. */
  replyLoss: number
  dieOnSend: number
  /** Per step, until the heal: a live entry process dies. */
  death: number
  /** Per commit, until the heal: committed, acknowledgement lost. */
  commitAck: number
}

/** `expire` mode: every admitted transaction is lost until long past any mint's validity. */
export const lostMs = 900_000
/** Operators rerun a pending issue until this virtual time. */
export const patienceMs = 420_000

const span = (r: Random, lo: number, hi: number) => lo + r.int(hi - lo + 1)
const rate = (r: Random, on: number, lo: number, hi: number) =>
  r.chance(on) ? span(r, lo, hi) / 1000 : 0

export function drawPlan(seed: bigint, mode?: Mode): Plan {
  const sim = new Simulator({ seed, guard: false })
  const f = sim.random.faults.fork('plan')
  const w = sim.random.workload.fork('plan')
  const chosen = mode ?? w.pick(['race', 'race', 'race', 'expire', 'stall', 'foreign'] as const)
  // The foreign transaction must reach the node and be included first: no lost requests.
  const clean = chosen === 'foreign'
  return {
    mode: chosen,
    checkpoint: BigInt(w.int(4)),
    starts: [span(w, 0, 3_000), span(w, 0, 3_000)],
    // A stalling job needs about 300 s of backoff and a lost mint 180 s to expire: issue then
    // rounds less often.
    pace:
      chosen === 'stall' || chosen === 'expire'
        ? { rounds: 6, pauseMs: 10_000 }
        : { rounds: span(w, 1, 6), pauseMs: span(w, 1_000, 3_000) },
    first: chosen === 'expire' ? { rounds: 30, pauseMs: 10_000 } : undefined,
    rerun: [1_000, span(w, 2_000, 8_000)],
    probeMs: span(w, 0, 1_500),
    healMs: span(f, 10_000, 40_000),
    rpcError: clean ? 0 : rate(f, 0.5, 10, 80),
    slow: rate(f, 0.5, 50, 300),
    drop: chosen !== 'race' ? 0 : rate(f, 0.3, 50, 300),
    ambiguousSync: rate(f, 0.3, 50, 300),
    replyLoss: rate(f, 0.6, 200, 800),
    dieOnSend: rate(f, 0.3, 100, 500),
    death: rate(f, 0.4, 1, 4),
    commitAck: rate(f, 0.5, 5, 30),
  }
}

// MUTANTS, for showing that the properties fail. Nothing here reaches production code: the view
// is a port of the entry, and SQL is rewritten as the simulated storage sends it.
const upgradeFence = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok'
const pendingCheck = /SELECT j\.state<>'stalled' AND NOT EXISTS[\s\S]*?AS ok FROM/
const storedExpiry = 'extract(epoch FROM a.expires_at)::bigint::text AS "validBefore"'
const completionRead = 'SELECT deposit_id,reference,mint_hash,bank_receipt_id'

export interface Mutation {
  view?: (view: IssuerView) => IssuerView
  rewrite?: (sql: string) => string
  /** The lane's ports (receipt source, network) in each issuing process. */
  lane?: (client: Client) => FirstRunPorts['lane']
}

export const mutants = {
  'stale-guard': {
    view: (view) => {
      let first: Awaited<ReturnType<IssuerView['read']>> | undefined
      return {
        read: async (block) => {
          if (block !== 'latest') return view.read(block)

          first ??= await view.read(block)
          return first
        },
      }
    },
  },
  'blind-upgrade-fence': {
    rewrite: (sql) =>
      sql === upgradeFence ? sql.replace('hashtextextended($1,0)', 'hashtextextended($1,1)') : sql,
  },
  // The stored attempt's expiry reads a day late and the pending check sees no stall or gap.
  'blind-reconciliation': {
    rewrite: (sql) =>
      sql
        .replace(storedExpiry, `(${storedExpiry.slice(0, 40)}+86400)::text AS "validBefore"`)
        .replace(pendingCheck, 'SELECT true AS ok FROM'),
  },
  'forget-completion': {
    rewrite: (sql) =>
      sql.includes(completionRead) && sql.trimEnd().endsWith('FROM first_run.completion')
        ? `${sql} WHERE false`
        : sql,
  },
  'reverted-as-mined': {
    lane: (client) => {
      const source = liveSource(client, p)
      return {
        source: {
          ...source,
          receipt: async (hash) => {
            const r = await source.receipt(hash)
            return r && { ...r, status: 'success' as const }
          },
        },
      }
    },
  },
} satisfies Record<string, Mutation>
export type Mutant = keyof typeof mutants
export const mutantNames = Object.keys(mutants) as Mutant[]

export interface Outcome {
  ledger: string
  operator: string
  mode: 'prepare' | 'issue' | 'complete'
  process: string
  startedAt: number
  startStep: number
  endedAt: number
  code?: 0 | 1 | 2
  line?: string
  died?: boolean
  /** Chain truth when it started: the issuer lane nonce and supply at the latest block. */
  issuer: { supply: bigint; nonce: bigint }
}

export interface LedgerReport {
  name: string
  database: string
  operations: string[]
  bankMovements: number
  attempts: { id: string; hash: string; nonce: bigint; bytes: string; expiresMs: number }[]
  completion: Record<string, string>[]
}

export interface FirstRun {
  seed: bigint
  plan: Plan
  mutant?: Mutant | undefined
  hash: string
  steps: number
  statements: number
  virtualMs: number
  outcomes: Outcome[]
  ledgers: LedgerReport[]
  violations: string[]
  errors: string[]
  /** Included issuer transactions: nonce lane/nonce, status, hash prefix. */
  issuerTxs: string[]
}

export interface FirstRunOptions {
  mode?: Mode
  mutant?: Mutant
  log?: EventLog
}

const definitive = (line: string | undefined) =>
  !!line && line.startsWith('First run refused: ') && !transient.has(line.slice(19))

/**
 * Refusals a rerun may pass: those that name only the stage where something failed (a fault),
 * and the guard's read of the issuer failing.
 */
const transient = new Set([
  'issuer state unavailable',
  'arguments',
  'process',
  'site',
  'handoff',
  'chain',
  'checkpoint',
  'deployment',
  'issuer credential',
  'database',
  'prepare',
  'issue',
  'complete',
  'first run',
])

export async function runFirstRunRace(
  ledgers: Ledgers,
  seed: bigint,
  options: FirstRunOptions = {},
): Promise<FirstRun> {
  const plan = drawPlan(seed, options.mode)
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const mutation: Mutation = options.mutant ? mutants[options.mutant] : {}
  const faults = sim.random.faults.fork('points')
  let healed = false
  const fire = (p: number) => !healed && faults.chance(p)
  const storageFaults: StorageFaults = {
    commitAck: (s) => !s.fence && fire(plan.commitAck),
  }
  const world = new World(sim, ledgers, {
    checkpoint: plan.checkpoint,
    storage: { faults: storageFaults },
    rewrite: mutation.rewrite,
    view: mutation.view,
    loseReply: () => fire(plan.replyLoss),
  })
  const { chain } = world

  // Once a ledger's deposit is committed (its mint job inserted and its COMMIT sent), the node
  // fails its gas estimates: issuance prices and fails, and the job stalls after ten claims.
  const funded = new Set<string>()
  const committedJob = (ledger: string) => {
    if (funded.has(ledger)) return true

    const open = new Set<string>()

    for (const s of world.sent) {
      if (s.ledger !== ledger) continue

      if (s.sql.startsWith('INSERT INTO mint_jobs')) open.add(s.process)
      else if (s.sql.startsWith('BEGIN')) open.delete(s.process)
      else if (s.sql === 'COMMIT' && open.has(s.process)) funded.add(ledger)
    }

    return funded.has(ledger)
  }

  if (plan.mode === 'stall')
    world.refuse = (method, process) =>
      method === 'eth_estimateGas' && committedJob(process.split(':')[0]!)

  // The issuer key mints the first broadcast's reference on another nonce lane, just before it.
  if (plan.mode === 'foreign')
    world.frontRun = (raw) => {
      world.frontRun = undefined
      const { tx } = decodeEnvelope(raw, p.chainId)
      // A first use of a nonce lane costs more gas than the issuer's estimate on its own lane.
      const copy = TxEnvelopeTempo.from({
        ...tx,
        signature: undefined,
        nonceKey: 3n,
        nonce: 0n,
        gas: (tx.gas ?? 0n) + 100_000n,
      })
      const signature = SignatureEnvelope.from(
        Secp256k1.sign({ privateKey: keys.issuer, payload: TxEnvelopeTempo.getSignPayload(copy) }),
      )
      return TxEnvelopeTempo.serialize(copy, { signature })
    }

  const errors: string[] = []
  const outcomes: Outcome[] = []
  const label = `firstrun:${seed}:${plan.mode}:${options.mutant ?? ''}`
  const databases = [await ledgers.create(`${label}:a`), await ledgers.create(`${label}:b`)]
  const names = ['a', 'b']
  const operations = sim.random.workload.fork('operators')
  const pause = (ms: number) => world.runtime.scheduler.sleep(ms)

  chain.harm({
    rpcError: plan.rpcError,
    slow: plan.slow,
    slowMs: 3_000,
    drop: plan.drop,
    lose: plan.mode === 'expire' ? 1 : 0,
    ambiguousSync: plan.ambiguousSync,
  })
  // Weak timers: the heal does not keep a finished run alive. In `expire` mode transactions
  // stay lost long after the other faults heal.
  const lose = plan.mode === 'expire'
  sim.timer(
    plan.healMs,
    'heal',
    () => {
      healed = true
      chain.harm({ lose: lose ? 1 : 0 })
      sim.record('heal', {})
    },
    { weak: true },
  )

  if (lose) sim.timer(lostMs, 'found', () => chain.heal(), { weak: true })

  // Processes no fault kills: the fence holder while the second operator's prepare runs, and
  // that operator, so the two always meet.
  const exempt = new Set<string>()

  // A process death at any step while the faults last.
  sim.inject = () => {
    if (healed || !plan.death) return undefined

    const live = world.processes.filter((x) => x.proc.alive && !exempt.has(x.id))

    if (!live.length || !faults.chance(plan.death)) return undefined

    const victim = faults.pick(live)
    return { label: `crash ${victim.id}`, run: () => world.kill(victim) }
  }

  let probed = false
  /** Ledgers that ran an issue invocation. */
  const issued = new Set<string>()

  /** One entry invocation as a process of its own; resolves with its output or its death. */
  function invoke(
    i: number,
    operator: string,
    mode: Outcome['mode'],
    spared = false,
  ): Promise<Outcome> {
    const ledger = names[i]!
    return new Promise((resolve) => {
      const outcome: Outcome = {
        ledger,
        operator,
        mode,
        process: '',
        startedAt: sim.now,
        startStep: sim.step,
        endedAt: sim.now,
        issuer: world.issuerState(),
      }
      outcomes.push(outcome)
      const proc = world.process(ledger, databases[i]!, operator, () => {
        outcome.died = true
        outcome.endedAt = sim.now
        resolve(outcome)
      })
      outcome.process = proc.id

      if (spared) exempt.add(proc.id)

      const first = mode === 'issue' && !issued.has(ledger) && plan.first
      const pace = first || plan.pace
      if (mode === 'issue') issued.add(ledger)
      const lane = mutation.lane?.(proc.client)
      const ports = world.ports(proc, mode, {
        pace: { rounds: pace.rounds, pause: () => pause(pace.pauseMs) },
        ...(lane && { lane }),
      })
      const fenced = ports.ledger

      // The first issue to take a lifetime fence lets a second operator run prepare on its
      // ledger before it goes on; that operator then runs issue and complete too.
      if (mode === 'issue' && !probed)
        ports.ledger = ((role, work) =>
          fenced(role, (held) =>
            work({
              ...held,
              fence: (fencedWork) =>
                held.fence(async () => {
                  if (!probed) {
                    probed = true
                    exempt.add(proc.id)
                    await pause(plan.probeMs)
                    await sim.spawn(`${ledger}:probe`, () => probePrepare(i))
                    exempt.delete(proc.id)
                    void sim.spawn(`${ledger}:probe-rest`, () => probeRest(i))
                  }

                  return fencedWork()
                }),
            }),
          )) as FirstRunPorts['ledger']

      dieOnSend(proc)
      void sim.spawn(`${proc.id}:${mode}`, async () => {
        const result = await runFirstRun([mode], site, ports)
        world.exit(proc)
        exempt.delete(proc.id)
        outcome.code = result.code
        outcome.line = result.line
        outcome.endedAt = sim.now
        sim.record('outcome', { process: proc.id, code: result.code })
        resolve(outcome)
      })
    })
  }

  // A death in place of an issuer broadcast: the signature committed, nothing was sent.
  function dieOnSend(proc: Process) {
    const request = proc.client.request.bind(proc.client)
    proc.client.request = (async (args: { method: string }, opts?: unknown) => {
      if (args.method.startsWith('eth_sendRawTransaction') && fire(plan.dieOnSend)) {
        world.kill(proc)
        return new Promise(() => {})
      }

      return (request as (a: unknown, o?: unknown) => Promise<unknown>)(args, opts)
    }) as typeof proc.client.request
  }

  const rerun = () => pause(span(operations, plan.rerun[0], plan.rerun[1]))

  /**
   * Runs `mode` until it succeeds (code 0) or is refused definitively. Pending is rerun for as
   * long as the operator waits (`patienceMs`); a failed stage or a death at most `attempts` times.
   */
  async function phase(i: number, operator: string, mode: Outcome['mode'], attempts = 40) {
    let last: Outcome | undefined

    for (let failed = 0; failed < attempts && sim.now < patienceMs; ) {
      last = await invoke(i, operator, mode)

      if (last.code === 0 || definitive(last.line)) return last

      if (last.code !== 2) failed++

      await rerun()
    }

    return last
  }

  async function operator(i: number) {
    await pause(plan.starts[i]!)
    const op = `${names[i]}`

    if ((await phase(i, op, 'prepare'))?.code !== 0) return

    // A refused issue still meets one attempt to complete, which must be refused.
    if ((await phase(i, op, 'issue'))?.code !== 0) {
      await invoke(i, op, 'complete')
      return
    }

    if ((await phase(i, op, 'complete'))?.code !== 0) return

    // Every phase again after completion, once the faults healed: each a no-op with the same
    // evidence.
    if (sim.now < plan.healMs) await pause(plan.healMs - sim.now)

    for (const mode of ['prepare', 'issue', 'complete'] as const) await phase(i, op, mode, 4)
  }

  /** The second operator's prepare, until it reaches the ledger (chain faults may stop it). */
  async function probePrepare(i: number) {
    for (let n = 0; n < 12; n++) {
      const o = await invoke(i, `${names[i]}-probe`, 'prepare', true)

      if (o.code === 0 || o.line === 'First run refused: prepare') return

      await rerun()
    }
  }

  async function probeRest(i: number) {
    for (const mode of ['issue', 'complete'] as const) await invoke(i, `${names[i]}-probe`, mode)
  }

  let summary
  let hash = ''

  try {
    const main = sim.spawn('main', async () => {
      await Promise.all(names.map((_, i) => sim.spawn(`operator-${names[i]}`, () => operator(i))))
    })
    main.catch((error: unknown) => errors.push(`main: ${(error as Error).message}`))
    summary = await sim.run({ until: 3_600_000 })
    hash = sim.log.hash
  } finally {
    await world.close()
  }

  const reports: LedgerReport[] = []

  for (const [i, database] of databases.entries()) {
    reports.push(
      await ledgers.read(database, async (pg) => {
        const claimed = await pg.query("SELECT to_regclass('ledger.operations') IS NOT NULL AS ok")

        if (!claimed.rows[0]?.ok)
          return {
            name: names[i]!,
            database,
            operations: [],
            bankMovements: 0,
            attempts: [],
            completion: [],
          }

        const ops = await pg.query('SELECT id::text AS id FROM operations ORDER BY id')
        const bank = await pg.query('SELECT count(*)::int AS n FROM bank_movements')
        const attempts = await pg.query(`SELECT id::text AS id,network_hash::text AS hash,
          nonce::text AS nonce,encode(signed_bytes,'hex') AS bytes,
          (extract(epoch FROM expires_at)*1000)::bigint::text AS expires
          FROM signed_attempts ORDER BY id`)
        const completion = await pg.query(`SELECT deposit_id,reference,mint_hash,bank_receipt_id
          FROM first_run.completion`)
        return {
          name: names[i]!,
          database,
          operations: ops.rows.map((r) => r.id),
          bankMovements: bank.rows[0].n,
          attempts: attempts.rows.map((r) => ({
            id: r.id,
            hash: r.hash,
            nonce: BigInt(r.nonce),
            bytes: r.bytes,
            expiresMs: Number(r.expires),
          })),
          completion: completion.rows,
        }
      }),
    )
    await ledgers.drop(database)
  }

  const run: FirstRun = {
    seed,
    plan,
    mutant: options.mutant,
    hash,
    steps: summary.steps,
    statements: world.processes.reduce((n, x) => n + x.proc.storage.statements, 0),
    virtualMs: summary.now,
    outcomes,
    ledgers: reports,
    violations: [],
    issuerTxs: world
      .issuerTransactions()
      .map((t) => `${t.env.nonceKey}/${t.env.nonce} ${t.status} ${t.env.hash.slice(0, 10)}`),
    errors,
  }
  run.violations = violations(run, world)
  return run
}

/**
 * How a ledger that did not mint may end in `race` mode: prepared after the other ledger's mint
 * (a fresh ledger may only bind a deployment that never minted), refused at the entry check or
 * the guard, or holding a signature whose nonce the other ledger's transaction consumed.
 */
const losing = new Set(
  [
    'deployment already minted',
    'issuer changed since handoff',
    'issuer reconciliation required',
  ].map((reason) => `First run refused: ${reason}`),
)

function lastOf<T>(items: readonly T[], match: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (match(items[i]!)) return items[i]

  return undefined
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const forms = [
  /^First run prepared: (initialized|resumed); no signer or listener started\.$/,
  new RegExp(`^First run pending: operation (${uuid}); rerun deploy/first-run\\.$`),
  new RegExp(`^First run issued: operation (${uuid}) finalized\\.$`),
  /^First run refused: [a-z][a-z ]*$/,
  /^\{.*\}$/,
]

/** Names of the properties `run` breaks, with details. */
export function violations(run: FirstRun, world: World): string[] {
  const out: string[] = []
  const v = (property: string, detail: string) => out.push(`${property}: ${detail}`)
  const issuer = world.issuerState()
  const checkpoint = run.plan.checkpoint
  const issuerTxs = world.issuerTransactions()
  const minted = issuerTxs.filter((t) => t.status === 'success')

  // once: on the seed lane; in `foreign` mode the other lane's transaction mints too.
  const seedLane = minted.filter((t) => t.env.nonceKey === 2n)

  if (seedLane.length > 1) v('once', `${seedLane.length} successful seed-lane transactions`)

  if (issuer.supply !== seedUnits * BigInt(minted.length) || minted.length > seedLane.length + 1)
    v('once', `supply ${issuer.supply} from ${minted.length} issuer transactions`)

  if (run.plan.mode !== 'foreign' && minted.length > 1)
    v('once', `${minted.length} successful issuer transactions`)

  if (issuer.nonce > checkpoint + 1n) v('once', `issuer lane nonce ${issuer.nonce}`)

  // guard
  for (const [i, s] of world.sent.entries()) {
    if (!s.sql.startsWith('INSERT INTO signed_attempts')) continue

    const mine = world.sent.slice(0, i).filter((x) => x.process === s.process)
    const check = lastOf(mine, (x) => x.sql.includes('AND nonce >= $4'))
    const read = lastOf(world.reads,
      (r) =>
        r.process === s.process &&
        r.block === 'latest' &&
        check !== undefined &&
        r.called >= check.step &&
        r.answered !== undefined &&
        r.answered <= s.step,
    )
    const between = read
      ? mine.filter(
          (x) => x.step >= read.answered! && !x.sql.startsWith('SET LOCAL synchronous_commit'),
        )
      : []

    if (!check || !read) v('guard', `${s.process} signed without a fresh issuer read`)
    else if (read.state?.supply !== 0n || read.state.nonce !== checkpoint)
      v('guard', `${s.process} signed after reading a changed issuer`)
    else if (between.length) v('guard', `${s.process} sent ${between.length} statements between`)
  }

  // one signature
  for (const l of run.ledgers) {
    if (l.operations.length > 1 || l.bankMovements > 1)
      v('one signature', `${l.name}: ${l.operations.length} deposits, ${l.bankMovements} credits`)

    if (l.attempts.length > 1) v('one signature', `${l.name}: ${l.attempts.length} signatures`)

    for (const a of l.attempts)
      if (a.nonce !== checkpoint) v('one signature', `${l.name} signed nonce ${a.nonce}`)

    const stored = new Set(l.attempts.map((a) => `0x${a.bytes}`))

    for (const b of world.broadcasts)
      if (b.process.startsWith(`${l.name}:`) && !stored.has(b.raw.toLowerCase()))
        v('one signature', `${b.process} broadcast bytes it never stored`)
  }

  // reconcile: an attempt can no longer execute once it expired unmined, or once the checkpoint
  // nonce was consumed by anything but its own successful transaction. Judged at the start of an
  // invocation, and at its end when that was `settled` ms before (its last pending check).
  const settled = 10_000
  const consumer = issuerTxs.find((t) => t.env.nonceKey === 2n && t.env.nonce === checkpoint)

  for (const o of run.outcomes) {
    if (o.mode !== 'issue' || (o.code !== 0 && o.code !== 2)) continue

    const a = run.ledgers.find((x) => x.name === o.ledger)!.attempts[0]

    if (!a) continue

    const own = consumer?.env.hash.toLowerCase() === a.hash.toLowerCase()
    const dead = (t: number) =>
      !(own && consumer?.status === 'success') &&
      ((consumer !== undefined && consumer.block.timestampMs <= defaultEpoch + t) ||
        defaultEpoch + t >= a.expiresMs)

    if (dead(o.startedAt) || dead(o.endedAt - settled))
      v('reconcile', `${o.process} said ${o.code === 2 ? 'pending' : 'issued'} for a dead attempt`)
  }

  // fenced
  const end = Infinity

  for (const [i, x] of world.held.entries())
    for (const y of world.held.slice(i + 1))
      if (
        x.ledger === y.ledger &&
        x.process !== y.process &&
        x.from < (y.to ?? end) &&
        y.from < (x.to ?? end)
      )
        v('fenced', `${x.process} ${x.kind} and ${y.process} ${y.kind} overlap`)

  // evidence
  const completed = run.ledgers.filter((l) => l.completion.length)

  if (completed.length > 1) v('evidence', `${completed.length} ledgers completed`)

  for (const o of run.outcomes) {
    if (o.died) continue

    const l = run.ledgers.find((x) => x.name === o.ledger)!
    const line = o.line ?? ''

    if (!forms.some((f) => f.test(line))) {
      v('evidence', `${o.process} printed an undocumented line`)
      continue
    }

    const named = /operation ([0-9a-f-]{36})/.exec(line)?.[1]

    if (named && (l.operations.length !== 1 || named !== l.operations[0]))
      v('evidence', `${o.process} named an operation that is not the ledger's deposit`)

    if (o.mode !== 'complete' || o.code !== 0) continue

    const proof = JSON.parse(line) as Record<string, string>
    const record = l.completion[0]
    const mint = minted[0]

    if (
      !record ||
      !mint ||
      proof.depositId !== record.deposit_id ||
      proof.ref !== record.reference ||
      proof.sponsorMintHash !== record.mint_hash ||
      proof.bankReceiptId !== record.bank_receipt_id ||
      proof.seedUnits !== String(seedUnits) ||
      proof.sponsor !== p.sponsor.toLowerCase() ||
      record.mint_hash !== mint.env.hash.toLowerCase() ||
      l.attempts[0]?.hash.toLowerCase() !== record.mint_hash
    )
      v('evidence', `${o.process} printed evidence that is not the ledger's own mint`)
  }

  for (const l of run.ledgers) {
    const prepared = run.outcomes.filter(
      (o) => o.ledger === l.name && o.line?.startsWith('First run prepared: initialized'),
    )

    if (prepared.length > 1) v('evidence', `${l.name} initialized ${prepared.length} times`)

    const mine = run.outcomes.filter((o) => o.ledger === l.name && o.mode === 'complete')
    const proofs = new Set(mine.filter((o) => o.code === 0).map((o) => o.line))

    if (proofs.size > 1) v('evidence', `${l.name} printed ${proofs.size} different proofs`)

    // After its completion, every rerun of complete by its operator succeeds with that proof.
    const done = mine.findIndex((o) => o.code === 0)
    const later = mine.slice(done + 1).filter((o) => o.operator === l.name && !o.died)

    if (done >= 0 && later.length && !later.some((o) => o.code === 0))
      v('evidence', `${l.name} lost its completion`)
  }

  // liveness
  // A ledger's end: its operator's last prepare or issue outcome.
  const last = (ledger: string) =>
    run.outcomes
      .filter((o) => o.operator === ledger && o.mode !== 'complete' && !o.died && o.line)
      .at(-1)?.line ?? ''
  const mode = run.plan.mode
  const ends =
    mode === 'race' || mode === 'foreign'
      ? losing
      : new Set(['First run refused: issuer reconciliation required'])

  if (completed.length !== (mode === 'race' ? 1 : 0))
    v('liveness', `${completed.length} ledgers completed in ${mode} mode`)

  if ((mode === 'expire' || mode === 'stall') && minted.length)
    v('liveness', `an issuer transaction minted in ${mode} mode`)

  // In `foreign` mode a ledger whose own transaction minted (it won the seed lane's nonce while
  // the foreign transaction minted the other's reference) is issued, and cannot complete: the
  // supply holds more than the seed.
  const own = (l: LedgerReport) =>
    l.attempts.some((a) => seedLane.some((t) => t.env.hash.toLowerCase() === a.hash.toLowerCase()))

  for (const l of run.ledgers)
    if (
      !l.completion.length &&
      !ends.has(last(l.name)) &&
      !(mode === 'foreign' && own(l) && last(l.name).startsWith('First run issued:'))
    )
      v('liveness', `${l.name} ended with ${last(l.name)}`)

  for (const e of run.errors) v('error', e)

  return out
}
