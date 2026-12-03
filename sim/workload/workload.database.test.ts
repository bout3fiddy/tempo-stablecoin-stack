// Properties of the S6 workload and its history checkers (criterion C6), on
// real PostgreSQL. Client browsers drive the whole service under chain faults and lost
// responses; the checkers judge the recorded history against the final ledger and the chain.
// Clean seeds pass every checker, and each checker fires when the history it reads is tampered
// with. The mutants are caught in mutants.database.test.ts, and a failing seed replays in
// replay.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { check, type CheckerName, type CheckInput } from '../checkers.ts'
import { stream } from '../random.ts'
import { Cluster } from '../storage.ts'
import { small } from '../witness/workload.ts'
import { defaultKnobs, plan, type Intent } from './plan.ts'
import { passed, runWorkload, type WorkloadOptions, type WorkloadRun } from './world.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster
const made = new Map<string, Promise<WorkloadRun>>()

/** A run of `seed`, made once per process: runs are deterministic, so tests may share one. */
function workload(seed: bigint, options: WorkloadOptions = {}) {
  const key = JSON.stringify([String(seed), options])
  let run = made.get(key)

  if (!run) {
    run = runWorkload(cluster, seed, options)
    made.set(key, run)
  }

  return run
}

/** A clean seed the tampering property reads, and the clean property runs first. */
const tampered = 0x5e62n

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('clean workloads pass every history checker under adversity', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await workload(seed, { knobs: small })
      const at = `seed ${seed}`
      assert.deepEqual(run.trips, [], `${at}: real time or I/O reached the service`)
      assert.deepEqual(run.errors, [], at)
      assert.deepEqual(run.violations, [], at)
      assert.ok(run.healMs !== undefined && run.counts.operations > 0, at)
      // The push seed withdraws a review while its signature is on the way.
      assert.ok(seed !== tampered || run.exercise.withdrawn > 0, `${at}: nothing withdrawn`)
      assert.ok(passed(run), at)
    }),
    // The tampering property's seed first; on push, only it.
    { seed: 0x5e61, numRuns: runs(1, 4), examples: [[tampered]] },
  )
})

/**
 * The push seed of the crashing workload: its service dies right after a payout commits, between a
 * credit and its mint job and inside settlement, and restarts each time. Re-pinned when the relay
 * began reading the sender policy: seed 2's schedule no longer reaches the payout seam.
 */
const crashing = 8n

test('crashing workloads pass every history checker: no double credit, mint or payout', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await workload(seed, { knobs: { ...small, crashes: true } })
      const at = `seed ${seed} with --crashes`
      assert.deepEqual(run.trips, [], `${at}: real time or I/O reached the service`)
      assert.deepEqual(run.errors, [], at)
      assert.deepEqual(run.violations, [], at)
      assert.ok(run.healMs !== undefined && run.counts.operations > 0, at)
      // The pinned seed reaches the payout seam: a death there must not pay twice.
      assert.ok(
        seed !== crashing || (run.crashesFired['crash.afterPayoutCommit'] ?? 0) > 0,
        `${at}: the service never died after a payout committed`,
      )
      assert.ok(passed(run), at)
    }),
    { seed: 0x5e6c, numRuns: runs(1, 4), examples: [[crashing]] },
  )
})

/** Deposit edges by cents (drawn deposits are 100 to 5,000 cents, so they never collide). */
const depositEdges: Record<number, string> = {
  1: 'deposit one cent',
  9_999: 'deposit under cap',
  10_000: 'deposit cap',
  10_001: 'deposit over cap',
}

/** The edge an intent's amount sits on, if any, as a coverage label. */
function edgeOf(intent: Intent): string | undefined {
  if (intent.kind === 'deposit') return depositEdges[intent.cents]

  return intent.kind === 'abandon' || !intent.edge ? undefined : `${intent.kind} ${intent.edge}`
}

