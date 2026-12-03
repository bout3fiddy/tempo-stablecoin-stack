// One replayable run of the demonstration (S7): a seed, the workload knobs, an
// optional SQL mutant and an optional forced schedule. Every exploration mode produces trials, the
// regression corpus stores them, and replayCommand prints the exact command that reruns one.
import { runClaim, violations, type ClaimRun, type Mutant } from './demo.ts'
import { EventLog, type Event } from './log.ts'
import { Follow, formatSchedule, type Schedule } from './schedule.ts'
import type { Chooser, Simulator } from './scheduler.ts'
import type { Cluster, Ran } from './storage.ts'

export interface Knobs {
  workers: number
  mintJobs: number
  /** Workers stop polling once virtual time passes this. */
  horizonMs: number
}

/** The standard demonstration: three workers, three funded jobs, three virtual seconds. */
export const standard: Knobs = { workers: 3, mintJobs: 3, horizonMs: 3_000 }

/** Exhaustive mode's default: two workers race one funded job, one claim attempt each. */
export const small: Knobs = { workers: 2, mintJobs: 1, horizonMs: 1 }

export interface Trial {
  seed: bigint
  knobs: Knobs
  mutant?: Mutant | undefined
  /** Forced choices, then a stream; absent: the seed's own scheduling stream. */
  schedule?: Schedule | undefined
}

export interface TrialRun {
  trial: Trial
  run: ClaimRun
  /** Names of the properties the run broke. */
  failures: string[]
  /** The branching choices the run made (recorded whenever a schedule or `follow` was asked). */
  follow?: Follow | undefined
  /**
   * The trial that replays this run exactly: the trial itself when it has no schedule, otherwise
   * the seed with every branching choice the run made.
   */
  replay: Trial
  /** Every event, when `keep` was asked. */
  events: readonly Event[]
}

export interface TrialOptions {
  /** A database already cloned from the template; created and dropped otherwise. */
  database?: string | undefined
  /** Keep the events in memory (signatures, explanations). */
  keep?: boolean | undefined
  /** Record the branching choices even without a schedule. */
  follow?: boolean | undefined
  /** Write each log line here. */
  sink?: ((line: string) => void) | undefined
  /** Overrides the schedule with another chooser (exhaustive mode). */
  choose?: ((sim: Simulator) => Chooser) | undefined
  observe?: ((ran: Ran) => void) | undefined
  log?: EventLog
}

export async function runTrial(
  cluster: Cluster,
  trial: Trial,
  options: TrialOptions = {},
): Promise<TrialRun> {
  const log = options.log ?? new EventLog({ keep: options.keep, sink: options.sink })
  const follow =
    !options.choose && (trial.schedule || options.follow)
      ? new Follow(trial.schedule ?? { prefix: [] }, trial.seed)
      : undefined
  const run = await runClaim(cluster, trial.seed, {
    workers: trial.knobs.workers,
    jobs: trial.knobs.mintJobs,
    horizonMs: trial.knobs.horizonMs,
    mutant: trial.mutant,
    log,
    database: options.database,
    choose: options.choose ?? (follow && ((sim) => follow.chooser(() => sim.step))),
    observe: options.observe,
  })
  const replay =
    follow && trial.schedule ? { ...trial, schedule: { prefix: [...follow.choices] } } : trial
  return { trial, run, failures: violations(run), follow, replay, events: log.events }
}

const sameKnobs = (a: Knobs, b: Knobs) =>
  a.workers === b.workers && a.mintJobs === b.mintJobs && a.horizonMs === b.horizonMs

/** Command-line arguments that rerun `trial` (knobs only where they differ from the standard). */
export function trialArgs(trial: Trial): string[] {
  const { knobs } = trial
  const args = ['--seed', String(trial.seed)]

  if (!sameKnobs(knobs, standard))
    args.push(
      '--workers',
      String(knobs.workers),
      '--mint-jobs',
      String(knobs.mintJobs),
      '--horizon',
      String(knobs.horizonMs),
    )

  if (trial.mutant) args.push('--mutant', trial.mutant)

  if (trial.schedule && (trial.schedule.prefix.length || trial.schedule.key !== undefined))
    args.push('--schedule', formatSchedule(trial.schedule))

  return args
}

/** The exact command that replays `trial` and prints its verdict. */
export function replayCommand(trial: Trial): string {
  return ['npm run sim --', ...trialArgs(trial)].join(' ')
}
