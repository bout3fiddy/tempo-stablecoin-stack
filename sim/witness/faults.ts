// Witnesses of the fault suite (sim/faults/), one per mutant class of sim/faults.ts: seeds on
// which, with every point of the class's faults on,
//   - each mutant of the class is caught by its property while the real code keeps that property
//     on the same seed (`mutants`: the seed pinned for each);
//   - the real runs of the pinned seeds together fire every point of the class the plan counts
//     (`seeds`: every seed whose real run the witness needs, the mutants' seeds included).
// The disk class has no points of its own: process deaths, the crash class's faults, expose its
// mutant.
//
// The sweep's searches keep the setting the properties had before they were pinned: a 300 s fault
// phase and the 300 s liveness bound. A pinned witness runs a cheaper one (`witnessSetting`), so a
// class costs one real run per pinned seed and one run per mutant on every push. Each witness run
// is its own replay command in a fresh process, so a class's runs proceed side by side: one
// process holds one simulated run at a time, and a run mostly waits on PostgreSQL round trips.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Violation } from '../faulted.ts'
import {
  catalogue,
  faultMutants,
  pointNames,
  type FaultClass,
  type FaultMutant,
  type FaultOptions,
  type MutantClass,
  type PointName,
} from '../faults.ts'
import type { Witness } from '../witnesses.ts'

/** Every class that has a witness, in a fixed order. */
export const witnessClasses = ['crash', 'disk', 'database', 'chain', 'clock'] as const

/** The properties each mutant breaks; the real code must keep them on the same seed. */
export const caughtBy: Record<FaultMutant, Violation['property'][]> = {
  'payout-blind-lookup': ['liveness'],
  'create-blind-idempotency': ['liveness', 'idempotency'],
  'settle-on-latest': ['finality'],
  'wall-clock-durations': ['progress'],
  'ack-before-commit': ['durability'],
}

/** The fault class whose faults run for `kind`: process deaths expose the disk class. */
export const faultsOf = (kind: MutantClass): FaultClass => (kind === 'disk' ? 'crash' : kind)

/** The sweep's setting for a fault class, as the properties had it before they were pinned. */
export const sweepSetting = (kind: FaultClass) => ({
  faults: { classes: [kind], enable: 1, faultMs: 300_000 } satisfies FaultOptions,
  boundMs: 300_000,
})

/**
 * A pinned witness's setting. Every point of the class's faults is on, as in the sweep, but:
 * - the liveness bound is 120 s, about twice the largest worker backoff (faulted.ts
 *   `progressLimitMs`), so a worker may sleep through one after the heal. A mutant caught on
 *   liveness then fails two minutes after the heal instead of five, and a real run that keeps
 *   the 120 s bound keeps the 300 s one.
 * - the database and disk classes heal after 60 s. Their 300 s runs cost several times more (the
 *   database class restarts the service every ten virtual seconds), and one minute reaches the
 *   database points and both mutants. The crash class keeps 300 s because the payout it must
 *   crash comes late in the journey; the chain and clock classes keep it because their mutants
 *   are caught far more often in five minutes than in one.
 */
export const witnessSetting = (kind: MutantClass) => ({
  faults: {
    classes: [faultsOf(kind)],
    enable: 1,
    faultMs: kind === 'database' || kind === 'disk' ? 60_000 : 300_000,
  } satisfies FaultOptions,
  boundMs: 120_000,
})

export type Setting = ReturnType<typeof witnessSetting>

/** Points of `kind` the plan counts: chain points fire inside the chain, timer races are a knob. */
export const reachable = (kind: MutantClass): PointName[] =>
  pointNames.filter(
    (p) => catalogue[p].class === kind && !p.startsWith('chain.') && p !== 'clock.timerRace',
  )

export const mutantsOf = (kind: MutantClass): FaultMutant[] =>
  (Object.keys(faultMutants) as FaultMutant[]).filter((m) => faultMutants[m].class === kind)

/** What a fault run showed, as `npm run sim -- --scenario faults --json` reports it. */
export interface Ran {
  seed: string
  statements: number
  /** The properties it broke, comma-separated, or `none`. */
  violated: string
  /** How often each point fired, for the points that did. */
  fired: Partial<Record<PointName, number>>
}

