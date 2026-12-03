// Drives the S7 exploration modes over the demonstration: bounded exhaustive
// interleavings (exhaustive.ts) and coverage-guided search (coverage.ts), each run on its own
// clone of the migrated template, plus a readable account of one run's interleaving.
import { Search, type SearchOptions } from './coverage.ts'
import {
  exhaustive,
  type ExhaustiveOptions,
  type ExhaustiveResult,
  type Scenario,
} from './exhaustive.ts'
import type { Cluster, Ran } from './storage.ts'
import { runTrial, type Trial, type TrialRun } from './trial.ts'

/** Clones the next database while the current run uses one. */
export class Databases {
  readonly cluster: Cluster
  #next: Promise<string> | undefined

  constructor(cluster: Cluster) {
    this.cluster = cluster
  }

  async take(): Promise<string> {
    const name = await (this.#next ?? this.cluster.create())
    this.#next = this.cluster.create()
    return name
  }

  drop(name: string) {
    return this.cluster.drop(name)
  }

  async close() {
    const next = this.#next
    this.#next = undefined
    await next?.then((name) => this.cluster.drop(name)).catch(() => {})
  }
}

// ------------------------------------------------------------------ exhaustive

export interface ExhaustiveRun extends ExhaustiveResult {
  trial: Trial
  seconds: number
}

/**
 * Every interleaving of `trial`'s workload (its seed fixes the workload: amounts and sleeps), up
 * to the options' bounds. Its schedule, if any, is ignored: the search chooses every step.
 */
export async function exhaustiveClaim(
  cluster: Cluster,
  trial: Trial,
  options: ExhaustiveOptions = {},
): Promise<ExhaustiveRun> {
  const databases = new Databases(cluster)
  const por = options.por ?? true
  const scenario: Scenario = {
    async run({ choose, observe, log }) {
      const database = await databases.take()

      try {
        const result = await runTrial(
          cluster,
          { ...trial, schedule: undefined },
          { database, choose, observe: por ? observe : undefined, log },
        )
        return result.failures
      } finally {
        await databases.drop(database)
      }
    },
  }
  const started = performance.now()

  try {
    const result = await exhaustive(scenario, options)
    return { ...result, trial, seconds: (performance.now() - started) / 1000 }
  } finally {
    await databases.close()
  }
}

// ------------------------------------------------------------------ coverage-guided

export interface ExploreOptions extends SearchOptions {
  runs: number
  stopOnFailure?: boolean
  onRun?: (run: TrialRun, index: number, search: Search) => void
}

export interface ExploreResult {
  runs: number
  /** Runs up to and including the first failing one. */
  firstFailure?: number | undefined
  failures: TrialRun[]
  corpus: number
  features: number
  seconds: number
}

export async function explore(cluster: Cluster, options: ExploreOptions): Promise<ExploreResult> {
  const databases = new Databases(cluster)
  const search = new Search(options)
  const failures: TrialRun[] = []
  const started = performance.now()
  let runs = 0
  let firstFailure: number | undefined

  try {
    while (runs < options.runs) {
      const trial = search.next()
      const database = await databases.take()
      let result: TrialRun

      try {
        result = await runTrial(cluster, trial, { database, keep: true, follow: true })
      } finally {
        await databases.drop(database)
      }

      runs++
      search.learn(result)
      options.onRun?.(result, runs, search)

      if (result.failures.length) {
        failures.push(result)
        firstFailure ??= runs

        if (options.stopOnFailure) break
      }
    }
  } finally {
    await databases.close()
  }

  return {
    runs,
    firstFailure,
    failures,
    corpus: search.corpus,
    features: search.features,
    seconds: (performance.now() - started) / 1000,
  }
}

// ------------------------------------------------------------------ explanation

/** A short name for a statement: `select mint_jobs for update skip locked`, `commit`, ... */
export function statementName(sql: string): string {
  const text = sql.replace(/\s+/g, ' ').trim()
  const first = /^\w+/.exec(text)?.[0]?.toUpperCase()

  if (first === 'BEGIN') return 'begin'

  if (first === 'COMMIT' || first === 'ROLLBACK') return first.toLowerCase()

  if (/pg_advisory_xact_lock/i.test(text)) return 'advisory lock'

  const write = /^(UPDATE|INSERT INTO|DELETE FROM) (\w+)/i.exec(text)

  if (write) return `${write[1]!.split(' ')[0]!.toLowerCase()} ${write[2]}`

  const table = /\bFROM (\w+)/i.exec(text)?.[1] ?? '?'
  const lock = !/FOR UPDATE/i.test(text)
    ? ''
    : /SKIP LOCKED/i.test(text)
      ? ' for update skip locked'
      : ' for update'
  return `select ${table}${lock}`
}

/** Replays `trial` and describes its interleaving, one line per actor action. */
export async function explain(cluster: Cluster, trial: Trial): Promise<string[]> {
  const names = new Map<string, string>()
  const result = await runTrial(cluster, trial, {
    keep: true,
    observe: (ran: Ran) => names.set(ran.stmt, statementName(ran.sql)),
  })

  const actors = new Map<string, string>()
  const txActors = new Map<string, string>()
  const lines: string[] = []
  const holders = (by: string) =>
    by
      .split(',')
      .map((tx) => `${txActors.get(tx) ?? '?'} (${tx})`)
      .join(', ')

  for (const e of result.events) {
    const stmt = String(e.data.stmt ?? '')
    const actor = String(e.data.actor ?? actors.get(stmt) ?? '?')
    const at = `t=${e.t}ms`

    if (e.kind === 'begin') txActors.set(String(e.data.tx), actor)
    else if (e.kind === 'send') {
      actors.set(stmt, actor)
      lines.push(`${at} ${actor} ${names.get(stmt) ?? stmt}`)
    } else if (e.kind === 'block')
      lines.push(
        `${at} ${actor} ${names.get(stmt)} waits for ${e.data.lock} ` +
          `held by ${holders(String(e.data.by))}`,
      )
    else if (e.kind === 'wake') lines.push(`${at} ${actor} ${names.get(stmt)} resumes`)
    else if (e.kind === 'claim') lines.push(`${at} ${actor} claims job ${e.data.job}`)
    else if (e.kind === 'fail') lines.push(`${at} ${actor} ${names.get(stmt)} fails ${e.data.code}`)
  }

  return lines
}
