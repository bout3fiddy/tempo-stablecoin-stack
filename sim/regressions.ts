// The regression corpus (S7): sim/regressions.json holds every trial that ever
// failed, with its scenario, knobs, mutant and schedule. `npm run sim -- ... --record` appends
// failing runs; the push check's simulation lane (sim/lane.ts) replays every entry.
//
// An entry found under a mutant expects the mutant to stay caught: the properties still see that
// bug on that schedule. An entry found on the real code expects it to pass: the bug stays fixed.
// A code change can move a seed's interleaving so that a mutant entry no longer reaches its bug;
// the lane then fails and says so, and a fresh witness is found and recorded the same way.
//
// Claim trials (S3) carry knobs, a mutant and a schedule. The whole-service scenarios hold real
// failures that must stay fixed, by seed and options: `issuance` (sim/issuance.ts), `workload`
// with its knobs (sim/workload/world.ts) and `faults` with its fault options (sim/faulted.ts).
//
// Each entry has a tier. The push lane replays the `push` tier: every claim trial and one witness
// per distinct trigger of a finding; a sweep (SIM_SWEEP=1, sim/budget.ts) replays the `sweep`
// tier too. Claim trials replay here, in order; whole-service entries replay in parallel, each
// in a fresh process on its own database (sim/replay.ts), and report in corpus order.
import { spawn } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { mutants, type Mutant } from './demo.ts'
import { Databases } from './explore.ts'
import { faultHolds, runFaulted } from './faulted.ts'
import type { FaultOptions } from './faults.ts'
import { runIssuance } from './issuance.ts'
import { formatSchedule, parseSchedule } from './schedule.ts'
import type { Cluster } from './storage.ts'
import { replayCommand, runTrial, type Knobs, type Trial, type TrialRun } from './trial.ts'
import type { WorkloadKnobs } from './workload/plan.ts'
import { passed, runWorkload } from './workload/world.ts'

export const corpusFile = fileURLToPath(new URL('./regressions.json', import.meta.url))

interface Entry {
  seed: string
  /** The properties it broke when found. */
  broke: string[]
  /** `caught`: the mutant must stay caught. `pass`: a real failure that must stay fixed. */
  expect: 'caught' | 'pass'
  /** The mode that found it. */
  found: 'seed' | 'exhaustive' | 'explore'
  /** What it witnessed, for the reader (a finding's name). */
  note?: string
  /** `push`: the push lane replays it; `sweep`: only a sweep does. Default `push`. */
  tier?: 'push' | 'sweep'
}

export interface ClaimRegression extends Entry {
  scenario: 'claim'
  knobs: Knobs
  mutant?: Mutant
  schedule?: string
}

export type ServiceRegression = Entry &
  (
    | { scenario: 'issuance' }
    | { scenario: 'workload'; knobs?: Partial<WorkloadKnobs> }
    | { scenario: 'faults'; faults?: FaultOptions }
  )

export type Regression = ClaimRegression | ServiceRegression

const scenarios = ['claim', 'issuance', 'workload', 'faults']

export function loadCorpus(file = corpusFile): Regression[] {
  let text: string

  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []

    throw error
  }

  const entries = JSON.parse(text) as Regression[]

  for (const entry of entries) {
    if (!scenarios.includes(entry.scenario)) throw new Error(`unknown scenario ${entry.scenario}`)

    if (entry.scenario !== 'claim' && entry.expect !== 'pass')
      throw new Error(`a ${entry.scenario} regression holds a real failure: expect pass`)

    if (entry.tier !== undefined && !['push', 'sweep'].includes(entry.tier))
      throw new Error(`unknown tier ${entry.tier}`)

    if (entry.scenario === 'claim' && entry.mutant && !(entry.mutant in mutants))
      throw new Error(`unknown mutant ${entry.mutant}`)
  }

  return entries
}

export function trialOf(entry: ClaimRegression): Trial {
  return {
    seed: BigInt(entry.seed),
    knobs: entry.knobs,
    mutant: entry.mutant,
    schedule: entry.schedule === undefined ? undefined : parseSchedule(entry.schedule),
  }
}