/** Whether `run` breaks a property `mutant` breaks. */
export const hit = (mutant: FaultMutant, run: Ran) =>
  run.violated.split(',').some((p) => caughtBy[mutant].includes(p as Violation['property']))

/** The arguments of sim/cli.ts that run `seed` in `setting`. */
function runArgs(seed: bigint, setting: Setting, mutant?: string): string[] {
  const { classes, enable, faultMs } = setting.faults
  return ['--scenario', 'faults', '--faults', classes.join(','), '--enable', String(enable)]
    .concat(['--fault-ms', String(faultMs), '--bound-ms', String(setting.boundMs)])
    .concat(['--seed', String(seed)], mutant ? ['--mutant', mutant] : [])
}

const replay = (args: string[]) => ['npm run sim --', ...args].join(' ')

/** The exact command that replays a run of `seed` in `setting`. */
export const replayCommand = (seed: bigint, setting: Setting, mutant?: string) =>
  replay(runArgs(seed, setting, mutant))

/**
 * Fault runs, each (setting, seed, mutant) made once, as its replay command in a fresh process
 * against PostgreSQL at `url`: a real run serves the reachability witness and every mutant pinned
 * to its seed, and runs asked for together proceed in parallel.
 */
export class ClassRuns {
  readonly url: string
  readonly #runs = new Map<string, Promise<Ran>>()

  constructor(url: string) {
    this.url = url
  }

  run(seed: bigint, setting: Setting, mutant?: FaultMutant): Promise<Ran> {
    const args = runArgs(seed, setting, mutant)
    const key = args.join(' ')
    let run = this.#runs.get(key)

    if (!run) {
      run = this.#fresh(args)
      this.#runs.set(key, run)
    }

    return run
  }

  #fresh(args: string[]): Promise<Ran> {
    const cli = fileURLToPath(new URL('../cli.ts', import.meta.url))
    return new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ['--import', 'tsx', cli, ...args, '--json'], {
        env: { ...process.env, SIM_DATABASE_URL: this.url },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
      proc.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk))
      proc.on('error', reject)
      proc.on('close', (code) => {
        // Exit status 1 is a run that broke a property, as a caught mutant does.
        const line = out.trim().split('\n').at(-1) ?? ''

        if ((code === 0 || code === 1) && line.startsWith('{')) resolve(JSON.parse(line) as Ran)
        else reject(new Error(`${replay(args)} exited ${code}: ${err.slice(-2000)}`))
      })
    })
  }
}

export interface ClassWitness {
  /** Seeds whose real runs the witness needs; together they fire every reachable point. */
  seeds: string[]
  /** The seed that catches each mutant of the class. */
  mutants: Partial<Record<FaultMutant, string>>
}

/** A failure of the real code on a witness seed: to fix, never to refresh. */
export class RealFailure extends Error {
  constructor(mutant: FaultMutant, run: Ran, setting: Setting) {
    super(
      `the real code breaks ${caughtBy[mutant].join(' or ')} under ` +
        `${setting.faults.classes.join(', ')} faults on seed ${run.seed} (it breaks ` +
        `${run.violated}); replay: ${replayCommand(BigInt(run.seed), setting)}`,
    )
    this.name = 'RealFailure'
  }
}

/** Why the pinned seed no longer catches `mutant`; throws if the real code breaks there. */
export async function mutantProblems(
  runs: ClassRuns,
  kind: MutantClass,
  mutant: FaultMutant,
  witness: ClassWitness,
): Promise<string[]> {
  const setting = witnessSetting(kind)
  const pinnedSeed = witness.mutants[mutant]

  if (pinnedSeed === undefined) return [`no seed is pinned for ${mutant}`]

  const seed = BigInt(pinnedSeed)
  const [caught, real] = await Promise.all([
    runs.run(seed, setting, mutant),
    runs.run(seed, setting),
  ])

  if (hit(mutant, real)) throw new RealFailure(mutant, real, setting)

  if (hit(mutant, caught)) return []

  return [
    `${mutant} no longer breaks ${caughtBy[mutant].join(' or ')} on seed ${seed} ` +
      `(it breaks ${caught.violated}; replay: ${replayCommand(seed, setting, mutant)})`,
  ]
}

