// The per-class properties of the fault suite (S5; criterion C5): each mutant
// of a class fails its property while the real code passes, and every point of the class the plan
// counts is reachable. Each mutant class of sim/faults.ts has its own test file beside this one,
// which calls `classProperties`, so the push check runs the classes in parallel;
// sim/faults.database.test.ts holds the properties of every class at once.
//
// They are existential, so each class keeps a pinned witness (sim/witness/faults.ts,
// sim/witnesses.json): the push runs exactly its seeds and fails with the command that refreshes
// it if they stopped witnessing. A sweep (SIM_SWEEP=1) also searches afresh, as the properties
// did before they were pinned, with a 300 s fault phase and liveness bound.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { sweeping } from '../budget.ts'
import { runFaulted, type FaultRun } from '../faulted.ts'
import { exposedBy, faultMutants, type FaultMutant, type MutantClass } from '../faults.ts'
import { Cluster } from '../storage.ts'
import {
  caughtBy,
  ClassRuns,
  faultsOf,
  mutantProblems,
  mutantsOf,
  reachable,
  reachProblems,
  sweepSetting,
  type ClassWitness,
} from '../witness/faults.ts'
import { confirmed, pinned } from '../witnesses.ts'

const report = (run: FaultRun) =>
  `seed ${run.seed}: ${JSON.stringify(run.violations)} fired ${JSON.stringify(run.fired)}`

/** Whether `run` breaks a property `mutant` breaks. */
const hit = (mutant: FaultMutant, run: FaultRun) =>
  run.violations.some((v) => caughtBy[mutant].includes(v.property))

/** Registers the mutant and reachability properties of `kind` in the calling test file. */
export function classProperties(kind: MutantClass) {
  const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
  const id = `faults/${kind}`
  /** The sweep's searches run here; the witness runs each run in a fresh process. */
  let cluster: Cluster | undefined
  /** Witness runs, each made once: a real run serves reachability and every mutant. */
  let runs: ClassRuns

  before(async () => {
    assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
    runs = new ClassRuns(url)

    if (sweeping) cluster = await Cluster.open(url)
  })

  after(() => cluster?.close())

  for (const mutant of mutantsOf(kind)) mutantProperty(mutant)

  if (reachable(kind).length) reachProperty()

  function mutantProperty(mutant: FaultMutant) {
    const { property } = faultMutants[mutant]
    const name = `${kind} faults: the ${mutant} mutant fails ${property}; the real code passes`
    test(name, async () => {
      confirmed(id, await mutantProblems(runs, kind, mutant, pinned<ClassWitness>(id)))

      if (!cluster) return

      const sweep = cluster
      const setting = sweepSetting(exposedBy(mutant))
      await fc.assert(
        fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), async (start) => {
          // The first of up to 12 consecutive seeds on which the mutant is caught.
          let seed = start
          let caught: FaultRun | undefined

          for (; seed < start + 12n && !caught; seed++) {
            const run = await runFaulted(sweep, seed, { ...setting, mutant })
            caught = hit(mutant, run) ? run : undefined
          }

          assert.ok(caught, `${mutant} survived seeds ${start}..${start + 11n}`)
          const real = await runFaulted(sweep, caught.seed, setting)
          assert.ok(!hit(mutant, real), report(real))
        }),
        { seed: 0x5e53, numRuns: 1 },
      )
    })
  }

  // Chain points fire inside the simulated chain and timer races are a scheduler knob; every
  // other point is counted by the plan. The class runs alone, every point on, until all fired.
  function reachProperty() {
    const points = reachable(kind)
    test(`every ${kind} fault point is reachable`, async () => {
      confirmed(id, await reachProblems(runs, kind, pinned<ClassWitness>(id)))

      if (!cluster) return

      const sweep = cluster
      const setting = sweepSetting(faultsOf(kind))
      await fc.assert(
        fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), async (start) => {
          const fired = new Set<string>()

          for (let seed = start; seed < start + 8n && fired.size < points.length; seed++) {
            const run = await runFaulted(sweep, seed, setting)

            for (const p of points) if (run.fired[p]) fired.add(p)
          }

          assert.deepEqual(
            points.filter((p) => !fired.has(p)),
            [],
          )
        }),
        { seed: 0x5e54, numRuns: 1 },
      )
    })
  }
}