const identity = (e: Regression) =>
  e.scenario === 'claim'
    ? [e.scenario, e.seed, e.knobs.workers, e.knobs.mintJobs, e.knobs.horizonMs]
        .concat([e.mutant ?? '', e.schedule ?? ''])
        .join('|')
    : [e.scenario, e.seed, JSON.stringify('knobs' in e ? e.knobs : 'faults' in e ? e.faults : {})]
        .join('|')

/** Appends each failing run not already in the corpus. Returns how many were added. */
export function recordFailures(
  runs: ReadonlyArray<Pick<TrialRun, 'trial' | 'failures'>>,
  found: Regression['found'],
  file = corpusFile,
): number {
  const entries = loadCorpus(file)
  const known = new Set(entries.map(identity))
  let added = 0

  for (const { trial, failures } of runs) {
    if (!failures.length) continue

    const entry: Regression = {
      scenario: 'claim',
      seed: String(trial.seed),
      knobs: { ...trial.knobs },
      ...(trial.mutant ? { mutant: trial.mutant } : {}),
      ...(trial.schedule ? { schedule: formatSchedule(trial.schedule) } : {}),
      broke: [...failures],
      expect: trial.mutant ? 'caught' : 'pass',
      found,
      tier: 'push',
    }

    if (known.has(identity(entry))) continue

    known.add(identity(entry))
    entries.push(entry)
    added++
  }

  if (added) {
    const scratch = `${file}.${process.pid}`
    writeFileSync(scratch, `${JSON.stringify(entries, null, 2)}\n`)
    renameSync(scratch, file)
  }

  return added
}

/** Whether a replay of `entry` with these failures meets its expectation. */
export function meets(entry: Regression, failures: readonly string[]): boolean {
  return entry.expect === 'pass'
    ? failures.length === 0
    : entry.broke.some((property) => failures.includes(property))
}

/** The command that replays a whole-service entry. */
export function serviceReplay(entry: ServiceRegression) {
  const args = ['--scenario', entry.scenario, '--seed', entry.seed]

  if (entry.scenario === 'workload') {
    const k = entry.knobs ?? {}

    for (const name of ['actors', 'operations', 'concurrency'] as const)
      if (k[name] !== undefined) args.push(`--${name}`, String(k[name]))

    if (k.adversity === false) args.push('--calm')

    if (k.databaseFaults) args.push('--db-faults')

    if (k.crashes) args.push('--crashes')
  } else if (entry.scenario === 'faults') {
    const f = entry.faults ?? {}

    if (f.classes) args.push('--faults', f.classes.join(',') || 'none')

    if (f.enable !== undefined) args.push('--enable', String(f.enable))

    if (f.faultMs !== undefined) args.push('--fault-ms', String(f.faultMs))
  }

  return `npm run sim -- ${args.join(' ')}`
}

/** The entries a lane replays: the push tier, or every entry in a sweep. */
export const tierOf = (entries: readonly Regression[], sweep: boolean) =>
  entries.filter((e) => sweep || (e.tier ?? 'push') === 'push')

/**
 * One replay of a whole-service entry: the properties it broke ([] when it held), and its event-log
 * hash, equal for equal entries in fresh processes.
 */
export async function replayService(
  cluster: Cluster,
  entry: ServiceRegression,
  database: string,
): Promise<{ failures: string[]; hash: string }> {
  const seed = BigInt(entry.seed)

  if (entry.scenario === 'issuance') {
    const run = await runIssuance(cluster, seed, { database })
    return { failures: run.violations, hash: run.hash }
  }

  if (entry.scenario === 'workload') {
    const run = await runWorkload(cluster, seed, { database, knobs: entry.knobs ?? {} })
    const failures = passed(run)
      ? []
      : [
          ...new Set(run.violations.map((v) => `${v.checker}/${v.property}`)),
          ...run.trips.map((t) => `guard trip ${t.what}`),
          ...run.errors,
        ]
    return { failures, hash: run.hash }
  }

  const run = await runFaulted(cluster, seed, { database, faults: entry.faults })
  const failures = faultHolds(run) ? [] : [...new Set(run.violations.map((v) => v.property))]
  return { failures, hash: run.hash }
}

export interface Replayed {
  entry: Regression
  /** The claim trial (claim entries only). */
  trial?: Trial | undefined
  /** The command that replays it. */
  replay: string
  failures: string[]
  ok: boolean
  /** What to tell the developer when it is not ok. */
  message?: string | undefined
}

