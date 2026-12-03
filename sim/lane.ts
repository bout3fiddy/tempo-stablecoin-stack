// The push check's simulation lane (S7 and S8). tools/ci/check.py runs it when
// any file the simulator reaches changes:
//
//   node --import tsx sim/lane.ts --key HEX [--budget SECONDS] [--corpus FILE]
//
// 1. Replays the push tier of the regression corpus (sim/regressions.json; every tier in a sweep,
//    SIM_SWEEP=1): mutants stay caught, real failures stay fixed. Whole-service entries replay in
//    parallel processes; the results print in corpus order.
// 2. Runs new seeds, while those processes finish, until the time budget (default 5 s; a sweep, `npm run sim:sweep`, gives it
//    300 s) is spent, half of it on the claim demonstration (sim/demo.ts) and half on the whole
//    service (sim/service.ts); a positive budget runs at least one seed of each, however loaded
//    the machine.
// 3. Beside both, runs new seeds under faults for the same budget, at least one of each: the
//    whole service under every fault class (S5, sim/faulted.ts) and the workload with process
//    crashes (S6 with `crashes`, sim/workload/world.ts), each seed in two fresh processes at once
//    whose log hashes must match.
// The seeds are drawn from streams keyed by --key, which check.py sets to the content hash of the
// lane's inputs: the same inputs give the same seeds, so a pass caches like any check, and any
// failure replays from its seed alone.
// Every failure prints the exact command that replays it. PostgreSQL comes from DATABASE_URL (or
// SIM_DATABASE_URL). Exit status: 0 when everything held, 1 on a failure, 2 on misuse.
import { parseArgs } from 'node:util'
import { draw64 } from './coverage.ts'
import { Databases } from './explore.ts'
import { Random } from './random.ts'
import { sweeping } from './budget.ts'
import {
  corpusFile,
  loadCorpus,
  replayCorpus,
  runFresh,
  serviceReplay,
  tierOf,
  type ServiceRegression,
} from './regressions.ts'
import { holds, runService } from './service.ts'
import { Cluster } from './storage.ts'
import { replayCommand, runTrial, standard } from './trial.ts'

const { values } = parseArgs({
  options: {
    key: { type: 'string', default: '0' },
    budget: { type: 'string', default: '5' },
    corpus: { type: 'string', default: corpusFile },
  },
  strict: true,
})

const budget = Number(values.budget)
const hex = values.key.replace(/^0x/i, '').slice(0, 16)

if (!(budget >= 0) || !/^[\da-f]+$/i.test(hex)) {
  console.error('usage: node --import tsx sim/lane.ts --key HEX [--budget SECONDS] [--corpus FILE]')
  process.exit(2)
}

const url = process.env.DATABASE_URL ?? process.env.SIM_DATABASE_URL

if (!url) {
  console.error('set DATABASE_URL (or SIM_DATABASE_URL) to a PostgreSQL 18 server')
  process.exit(2)
}

type Scenario = 'claim' | 'service'

/** One new seed of a scenario: the properties it broke, the replay command and its log hash. */
const run: Record<
  Scenario,
  (seed: bigint, database: string) => Promise<[string[], string, string]>
> = {
  async claim(seed, database) {
    const trial = { seed, knobs: standard }
    const { failures, run } = await runTrial(cluster, trial, { database })
    return [failures, replayCommand(trial), run.hash]
  },
  async service(seed, database) {
    const result = await runService(cluster, seed, { database })
    // The service's properties (service.ts `holds`): the journey and lifecycle completed,
    // conservation held, the C2 guard never tripped and nothing errored.
    const failures = holds(result)
      ? []
      : [
          'the service properties',
          ...result.trips.map((t) => `guard trip ${t.what}`),
          ...result.errors.slice(0, 3),
        ]
    return [failures, `npm run sim -- --scenario service --seed ${seed}`, result.hash]
  },
}

const key = BigInt(`0x${hex}`)

// The lane's own wall clock, taken before any simulation patches the global one (guard.ts): the
// runs under faults are timed while an in-process simulation runs beside them.
const wall = performance.now.bind(performance)
const corpus = tierOf(loadCorpus(values.corpus), sweeping)
const cluster = await Cluster.open(url)
let failed = 0
const started = performance.now()

try {
  let fresh = ''
  const faulted = underFaults(url)
  const replayed = await replayCorpus(
    cluster,
    corpus,
    (r) => {
      if (!r.ok) {
        failed++
        console.log(`FAIL regression: ${r.message}`)
      }
    },
    { meanwhile: async () => void (fresh = await newSeeds()) },
  )
  const caught = replayed.filter((r) => r.ok && r.entry.expect === 'caught').length
  const fixed = replayed.filter((r) => r.ok && r.entry.expect === 'pass').length
  console.log(
    `regressions: ${replayed.length} replayed; ${caught} mutants still caught, ${fixed} ` +
      `failures still fixed (${((performance.now() - started) / 1000).toFixed(1)}s)`,
  )
  console.log(fresh)
  console.log(await faulted)
} finally {
  await cluster.close()
}