/** Why the real runs of the pinned seeds no longer fire every reachable point of `kind`. */
export async function reachProblems(
  runs: ClassRuns,
  kind: MutantClass,
  witness: ClassWitness,
): Promise<string[]> {
  const setting = witnessSetting(kind)
  const real = await Promise.all(witness.seeds.map((seed) => runs.run(BigInt(seed), setting)))
  const fired = new Set(real.flatMap((run) => Object.keys(run.fired)))
  const missing = reachable(kind).filter((p) => !fired.has(p))
  return missing.length
    ? [`the real runs of seeds ${witness.seeds.join(', ')} no longer fire ${missing.join(', ')}`]
    : []
}

/**
 * A refresh tries at least `candidates` seeds and pins the cheapest witness among them; it gives
 * up after `limit` seeds without one.
 */
export const faultSearch = { candidates: 8, limit: 24 }

/** What one seed's runs show: the points its real run fired, the mutants it catches, and costs. */
interface Candidate {
  seed: bigint
  fired: Set<string>
  /** Statements of the real run. */
  cost: number
  /** Statements of each mutant's run, for the mutants it catches where the real code passes. */
  catches: Map<FaultMutant, number>
}

/**
 * The cheapest witness among `found`: at most three seeds whose real runs fire every point and
 * that catch every mutant, costed in statements (deterministic, unlike time).
 */
function cheapest(kind: MutantClass, found: readonly Candidate[]): ClassWitness | undefined {
  let best: { cost: number; witness: ClassWitness } | undefined
  const visit = (chosen: Candidate[]) => {
    const fired = new Set(chosen.flatMap((c) => [...c.fired]))

    if (reachable(kind).some((p) => !fired.has(p))) return

    const mutants: ClassWitness['mutants'] = {}
    let cost = chosen.reduce((n, c) => n + c.cost, 0)

    for (const mutant of mutantsOf(kind)) {
      const by = chosen
        .filter((c) => c.catches.has(mutant))
        .sort((a, b) => a.catches.get(mutant)! - b.catches.get(mutant)!)[0]

      if (!by) return

      mutants[mutant] = String(by.seed)
      cost += by.catches.get(mutant)!
    }

    if (!best || cost < best.cost)
      best = { cost, witness: { seeds: chosen.map((c) => String(c.seed)), mutants } }
  }

  for (const [i, a] of found.entries()) {
    visit([a])

    for (const [j, b] of found.entries()) {
      if (j <= i) continue

      visit([a, b])

      for (const c of found.slice(j + 1)) visit([a, b, c])
    }
  }

  return best?.witness
}

export function faultWitness(kind: MutantClass, runs: ClassRuns): Witness<ClassWitness> {
  const setting = witnessSetting(kind)
  const mutants = mutantsOf(kind)
  const reach = reachable(kind).length ? ', and the real runs fire every point' : ''
  return {
    id: `faults/${kind}`,
    claim:
      `a set of seeds on which, with every ${faultsOf(kind)} point on, ${mutants.join(' and ')} ` +
      `${mutants.length > 1 ? 'are' : 'is'} caught while the real code keeps the property${reach}`,
    async confirm(_, witness) {
      const problems = await Promise.all([
        ...mutants.map((mutant) => mutantProblems(runs, kind, mutant, witness)),
        reachProblems(runs, kind, witness),
      ])
      return problems.flat()
    },
    // The real code and every mutant on each consecutive seed, side by side; then the cheapest
    // witness among the first `candidates` seeds, or among more if those have none.
    async search(_, from) {
      const found: Candidate[] = []

      for (let i = 0; i < faultSearch.limit; i++) {
        const seed = from + BigInt(i)
        const [real, ...caught] = await Promise.all([
          runs.run(seed, setting),
          ...mutants.map((mutant) => runs.run(seed, setting, mutant)),
        ])
        const catches = new Map<FaultMutant, number>()

        for (const [j, mutant] of mutants.entries())
          if (!hit(mutant, real) && hit(mutant, caught[j]!))
            catches.set(mutant, caught[j]!.statements)

        const fired = new Set(Object.keys(real.fired))
        found.push({ seed, fired, cost: real.statements, catches })
        const witness = found.length >= faultSearch.candidates && cheapest(kind, found)

        if (witness) return witness
      }

      return undefined
    },
  }
}