/** How a replay with these failures reads: whether it meets its expectation, and its replay. */
function judge(entry: Regression, failures: string[]): Replayed {
  const trial = entry.scenario === 'claim' ? trialOf(entry) : undefined
  const ok = meets(entry, failures)
  const replay = trial ? replayCommand(trial) : serviceReplay(entry as ServiceRegression)
  const message = ok
    ? undefined
    : entry.expect === 'pass'
      ? `breaks ${failures.join(', ')} again (found by ${entry.found}); replay: ${replay}`
      : `mutant ${(entry as ClaimRegression).mutant} is no longer caught here (it broke ` +
        `${entry.broke.join(', ')} when recorded): the interleaving moved. Record a new ` +
        `witness (npm run sim -- --explore 2000 --mutant ` +
        `${(entry as ClaimRegression).mutant} --stop --record), then remove this entry; ` +
        `replay: ${replay}`
  return { entry, trial, replay, failures, ok, message }
}

/** What sim/replay.ts prints: the properties the replay broke, its log hash and its duration. */
export interface Ran {
  failures: string[]
  hash: string
  ms: number
}

/** Replays one whole-service entry in a fresh process (sim/replay.ts): its failures. */
async function replayFresh(url: string, entry: ServiceRegression): Promise<string[]> {
  return (await runFresh(url, entry)).failures
}

/**
 * Runs one whole-service entry in a fresh process (sim/replay.ts) against PostgreSQL at `url`. A
 * process that could not run reports that as its failure, with no hash.
 */
export function runFresh(url: string, entry: ServiceRegression): Promise<Ran> {
  const script = fileURLToPath(new URL('./replay.ts', import.meta.url))
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', script, JSON.stringify(entry)], {
      env: { ...process.env, SIM_DATABASE_URL: url },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
    proc.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk))
    // A replay that could not run is a failure too, with the error it printed, on one line.
    const broken = (why: string) => {
      const said = err.split('\n').find((line) => /^\w*Error\b/.test(line)) ?? err.slice(-200)
      resolve({ failures: [`the replay process ${why} (${said.trim()})`], hash: '', ms: 0 })
    }
    proc.on('error', (error) => broken(error.message))
    proc.on('close', (code) => {
      const line = out.trim().split('\n').at(-1) ?? ''

      if (code === 0 && line.startsWith('{')) resolve(JSON.parse(line) as Ran)
      else broken(`exited ${code}`)
    })
  })
}

export interface ReplayOptions {
  /** Processes for whole-service entries. Default: the available parallelism, at most 8. */
  jobs?: number
  /** In-process work to do once the claim trials are done, while those processes still run. */
  meanwhile?: () => Promise<void>
}

/**
 * Replays `entries` and reports each in corpus order, once it and every entry before it are done.
 * Claim trials run here, one after another, each on a fresh clone of the template; whole-service
 * entries run `jobs` at a time beside them, each in a fresh process on its own database.
 */
export async function replayCorpus(
  cluster: Cluster,
  entries: readonly Regression[],
  onEach?: (replayed: Replayed) => void,
  options: ReplayOptions = {},
): Promise<Replayed[]> {
  const jobs = Math.max(1, options.jobs ?? Math.min(8, availableParallelism()))
  const results: (Replayed | undefined)[] = entries.map(() => undefined)
  let reported = 0
  const report = () => {
    while (reported < entries.length && results[reported]) onEach?.(results[reported++]!)
  }
  const services = entries.flatMap((e, i) => (e.scenario === 'claim' ? [] : [i]))
  let next = 0
  const worker = async () => {
    while (next < services.length) {
      const i = services[next++]!
      const entry = entries[i] as ServiceRegression
      results[i] = judge(entry, await replayFresh(cluster.url, entry))
      report()
    }
  }
  const parallel = Promise.all(Array.from({ length: Math.min(jobs, services.length) }, worker))
  const databases = new Databases(cluster)

  try {
    for (const [i, entry] of entries.entries()) {
      if (entry.scenario !== 'claim') continue

      const database = await databases.take()

      try {
        results[i] = judge(entry, (await runTrial(cluster, trialOf(entry), { database })).failures)
      } finally {
        await databases.drop(database)
      }

      report()
    }

    await databases.close()
    await options.meanwhile?.()
  } finally {
    await databases.close()
    await parallel
  }

  return results as Replayed[]
}