// Coverage of the generator (QuickCheck's `cover`, Hypothesis's `event`): across plans, every edge
// amount appears, and drawn amounts stay the majority, so a property that passes has been
// exercised at the edges rather than only between them.
test('workload plans reach every edge amount, and drawn amounts stay the majority', () => {
  const labels = [
    ...Object.values(depositEdges),
    ...['smallest', 'whole-balance'].map((e) => `transfer ${e}`),
    ...['smallest', 'cap', 'over-cap', 'whole-balance'].map((e) => `redemption ${e}`),
  ]
  fc.assert(
    fc.property(seedArb, (start) => {
      const counts = new Map<string, number>()
      let steps = 0

      for (let i = 0n; i < 200n; i++) {
        const seed = (start + i) % (1n << 64n)
        const random = stream(seed, 'workload').fork('plan')

        for (const actor of plan(defaultKnobs, random, stream(seed, 'faults')).actors)
          for (const step of actor.steps) {
            const label = edgeOf(step.intent)
            steps++

            if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
          }
      }

      const edged = [...counts.values()].reduce((n, k) => n + k, 0)
      assert.deepEqual(labels.filter((l) => !counts.get(l)), [], 'edges never generated')
      assert.ok(edged / steps > 0.1 && edged / steps < 0.4, `${edged} of ${steps} steps on edges`)
    }),
    { seed: 0x5e6d, numRuns: runs(2, 20) },
  )
})

// Each tampering breaks exactly the property one checker states; the checker must notice.
type Tamper = (input: CheckInput, pick: number) => CheckInput | undefined
const clone = (input: CheckInput): CheckInput => ({
  ...input,
  history: structuredClone({ ...input.history }),
  ledger: structuredClone(input.ledger),
})
const nth = <T>(items: T[], pick: number) => (items.length ? items[pick % items.length] : undefined)
const tampers: Record<CheckerName, Tamper> = {
  // A bank movement whose cash leg is off by one cent.
  conservation(input, pick) {
    const out = clone(input)
    const b = nth(out.ledger.bank, pick)

    if (!b) return undefined

    b.delta = (b.delta ?? 0) + 1
    return out
  },
  // A second Minted for an operation's reference.
  'exactly-once'(input, pick) {
    const out = clone(input)
    const chain = out.history.chain as CheckInput['history']['chain'][number][]
    const m = nth(
      chain.filter((e) => e.type === 'Minted'),
      pick,
    )

    if (!m) return undefined

    chain.push({ ...m, tx: `0x${'ab'.repeat(32)}`, seq: m.seq + 0.5 })
    return out
  },
  // A deposit observed in a state deposits never take.
  transitions(input, pick) {
    const out = clone(input)
    const ids = new Set(out.ledger.operations.filter((o) => o.kind === 'deposit').map((o) => o.id))
    const e = nth(
      out.history.exchanges.filter((x) => x.ops.some((o) => ids.has(o.id))),
      pick,
    )

    if (!e) return undefined

    e.ops.find((o) => ids.has(o.id))!.state = 'burned'
    return out
  },
  // A poll that shows the operation's first state again after an earlier poll had returned a
  // later one.
  linearizability(input, pick) {
    const out = clone(input)
    const kinds = new Map(out.ledger.operations.map((o) => [o.id, o.kind]))
    const polls = out.history.exchanges.filter((x) => x.method === 'GET' && x.opId && x.ops[0])
    const regressions = polls.filter((later) =>
      polls.some(
        (earlier) =>
          earlier.opId === later.opId &&
          earlier.received!.seq < later.sent.seq &&
          !['funded', 'prepared'].includes(earlier.ops[0]!.state),
      ),
    )
    const e = nth(regressions, pick)

    if (!e) return undefined

    e.ops[0]!.state = kinds.get(e.opId!) === 'deposit' ? 'funded' : 'prepared'
    return out
  },
  // A backing report whose supply is one unit off the chain.
  report(input, pick) {
    const out = clone(input)
    const r = nth(
      out.history.exchanges.filter((x) => x.report?.state === 'available'),
      pick,
    )

    if (!r) return undefined

    r.report!.supplyUnits = String(BigInt(r.report!.supplyUnits) + 1n)
    return out
  },
  // An operation the ledger left open.
  liveness(input, pick) {
    const out = clone(input)
    const o = nth(out.ledger.operations, pick)

    if (!o) return undefined

    o.state = 'submitted'
    return out
  },
}