/**
 * New seeds under faults for the budget, at least one of each kind, each seed in two fresh
 * processes at once (a run patches process globals, so it needs a process of its own): the whole
 * service under every fault class, half of the points on (S5), and the workload with crashes
 * (S6). Returns the summary line.
 */
async function underFaults(postgres: string) {
  const stream = new Random(key).fork('faults')
  const begun = wall()
  const kinds = [
    (seed: bigint): ServiceRegression => ({ ...fresh(seed), scenario: 'faults', faults: {} }),
    (seed: bigint): ServiceRegression => ({
      ...fresh(seed),
      scenario: 'workload',
      knobs: { crashes: true },
    }),
  ]
  const seeds = kinds.map(() => 0)
  const due = () =>
    (wall() - begun) / 1000 < budget || (budget > 0 && seeds.some((n) => !n))

  await Promise.all(
    kinds.map(async (kind, i) => {
      while (due()) {
        const entry = kind(draw64(stream))
        const [one, two] = await Promise.all([runFresh(postgres, entry), runFresh(postgres, entry)])
        const failures = [...new Set([...one.failures, ...two.failures])]

        if (one.hash !== two.hash) failures.push(`determinism (log ${one.hash} then ${two.hash})`)

        seeds[i]!++

        if (failures.length) {
          failed++
          console.log(
            `FAIL ${entry.scenario} seed ${entry.seed} breaks ${failures.join(', ')}; ` +
              `replay: ${serviceReplay(entry)}`,
          )
        }
      }
    }),
  )

  const seconds = ((wall() - begun) / 1000).toFixed(1)
  return (
    `under faults: ${seeds[0]} whole-service and ${seeds[1]} crashing-workload seeds from key ` +
    `0x${hex}, each in two processes with identical logs, in ${seconds}s (budget ${budget}s)`
  )
}

/** A corpus-shaped entry for a new seed: it must hold. */
function fresh(seed: bigint) {
  return { seed: String(seed), broke: [] as string[], expect: 'pass', found: 'seed' } as const
}

/** New seeds for the budget; returns the summary line. */
async function newSeeds() {
  const streams = {
    claim: new Random(key).fork('claim'),
    service: new Random(key).fork('service'),
  }
  const spent = { claim: 0, service: 0 }
  const seeds = { claim: 0, service: 0 }
  const databases = new Databases(cluster)
  const fresh = performance.now()

  try {
    const due = () =>
      (performance.now() - fresh) / 1000 < budget ||
      (budget > 0 && (!seeds.claim || !seeds.service))

    while (due()) {
      // The scenario that has had less of the budget so far.
      const scenario: Scenario = spent.claim <= spent.service ? 'claim' : 'service'
      const seed = draw64(streams[scenario])
      const database = await databases.take()
      const begun = performance.now()
      let failures: string[]
      let replay: string
      let hash: string

      try {
        ;[failures, replay, hash] = await run[scenario](seed, database)
      } finally {
        await databases.drop(database)
      }

      // Determinism, mechanically, on every seed: the same seed from a fresh database must log
      // the same events, also while the heap churns under the second run in real time (storage.ts
      // `Cluster.churn`). (Sequential: a run's C2 guard patches process globals.)
      const second = await databases.take()
      const stop = await cluster.churn(second)

      try {
        const [, , again] = await run[scenario](seed, second)

        if (again !== hash) failures = [...failures, `determinism (log ${hash} then ${again})`]
      } finally {
        await stop()
        await databases.drop(second)
      }

      spent[scenario] += performance.now() - begun
      seeds[scenario]++

      if (failures.length) {
        failed++
        const record = scenario === 'claim' ? `; keep it as a regression: ${replay} --record` : ''
        console.log(
          `FAIL ${scenario} seed ${seed} breaks ${failures.join(', ')}; replay: ${replay}${record}`,
        )
      }
    }
  } finally {
    await databases.close()
  }

  const seconds = ((performance.now() - fresh) / 1000).toFixed(1)
  return (
    `new seeds: ${seeds.claim} claim and ${seeds.service} service from key 0x${hex}, each run ` +
    `twice with identical logs, in ${seconds}s (budget ${budget}s)`
  )
}

console.log(`simulation lane ${failed ? `FAILED: ${failed} failure(s)` : 'passed'}`)

if (failed)
  console.log(
    'A replay needs SIM_DATABASE_URL pointing at PostgreSQL 18 (the postgres:18.7-trixie image).',
  )

process.exitCode = failed ? 1 : 0