test('every checker fires when the history it reads is tampered with', async () => {
  const run = await workload(tampered, { knobs: small })
  assert.deepEqual(run.violations, [])
  const input = run.checked!

  fc.assert(
    fc.property(
      fc.constantFrom(...(Object.keys(tampers) as CheckerName[])),
      fc.nat(),
      (checker, pick) => {
        const tampered = tampers[checker](input, pick)
        assert.ok(tampered, `nothing to tamper for ${checker}`)
        const found = check(tampered)
        assert.ok(
          found.some((v) => v.checker === checker),
          `${checker} missed: ${JSON.stringify(found)}`,
        )
      },
    ),
    { seed: 0x5e64, numRuns: 120 },
  )
})

// A deposit whose stalled mint attempt was proven absent past its validity is retired: the
// ledger returns it from unknown to funded and issuance signs again for the same reference. The
// transitions checker allows that step only with a recorded absence proof (issuer_absences).
test('a deposit returns from unknown to funded only after a recorded absence proof', async () => {
  const run = await workload(tampered, { knobs: small })
  assert.deepEqual(run.violations, [])
  const input = run.checked!
  const terminal = ['finalized', 'failed', 'expired']
  const deposits = new Set(
    input.ledger.operations.filter((o) => o.kind === 'deposit').map((o) => o.id),
  )
  // Reads of a deposit sent after `poll` returned, while it was still open.
  const after = (exchanges: typeof input.history.exchanges, poll: (typeof exchanges)[number]) =>
    exchanges.filter((x) => x.received && x.sent.seq > poll.received!.seq)
  const open = (x: (typeof input.history.exchanges)[number], id: string) =>
    x.ops.filter((o) => o.id === id && !terminal.includes(o.state))
  // A poll that returns `unknown`, then every later open read `funded`: one retirement.
  const polls = input.history.exchanges.filter(
    (x) =>
      x.method === 'GET' &&
      x.opId &&
      deposits.has(x.opId) &&
      open(x, x.opId).length &&
      after(input.history.exchanges, x).some((y) => open(y, x.opId!).length),
  )
  assert.ok(polls.length, 'no deposit was read again while it was open')

  fc.assert(
    fc.property(fc.nat(), fc.integer({ min: 1, max: 3 }), (pick, proofs) => {
      const out = clone(input)
      const n = polls[pick % polls.length]!.n
      const earlier = out.history.exchanges.find((x) => x.n === n)!
      const id = earlier.opId!
      open(earlier, id)[0]!.state = 'unknown'

      for (const later of after(out.history.exchanges, earlier))
        for (const o of open(later, id)) o.state = 'funded'

      const judged = (i: CheckInput) =>
        check(i).filter((v) =>
          ['transitions', 'linearizability', 'exactly-once'].includes(v.checker),
        )

      // Without a recorded proof the return to funded is spurious.
      assert.ok(
        judged(out).some((v) => v.checker === 'transitions' && v.property === 'valid transitions'),
        `deposit ${id}: unknown -> funded without a proof passed`,
      )

      // With one (each a retired attempt, never on the chain) it is the legitimate retry.
      for (let i = 0; i < proofs; i++)
        out.ledger.issuerAttempts.push({
          operation: id,
          hash: `0x${String(i + 1).padStart(64, 'e')}`,
          state: 'expired',
          proven: true,
        })

      assert.deepEqual(judged(out), [], `deposit ${id} with ${proofs} proof(s)`)

      // An attempt closed as expired without its proof is no retirement.
      out.ledger.issuerAttempts.at(-1)!.proven = false
      assert.ok(
        judged(out).some((v) => v.property === 'one settled mint per deposit'),
        `deposit ${id}: an expired attempt without a proof passed`,
      )
    }),
    { seed: 0x5e65, numRuns: 60 },
  )
})
