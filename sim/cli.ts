// npm run sim -- --seed S                 run the demonstration; print the seed and log hash
// npm run sim -- --seed S --log FILE      also write the event log
// npm run sim -- --seed S --explain       also print the interleaving, one actor action per line
// npm run sim -- --seed S --schedule P    replay a forced schedule (exhaustive or explored runs)
// npm run sim -- --seed S --determinism   run the seed in two fresh processes, the second with
//                                          its heap churned; fail on a mismatch
// npm run sim -- --seed S --vacuum        churn each seed database's heap in real time
// npm run sim -- --seeds N [--from S]     run N consecutive seeds; report seeds per second
//   [--jobs J]                            ... split across J processes
//   [--determinism]                       ... twice, in two fresh processes; compare every hash
// npm run sim -- --exhaustive             every interleaving of a small workload (S7), from the
//   [--seed S] [--depth D] [--no-por]     workload of seed S (default 1); branch only at the first
//   [--max-runs N] [--stop]               D branching steps; without partial-order reduction
// npm run sim -- --explore N [--from K]   N coverage-guided runs from search key K (S7)
//   [--random]                            ... uniformly random seeds instead (the baseline)
//   [--trials T --jobs J] [--compare]     ... T independent searches in J processes; runs to the
//                                         first failure of each; --compare runs both kinds
//   [--vary] [--stop]                     ... also mutate the workload knobs; stop at a failure
// npm run sim -- --regressions            replay every tier of sim/regressions.json (the push check
//                                         replays the push tier, a sweep every tier)
// npm run sim -- --witnesses all|IDS      confirm the pinned witnesses of sim/witnesses.json
//   [--refresh] [--from S]                (sim/witnesses.ts): IDS are suites or suite/key ids,
//   [--witness-file FILE]                 comma-separated; --refresh searches afresh, from seed S
//                                         (default 1), for each that drifted and pins the result
// --scenario claim|service|faults|workload|issuance|outbox|<domain> picks the workload of --seed
// and --seeds
// (default claim):
//   claim    S3: issuer workers race to claim funded mint jobs (sim/demo.ts);
//            --mutant drop-skip-locked|drop-for-update|short-lease applies a SQL mutant to the
//            claim; --workers W --mint-jobs J --horizon MS size it (default 3, 3, 3000;
//            --exhaustive: 2, 1, 1). The S7 modes (--schedule, --explain, --exhaustive,
//            --explore, --regressions, --record) explore this scenario.
//   service  S2: the whole service, driven through HTTP and worker steps (sim/service.ts);
//            --leak real-clock|real-timer|real-listener|real-rpc hands the service one production
//            port, which the C2 guard must catch (the run then fails);
//   faults   S5: the whole service under seeded faults, crashes and restarts (sim/faulted.ts);
//            --faults all|none|crash,database,chain,clock picks the classes (default all), each
//            point on with probability --enable P (default 0.5; 1 = every point), healing after
//            --fault-ms MS of virtual time (default 60000), --without P,Q turns points off;
//            --mutant <fault mutant> runs a mutant (sim/faults.ts), by default with every point
//            of its class on; --bound-ms MS sets the liveness bound after heal (default 300000);
//   workload S6: client browsers, an operator and the bank's auditor drive the whole service under
//            chain faults and lost responses, then the history checkers judge the run
//            (sim/workload/world.ts, sim/checkers.ts). Knobs: --actors N --operations N
//            --concurrency N, --calm (no adversity), --db-faults (S5's database fault class
//            too), --crashes (S5's crash class: the service dies and restarts mid-workload)
//            too), --bound-ms MS (the liveness bound, default 240000); --mutant
//            duplicate-credit|redirected-mint switches on a service mutant
//            (sim/workload/mutants.ts) the checkers must catch;
//   issuance deposits through a seeded fault plan aimed at the issuer lane, then a heal; every
//            deposit must mint exactly once within the bound (sim/issuance.ts); --mutant
//            early-retry|new-reference breaks the issuer retry, --bound-ms MS (default 300000);
//   outbox   two or three broadcasters race over the real issuer and outbox, stopping past their
//            leases and losing commit acknowledgements (sim/outbox.ts); --mutant
//            stale-may-send|claim-ignores-lease|stale-finish|issuer-rebind|blind-lookup.
// --scenario <domain> (sim/domain/scenarios.ts: identity, history, payments, redemption-race,
//            relay-handoff) runs a domain scenario of S8a; --mutant M switches on one of its mutants,
//            --db-faults its database faults where it has them.
// --record appends failing runs to sim/regressions.json (exhaustive: the first failing one);
// --corpus FILE uses another corpus file for --record and --regressions.
// PostgreSQL comes from SIM_DATABASE_URL (or DATABASE_URL); each run gets a private database.
// Exit status: 0 when every property held, 1 when one failed (a mutant was caught), 2 on misuse.
import { spawn } from 'node:child_process'
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { draw64 } from './coverage.ts'
import { mutants, type ClaimRun, type Mutant } from './demo.ts'
import { exhaustiveClaim, explain, explore, type ExploreResult } from './explore.ts'
import { EventLog } from './log.ts'
import { parseSeed, Random } from './random.ts'
import { corpusFile, loadCorpus, recordFailures, replayCorpus } from './regressions.ts'
import { formatSchedule, parseSchedule } from './schedule.ts'
import {
  conserved,
  holds as serviceHolds,
  leaks,
  runService,
  type Leak,
  type ServiceRun,
} from './service.ts'
import {
  holds as issuanceHolds,
  issuanceMutants,
  runIssuance,
  type IssuanceMutant,
  type IssuanceRun,
} from './issuance.ts'
import { broken, outboxMutants, runOutbox, type OutboxMutant, type OutboxRun } from './outbox.ts'
import { Cluster } from './storage.ts'
import { checkWitnesses, select, witnesses } from './witness/index.ts'
import { witnessFile } from './witnesses.ts'
import { checkerNames } from './checkers.ts'
import { domainNames, domainScenarios, isDomain, type DomainName, type DomainRun } from './domain/scenarios.ts'
import { mutantNames, serviceMutants, type MutantName } from './workload/mutants.ts'
import { defaultKnobs, type WorkloadKnobs } from './workload/plan.ts'
import { passed, runWorkload, type WorkloadRun } from './workload/world.ts'
import { faultHolds, mutantFaults, runFaulted, type FaultRun } from './faulted.ts'
import {
  faultClasses,
  faultMutants,
  pointNames,
  type FaultClass,
  type FaultMutant,
  type FaultOptions,
} from './faults.ts'
import {
  replayCommand,
  runTrial,
  small,
  standard,
  trialArgs,
  type Knobs,
  type Trial,
  type TrialRun,
} from './trial.ts'

const builtIn = ['claim', 'service', 'faults', 'workload', 'issuance', 'outbox'] as const
const scenarios: readonly string[] = [...builtIn, ...domainNames]
type Scenario = (typeof builtIn)[number] | DomainName

const { values } = parseArgs({
  options: {
    seed: { type: 'string' },
    seeds: { type: 'string' },
    from: { type: 'string' },
    jobs: { type: 'string', default: '1' },
    determinism: { type: 'boolean', default: false },
    scenario: { type: 'string', default: 'claim' },
    mutant: { type: 'string' },
    leak: { type: 'string' },
    faults: { type: 'string' },
    enable: { type: 'string' },
    'fault-ms': { type: 'string' },
    without: { type: 'string' },
    log: { type: 'string' },
    json: { type: 'boolean', default: false },
    explain: { type: 'boolean', default: false },
    schedule: { type: 'string' },
    workers: { type: 'string' },
    'mint-jobs': { type: 'string' },
    horizon: { type: 'string' },
    exhaustive: { type: 'boolean', default: false },
    depth: { type: 'string' },
    'no-por': { type: 'boolean', default: false },
    'max-runs': { type: 'string' },
    vacuum: { type: 'boolean', default: false },
    stop: { type: 'boolean', default: false },
    explore: { type: 'string' },
    random: { type: 'boolean', default: false },
    trials: { type: 'string', default: '1' },
    compare: { type: 'boolean', default: false },
    vary: { type: 'boolean', default: false },
    regressions: { type: 'boolean', default: false },
    record: { type: 'boolean', default: false },
    corpus: { type: 'string', default: corpusFile },
    actors: { type: 'string' },
    operations: { type: 'string' },
    concurrency: { type: 'string' },
    calm: { type: 'boolean', default: false },
    'db-faults': { type: 'boolean', default: false },
    crashes: { type: 'boolean', default: false },
    'bound-ms': { type: 'string' },
    witnesses: { type: 'string' },
    refresh: { type: 'boolean', default: false },
    'witness-file': { type: 'string', default: witnessFile },
  },
  strict: true,
})

function usage(message: string): never {
  console.error(
    `${message}\nusage: npm run sim -- --seed S [--schedule P] [--log FILE] [--explain]` +
      ` | --seeds N [--from S] [--jobs J] [--determinism] | --exhaustive [--depth D] [--no-por]` +
      ` | --explore N [--from K] [--random|--compare] [--trials T] | --regressions` +
      ` | --witnesses all|IDS [--refresh] [--from S] [--witness-file FILE]` +
      ` [--scenario ${scenarios.join('|')}] [--workers W --mint-jobs J --horizon MS]` +
      ` [--mutant ${Object.keys(mutants).join('|')}] [--leak ${leaks.join('|')}] [--record]` +
      ` [--actors N --operations N --concurrency N --calm --db-faults --crashes]` +
      ` [--mutant ${mutantNames.join('|')}]`,
  )
  process.exit(2)
}

function count(name: string, text: string, min?: number): number
function count(name: string, text: string | undefined, min?: number): number | undefined
function count(name: string, text: string | undefined, min = 1): number | undefined {
  if (text === undefined) return undefined

  const n = Number(text)

  if (!Number.isSafeInteger(n) || n < min) usage(`--${name} must be an integer of at least ${min}`)

  return n
}

if (!(scenarios as readonly string[]).includes(values.scenario))
  usage(`unknown scenario ${values.scenario}`)

const scenario = values.scenario as Scenario

const mutantTable: object =
  scenario === 'faults'
    ? faultMutants
    : scenario === 'workload'
      ? serviceMutants
      : scenario === 'issuance'
        ? issuanceMutants
        : scenario === 'outbox'
          ? outboxMutants
        : isDomain(scenario)
          ? Object.fromEntries(domainScenarios[scenario].mutants.map((m) => [m, m]))
          : mutants

if (values.mutant && !(values.mutant in mutantTable))
  usage(`unknown mutant ${values.mutant} for the ${scenario} scenario`)

if (values.mutant && scenario === 'service')
  usage('--mutant applies to claim, faults, workload, issuance and outbox only')

if (
  (values.faults ?? values.enable ?? values['fault-ms'] ?? values.without) !== undefined &&
  scenario !== 'faults'
)
  usage('--faults, --enable, --fault-ms and --without apply to the faults scenario only')

if (values['bound-ms'] !== undefined && !['faults', 'workload', 'issuance'].includes(scenario))
  usage('--bound-ms applies to the faults, workload and issuance scenarios only')

/** The fault plan options of the faults scenario. */
function faultOptions(): FaultOptions {
  const base =
    values.mutant && values.faults === undefined
      ? mutantFaults(values.mutant as FaultMutant)
      : {}
  const names = values.faults === undefined || values.faults === 'all' ? [...faultClasses] : []
  const listed =
    values.faults && !['all', 'none'].includes(values.faults) ? values.faults.split(',') : names

  for (const c of listed)
    if (!(faultClasses as readonly string[]).includes(c)) usage(`unknown fault class ${c}`)

  const enable = values.enable === undefined ? undefined : Number(values.enable)
  const faultMs = values['fault-ms'] === undefined ? undefined : Number(values['fault-ms'])
  const without = values.without?.split(',') ?? []

  for (const point of without)
    if (!(pointNames as string[]).includes(point)) usage(`unknown fault point ${point}`)

  if (enable !== undefined && !(enable >= 0 && enable <= 1)) usage('--enable must be in [0, 1]')

  if (faultMs !== undefined && !(Number.isSafeInteger(faultMs) && faultMs >= 0))
    usage('--fault-ms must be a non-negative integer')

  return {
    classes: values.faults === undefined && base.classes ? base.classes : (listed as FaultClass[]),
    enable: enable ?? base.enable,
    faultMs,
    rates: Object.fromEntries(without.map((point) => [point, 0])),
  }
}

if (values.leak && !(leaks as readonly string[]).includes(values.leak))
  usage(`unknown leak ${values.leak}`)

if (values.leak && scenario !== 'service') usage('--leak applies to the service scenario only')

const leak = values.leak as Leak | undefined

const mode =
  values.witnesses !== undefined
    ? 'witnesses'
    : values.exhaustive
      ? 'exhaustive'
      : values.explore !== undefined
        ? 'explore'
        : values.regressions
          ? 'regressions'
          : values.seeds !== undefined
            ? 'seeds'
            : values.seed !== undefined
              ? 'seed'
              : usage('give --seed, --seeds, --exhaustive, --explore, --regressions or --witnesses')

if (values.seed !== undefined && values.seeds !== undefined)
  usage('give exactly one of --seed and --seeds')

if (values.refresh && mode !== 'witnesses') usage('--refresh applies to --witnesses only')

if (values.schedule !== undefined && mode !== 'seed') usage('--schedule replays one --seed')

const claimOnly = [
  values.schedule !== undefined && '--schedule',
  values.explain && '--explain',
  values.record && '--record',
  values.workers !== undefined && '--workers',
  values['mint-jobs'] !== undefined && '--mint-jobs',
  values.horizon !== undefined && '--horizon',
  !['seed', 'seeds'].includes(mode) && `--${mode}`,
].filter(Boolean)

if (scenario !== 'claim' && claimOnly.length)
  usage(`${claimOnly.join(', ')} applies to the claim scenario only`)

const workloadOnly = [
  values.actors !== undefined && '--actors',
  values.operations !== undefined && '--operations',
  values.concurrency !== undefined && '--concurrency',
  values.calm && '--calm',
  values['db-faults'] && '--db-faults',
  values.crashes && '--crashes',
].filter(Boolean)

const domainFaults = isDomain(scenario) && domainScenarios[scenario].faults

if (scenario !== 'workload' && workloadOnly.some((flag) => !(domainFaults && flag === '--db-faults')))
  usage(`${workloadOnly.join(', ')} applies to the workload scenario only`)

const mutant = values.mutant as Mutant | undefined
const serviceMutant =
  scenario === 'workload' ? (values.mutant as MutantName | undefined) : undefined
/** The liveness bound after heal of a faults or workload run, when given. */
const boundMs = count('bound-ms', values['bound-ms'])
const workloadKnobs: Partial<WorkloadKnobs> = {
  ...(values.actors !== undefined && { actors: count('actors', values.actors) }),
  ...(values.operations !== undefined && { operations: count('operations', values.operations) }),
  ...(values.concurrency !== undefined && {
    concurrency: count('concurrency', values.concurrency),
  }),
  ...(values.calm && { adversity: false }),
  ...(values['db-faults'] && { databaseFaults: true }),
  ...(values.crashes && { crashes: true }),
  ...(boundMs !== undefined && { boundMs }),
}
const jobs = count('jobs', values.jobs)!
const base = mode === 'exhaustive' ? small : standard
const knobs: Knobs = {
  workers: count('workers', values.workers) ?? base.workers,
  mintJobs: count('mint-jobs', values['mint-jobs']) ?? base.mintJobs,
  horizonMs: count('horizon', values.horizon, 0) ?? base.horizonMs,
}
const schedule = values.schedule === undefined ? undefined : parseSchedule(values.schedule)
const total = mode === 'seeds' ? count('seeds', values.seeds)! : 1
const first = parseSeed(values.seed ?? values.from ?? '1')
const seeds = Array.from({ length: total }, (_, i) => (first + BigInt(i)) & ((1n << 64n) - 1n))

/** The workload and mutant arguments, for child processes and replay commands. */
const workload = () => [
  '--workers',
  String(knobs.workers),
  '--mint-jobs',
  String(knobs.mintJobs),
  '--horizon',
  String(knobs.horizonMs),
  ...(mutant ? ['--mutant', mutant] : []),
]

interface ClaimSummary {
  seed: string
  hash: string
  steps: number
  events: number
  statements: number
  virtualMs: number
  lockWaits: number
  claimWaits: number
  claims: number
  overlaps: number
  audited: boolean
  interleaving: string
  multiWakes: number
  errors: number
  failures: string[]
}

interface ServiceSummary {
  seed: string
  hash: string
  steps: number
  events: number
  statements: number
  rpcs: number
  requests: number
  virtualMs: number
  journey: number
  conserved: boolean
  trips: number
  errors: number
  holds: boolean
}

interface FaultSummary {
  seed: string
  hash: string
  steps: number
  events: number
  statements: number
  rpcs: number
  requests: number
  virtualMs: number
  processes: number
  lockWaits: number
  crashes: number
  clockJumps: number
  retired: number
  healedAt: number
  worstAfterHealMs: number
  completed: boolean
  violated: string
  fired: Record<string, number>
  chainFailures: Record<string, number>
  holds: boolean
}

interface WorkloadSummary {
  seed: string
  hash: string
  history: string
  steps: number
  events: number
  statements: number
  rpcs: number
  requests: number
  virtualMs: number
  healMs: number
  instructions: number
  operations: number
  lost: number
  reports: number
  violations: number
  /** The checkers that found a violation, comma-separated ('-' when none). */
  fired: string
  /** Each violated property as checker/property, semicolon-separated ('-' when none). */
  properties: string
  mutantApplied: number
  dbFaultsFired: number
  crashes: number
  sameKeyDeposits: number
  newKey: number
  concurrentOnWallet: number
  settleMs: number
  retired: number
  withdrawn: number
  outcomes: string
  trips: number
  errors: number
  passed: boolean
}

interface IssuanceSummary {
  seed: string
  hash: string
  events: number
  statements: number
  rpcs: number
  virtualMs: number
  deposits: number
  mode: string | null
  retired: number
  recoveryMs: number | null
  holds: boolean
  violations: string[]
}

interface OutboxSummary {
  seed: string
  hash: string
  events: number
  statements: number
  virtualMs: number
  deposits: number
  finalized: number
  sends: number
  stalls: number
  lostAcks: number
  holds: boolean
  violations: string[]
}

type Summary =
  | ClaimSummary
  | ServiceSummary
  | FaultSummary
  | WorkloadSummary
  | IssuanceSummary
  | OutboxSummary
  | DomainSummary

interface DomainSummary {
  seed: string
  hash: string
  events: number
  statements: number
  virtualMs: number
  mutantApplied: number | null
  holds: boolean
  violations: string[]
}

function summarizeDomain(run: DomainRun): DomainSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    events: run.events,
    statements: run.statements,
    virtualMs: run.virtualMs,
    mutantApplied: run.mutantApplied ?? null,
    holds: !run.violations.length,
    violations: run.violations,
  }
}

function summarizeClaim(run: ClaimRun, failures: string[]): ClaimSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    steps: run.steps,
    events: run.events,
    statements: run.statements,
    virtualMs: run.virtualMs,
    lockWaits: run.waits.length,
    claimWaits: run.claimWaits,
    claims: run.claims.length,
    overlaps: run.overlaps.length,
    audited: run.audited,
    interleaving: run.interleaving,
    multiWakes: run.multiWakes,
    errors: run.errors.length,
    failures,
  }
}

function summarizeFaults(run: FaultRun): FaultSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    steps: run.steps,
    events: run.events,
    statements: run.statements,
    rpcs: run.rpcs,
    requests: run.requests,
    virtualMs: run.virtualMs,
    processes: run.processes,
    lockWaits: run.lockWaits,
    crashes: run.crashes.length,
    clockJumps: run.clockJumps,
    retired: run.retired,
    healedAt: run.healedAt ?? -1,
    worstAfterHealMs: run.worstAfterHealMs ?? -1,
    completed: run.completed,
    violated: [...new Set(run.violations.map((v) => v.property))].join(',') || 'none',
    fired: Object.fromEntries(Object.entries(run.fired).filter(([, n]) => n > 0)),
    chainFailures: run.chainFailures,
    holds: faultHolds(run),
  }
}

function summarizeWorkload(run: WorkloadRun): WorkloadSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    history: run.historyDigest,
    steps: run.steps,
    events: run.events,
    statements: run.statements,
    rpcs: run.rpcs,
    requests: run.requests,
    virtualMs: run.virtualMs,
    healMs: run.healMs ?? -1,
    instructions: run.counts.instructions,
    operations: run.counts.operations,
    lost: run.counts.lost,
    reports: run.counts.reports,
    violations: run.violations.length,
    fired: [...new Set(run.violations.map((v) => v.checker))].join(',') || '-',
    properties:
      [...new Set(run.violations.map((v) => `${v.checker}/${v.property}`))].join(';') || '-',
    mutantApplied: run.mutantApplied ?? 0,
    dbFaultsFired: run.dbFaultsFired,
    crashes: run.crashes,
    sameKeyDeposits: run.exercise.sameKeyDeposits,
    newKey: run.exercise.newKey,
    concurrentOnWallet: run.exercise.concurrentOnWallet,
    settleMs: run.exercise.settleMs,
    retired: run.exercise.retired,
    withdrawn: run.exercise.withdrawn,
    outcomes: Object.entries(run.exercise.outcomes)
      .map(([k, v]) => `${k}:${v}`)
      .join(','),
    trips: run.trips.length,
    errors: run.errors.length,
    passed: passed(run),
  }
}

function summarizeIssuance(run: IssuanceRun): IssuanceSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    events: run.events,
    statements: run.statements,
    rpcs: run.rpcs,
    virtualMs: run.virtualMs,
    deposits: run.deposits.length,
    mode: run.plan?.mode ?? null,
    retired: run.retired,
    recoveryMs: run.recoveryMs ?? null,
    holds: issuanceHolds(run),
    violations: run.violations,
  }
}

function summarizeOutbox(run: OutboxRun): OutboxSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    events: run.events,
    statements: run.statements,
    virtualMs: run.virtualMs,
    deposits: run.deposits,
    finalized: run.finalized,
    sends: run.sends,
    stalls: run.stalls,
    lostAcks: run.lostAcks,
    holds: !run.violations.length,
    violations: run.violations.map((v) => `${v.property}: ${v.detail}`),
  }
}

function summarizeService(run: ServiceRun): ServiceSummary {
  return {
    seed: String(run.seed),
    hash: run.hash,
    steps: run.steps,
    events: run.events,
    statements: run.statements,
    rpcs: run.rpcs,
    requests: run.requests,
    virtualMs: run.virtualMs,
    journey: Object.keys(run.milestones).length,
    conserved: conserved(run.conservation),
    trips: run.trips.length,
    errors: run.errors.length,
    holds: serviceHolds(run),
  }
}

/**
 * The properties of each demonstration. Claim: the named properties of demo.ts. Service: the
 * journey completed, conservation held, no guard trip and no error.
 */
const holds = (s: Summary) =>
  'passed' in s ? s.passed : 'holds' in s ? s.holds : !s.failures.length
const fields = (record: object) =>
  Object.entries(record)
    .map(([k, v]) => {
      const text = Array.isArray(v) ? v.join(', ') : v && typeof v === 'object' ? v : undefined
      return `${k}=${text === undefined ? v : JSON.stringify(text)}`
    })
    .join(' ')

/** Runs this CLI again in a fresh process; resolves with its stdout. */
function child(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const script = fileURLToPath(import.meta.url)
    const proc = spawn(process.execPath, [...process.execArgv, script, ...args], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
    proc.on('error', reject)
    proc.on('close', (code) =>
      code === 0 || code === 1 ? resolve(out) : reject(new Error(`sim child exited ${code}`)),
    )
  })
}

const parse = <T>(out: string) =>
  out
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as T)

/** The workload scenario's knobs and mutant, for child processes. */
const workloadArgs = () => [
  ...(['actors', 'operations', 'concurrency'] as const).flatMap((k) =>
    values[k] === undefined ? [] : [`--${k}`, values[k]!],
  ),
  ...(values.calm ? ['--calm'] : []),
  ...(values['db-faults'] ? ['--db-faults'] : []),
  ...(values.crashes ? ['--crashes'] : []),
  ...(serviceMutant ? ['--mutant', serviceMutant] : []),
]

const common = () => [
  '--scenario',
  scenario,
  ...(scenario === 'claim' ? workload() : []),
  ...(leak ? ['--leak', leak] : []),
  ...(['faults', 'issuance', 'outbox'].includes(scenario) && values.mutant
    ? ['--mutant', values.mutant]
    : []),
  ...(values.faults ? ['--faults', values.faults] : []),
  ...(values.enable ? ['--enable', values.enable] : []),
  ...(values['fault-ms'] ? ['--fault-ms', values['fault-ms']] : []),
  ...(values['bound-ms'] ? ['--bound-ms', values['bound-ms']] : []),
  ...(values.without ? ['--without', values.without] : []),
  ...(scenario === 'workload' ? workloadArgs() : []),
  ...(isDomain(scenario)
    ? [...(values.mutant ? ['--mutant', values.mutant] : []), ...(values['db-faults'] ? ['--db-faults'] : [])]
    : []),
  '--json',
]

async function withCluster<T>(work: (cluster: Cluster) => Promise<T>): Promise<T> {
  const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL

  if (!url) usage('set SIM_DATABASE_URL (or DATABASE_URL) to a PostgreSQL 18 server')

  const cluster = await Cluster.open(url)
  // --vacuum: every seed database churns in real time (storage.ts `Cluster.churn`).
  cluster.vacuum = values.vacuum

  try {
    return await work(cluster)
  } finally {
    await cluster.close()
  }
}

type Failed = Pick<TrialRun, 'trial' | 'failures'>

function record(runs: Failed[], found: 'seed' | 'exhaustive' | 'explore') {
  if (!values.record) return

  const added = recordFailures(runs, found, values.corpus)
  console.log(`recorded ${added} new failing run(s) in ${relative(process.cwd(), values.corpus)}`)
}

// ------------------------------------------------------------------ seeds

/** Every seed in this process, cloning the next seed's database while one runs. */
async function local(): Promise<Summary[]> {
  return withCluster(async (cluster) => {
    const out: Summary[] = []
    const failed: Failed[] = []
    let next: Promise<string> | undefined = cluster.create()

    try {
      for (const [i, seed] of seeds.entries()) {
        const database = await next!
        next = i + 1 < seeds.length ? cluster.create() : undefined
        const file = values.log && seeds.length === 1 ? createWriteStream(values.log) : undefined
        const sink = file && ((line: string) => void file.write(line + '\n'))
        let summary: Summary
        let details: string[] = []

        try {
          if (scenario === 'outbox') {
            const run = await runOutbox(cluster, seed, {
              log: new EventLog({ sink }),
              database,
              ...(values.mutant && { mutant: values.mutant as OutboxMutant }),
            })
            summary = summarizeOutbox(run)
            details = [`broken ${broken(run).join(',') || 'none'}`, ...summary.violations]
          } else if (scenario === 'issuance') {
            const log = new EventLog({ sink })
            const run = await runIssuance(cluster, seed, {
              log,
              database,
              ...(values.mutant && { mutant: values.mutant as IssuanceMutant }),
              ...(boundMs !== undefined && { boundMs }),
            })
            summary = summarizeIssuance(run)
            details = [
              `plan ${JSON.stringify(run.plan)}`,
              `started ${run.startedAt} healed ${run.healedAt}`,
              ...run.deposits.map((d, i) => `deposit ${i} ${fields(d)}`),
              ...run.violations,
            ]
          } else if (scenario === 'workload') {
            const log = new EventLog({ sink })
            const run = await runWorkload(cluster, seed, {
              log,
              database,
              knobs: workloadKnobs,
              ...(serviceMutant && { mutant: serviceMutant }),
            })
            summary = summarizeWorkload(run)
            details = [
              `knobs ${fields({ ...defaultKnobs, ...workloadKnobs })}`,
              `adversity ${JSON.stringify(run.plan.adversity)}`,
              ...run.violations.map((v) => `VIOLATION ${v.checker} (${v.property}): ${v.detail}`),
              ...run.history.notes.map((n) => `note ${n.t}ms ${n.actor} ${n.op ?? ''} ${n.what}`),
              ...run.trips.map((t) => `trip ${t.what}`),
              ...run.errors,
            ]
          } else if (scenario === 'faults') {
            const run = await runFaulted(cluster, seed, {
              log: new EventLog({ sink }),
              database,
              faults: faultOptions(),
              mutant: values.mutant as FaultMutant | undefined,
              ...(boundMs !== undefined && { boundMs }),
            })
            summary = summarizeFaults(run)
            details = [
              `rates ${fields(run.rates)}`,
              `fired ${fields((summary as FaultSummary).fired)}`,
              ...run.crashes.map(
                (c) =>
                  `crash ${c.process} ${c.mode} at=${c.at} ${c.reason} ` +
                  `open=${c.killed?.open.length}`,
              ),
              ...run.operations.map(
                (o) => `op ${o.kind} ${o.id} ack=${o.ackAt} terminal=${o.terminalAt} ${o.state}`,
              ),
              ...(run.conservation ? [`conservation ${fields(run.conservation)}`] : []),
              ...run.violations.map((v) => `violation ${v.property}: ${v.detail}`),
            ]
          } else if (isDomain(scenario)) {
            const run = await domainScenarios[scenario].run(cluster, seed, {
              log: new EventLog({ sink }),
              database,
              ...(values.mutant && { mutant: values.mutant }),
              faults: values['db-faults'],
            })
            summary = summarizeDomain(run)
            details = [`counts ${JSON.stringify(run.counts)}`, ...run.violations]
          } else if (scenario === 'service') {
            const log = new EventLog({ sink })
            const run = await runService(cluster, seed, { log, database, leak })
            summary = summarizeService(run)
            details = [
              `amounts ${fields(run.amounts)}`,
              `milestones ${fields(run.milestones)}`,
              ...(run.conservation ? [`conservation ${fields(run.conservation)}`] : []),
              `lifecycle ${run.lifecycle.join(' ')}`,
              ...run.trips.map((t) => `trip ${t.what}`),
              ...run.errors,
            ]
          } else {
            const trial: Trial = { seed, knobs, mutant, schedule }
            const result = await runTrial(cluster, trial, { database, sink })
            const { run, failures, follow } = result
            summary = summarizeClaim(run, failures)

            if (failures.length) failed.push(result)

            if (follow && follow.diverged >= 0)
              details.push(
                `the schedule stopped fitting at branching step ${follow.diverged + 1}: the code ` +
                  'changed since it was recorded; later steps followed the stream',
              )

            details.push(...run.overlaps, ...run.errors)
          }
        } finally {
          await new Promise((resolve) => (file ? file.end(resolve) : resolve(undefined)))
          await cluster.drop(database)
        }

        out.push(summary)

        if (values.json) console.log(JSON.stringify(summary))
        else if (seeds.length === 1) {
          console.log(fields(summary))

          for (const line of details) console.log(`  ${line}`)
        }
      }

      if (values.explain && seeds.length === 1)
        for (const line of await explain(cluster, { seed: first, knobs, mutant, schedule }))
          console.log(`  ${line}`)
    } finally {
      await next?.then((name) => cluster.drop(name)).catch(() => {})
    }

    if (!values.json) record(failed, 'seed')

    return out
  })
}

/** Contiguous seed ranges in `jobs` fresh processes. */
async function parallel(): Promise<Summary[]> {
  const size = Math.ceil(seeds.length / jobs)
  const ranges = Array.from({ length: Math.ceil(seeds.length / size) }, (_, i) => ({
    from: seeds[i * size]!,
    n: Math.min(size, seeds.length - i * size),
  }))
  const outs = await Promise.all(
    ranges.map(({ from, n }) => child(['--seeds', String(n), '--from', String(from), ...common()])),
  )
  const runs = outs.flatMap((out) => parse<Summary>(out))

  if (values.record) {
    const failed = (runs as ClaimSummary[]).filter((r) => !holds(r))
    // Failing runs are recorded by their trial; the run itself is not needed.
    record(
      failed.map((r) => ({ trial: { seed: BigInt(r.seed), knobs, mutant }, failures: r.failures })),
      'seed',
    )
  }

  return runs
}

function report(runs: Summary[], seconds: number) {
  const base = {
    scenario,
    seeds: runs.length,
    from: String(first),
    jobs,
    seconds: seconds.toFixed(2),
    seedsPerSecond: (runs.length / seconds).toFixed(2),
    statementsPerSeed: (runs.reduce((n, r) => n + r.statements, 0) / runs.length).toFixed(1),
  }

  if (scenario === 'outbox') {
    const outbox = runs as OutboxSummary[]
    console.log(
      fields({
        ...base,
        distinctHashes: new Set(runs.map((r) => r.hash)).size,
        mutant: values.mutant ?? 'none',
        failing: outbox.filter((r) => !r.holds).length,
        finalizedPerDeposit: (
          outbox.reduce((n, r) => n + r.finalized, 0) /
          Math.max(1, outbox.reduce((n, r) => n + r.deposits, 0))
        ).toFixed(2),
        stallsPerSeed: (outbox.reduce((n, r) => n + r.stalls, 0) / runs.length).toFixed(2),
      }),
    )
  } else if (scenario === 'issuance') {
    const issuance = runs as IssuanceSummary[]
    const recovered = issuance.flatMap((r) => (r.recoveryMs === null ? [] : [r.recoveryMs]))
    console.log(
      fields({
        ...base,
        virtualSecondsPerSeed: (
          issuance.reduce((n, r) => n + r.virtualMs, 0) /
          runs.length /
          1000
        ).toFixed(1),
        distinctHashes: new Set(runs.map((r) => r.hash)).size,
        mutant: values.mutant ?? 'none',
        failing: issuance.filter((r) => !r.holds).length,
        seedsWithRetirement: issuance.filter((r) => r.retired).length,
        slowestRecoveryMs: recovered.length ? Math.max(...recovered) : 'none',
      }),
    )
  } else if (scenario === 'workload') {
    const work = runs as WorkloadSummary[]
    const firing = Object.fromEntries(
      checkerNames.map((c) => [
        `fired.${c}`,
        work.filter((r) => r.fired.split(',').includes(c)).length,
      ]),
    )
    console.log(
      fields({
        ...base,
        mutant: serviceMutant ?? 'none',
        adversity: !values.calm,
        dbFaults: values['db-faults'],
        dbFaultsPerSeed: (work.reduce((n, r) => n + r.dbFaultsFired, 0) / runs.length).toFixed(1),
        rpcsPerSeed: (work.reduce((n, r) => n + r.rpcs, 0) / runs.length).toFixed(1),
        requestsPerSeed: (work.reduce((n, r) => n + r.requests, 0) / runs.length).toFixed(1),
        operationsPerSeed: (work.reduce((n, r) => n + r.operations, 0) / runs.length).toFixed(1),
        virtualSecondsPerSeed: (
          work.reduce((n, r) => n + r.virtualMs, 0) /
          runs.length /
          1000
        ).toFixed(1),
        distinctHashes: new Set(runs.map((r) => r.hash)).size,
        failed: work.filter((r) => !r.passed).length,
        ...(serviceMutant && { exercised: work.filter((r) => r.mutantApplied > 0).length }),
        seedsWithSameKeyDeposit: work.filter((r) => r.sameKeyDeposits).length,
        seedsWithNewKey: work.filter((r) => r.newKey).length,
        maxSettleMs: Math.max(0, ...work.map((r) => r.settleMs)),
        seedsWithRetirement: work.filter((r) => r.retired).length,
        ...firing,
        tripped: work.filter((r) => r.trips).length,
        errored: work.filter((r) => r.errors).length,
      }),
    )
  } else if (scenario === 'faults') {
    const faulted = runs as FaultSummary[]
    const per100 = (n: number) => ((n * 100) / runs.length).toFixed(1)
    const fired = Object.fromEntries(
      pointNames
        .map((name) => [name, faulted.reduce((n, r) => n + (r.fired[name] ?? 0), 0)] as const)
        .filter(([, n]) => n > 0)
        .map(([name, n]) => [name, per100(n)]),
    )
    const violated: Record<string, number> = {}

    for (const r of faulted)
      for (const property of r.violated === 'none' ? [] : r.violated.split(','))
        violated[property] = (violated[property] ?? 0) + 1

    const healed = faulted.filter((r) => r.worstAfterHealMs >= 0)
    console.log(
      fields({
        ...base,
        mutant: values.mutant ?? 'none',
        classes: faultOptions().classes?.join(',') ?? 'all',
        virtualSecondsPerSeed: (
          faulted.reduce((n, r) => n + r.virtualMs, 0) /
          runs.length /
          1000
        ).toFixed(1),
        crashesPer100Seeds: per100(faulted.reduce((n, r) => n + r.crashes, 0)),
        restartsPer100Seeds: per100(faulted.reduce((n, r) => n + r.processes - 2, 0)),
        clockJumpsPer100Seeds: per100(faulted.reduce((n, r) => n + r.clockJumps, 0)),
        seedsWithRetirement: faulted.filter((r) => r.retired).length,
        seedsHealedMidJourney: healed.length,
        worstAfterHealMs: Math.max(-1, ...healed.map((r) => r.worstAfterHealMs)),
        distinctHashes: new Set(runs.map((r) => r.hash)).size,
        failed: faulted.filter((r) => !r.holds).length,
        failedPer100Seeds: per100(faulted.filter((r) => !r.holds).length),
      }),
    )
    console.log(`  violated (seeds) ${fields(violated) || 'none'}`)
    console.log(`  fired per 100 seeds ${fields(fired)}`)
  } else if (isDomain(scenario)) {
    const domain = runs as DomainSummary[]
    console.log(
      fields({
        ...base,
        mutant: values.mutant ?? 'none',
        dbFaults: values['db-faults'],
        virtualSecondsPerSeed: (
          domain.reduce((n, r) => n + r.virtualMs, 0) /
          runs.length /
          1000
        ).toFixed(1),
        distinctHashes: new Set(runs.map((r) => r.hash)).size,
        failing: domain.filter((r) => !r.holds).length,
      }),
    )
  } else if (scenario === 'service') {
    const service = runs as ServiceSummary[]
    console.log(
      fields({
        ...base,
        rpcsPerSeed: (service.reduce((n, r) => n + r.rpcs, 0) / runs.length).toFixed(1),
        requestsPerSeed: (service.reduce((n, r) => n + r.requests, 0) / runs.length).toFixed(1),
        virtualSecondsPerSeed: (
          service.reduce((n, r) => n + r.virtualMs, 0) /
          runs.length /
          1000
        ).toFixed(1),
        distinctHashes: new Set(runs.map((r) => r.hash)).size,
        notConserved: service.filter((r) => !r.conserved).length,
        tripped: service.filter((r) => r.trips).length,
        errored: service.filter((r) => r.errors).length,
      }),
    )
  } else {
    const claim = runs as ClaimSummary[]
    const waits = claim.reduce((n, r) => n + r.lockWaits, 0)
    console.log(
      fields({
        ...base,
        mutant: mutant ?? 'none',
        lockWaitsPer1000Seeds: Math.round((waits * 1000) / runs.length),
        seedsWithLockWait: claim.filter((r) => r.lockWaits).length,
        distinctInterleavings: new Set(claim.map((r) => r.interleaving)).size,
        multiWakeSteps: claim.reduce((n, r) => n + r.multiWakes, 0),
        claimedTwice: claim.filter((r) => r.overlaps).length,
        claimWaited: claim.filter((r) => r.claimWaits).length,
        auditFailed: claim.filter((r) => !r.audited).length,
        errored: claim.filter((r) => r.errors).length,
      }),
    )
  }

  const bad = runs.find((r) => !holds(r))

  if (bad) {
    console.log(`first failing seed: ${fields(bad)}`)

    if (scenario === 'claim')
      console.log(`replay: ${replayCommand({ seed: BigInt(bad.seed), knobs, mutant })}`)
    else if (scenario === 'outbox')
      console.log(
        `replay: npm run sim -- --scenario outbox --seed ${bad.seed}` +
          (values.mutant ? ` --mutant ${values.mutant}` : ''),
      )
    else if (scenario === 'issuance')
      console.log(
        `replay: npm run sim -- --scenario issuance --seed ${bad.seed}` +
          (values.mutant ? ` --mutant ${values.mutant}` : '') +
          (boundMs !== undefined ? ` --bound-ms ${boundMs}` : ''),
      )
    else if (isDomain(scenario))
      console.log(
        `replay: ${domainScenarios[scenario].replay(bad.seed, {
          ...(values.mutant && { mutant: values.mutant }),
          faults: values['db-faults'],
        })}`,
      )
  }
}

async function determinism() {
  const dir = mkdtempSync(join(tmpdir(), 'sim-determinism-'))

  try {
    const args =
      seeds.length === 1
        ? ['--seed', String(first), ...(schedule ? ['--schedule', values.schedule!] : [])]
        : ['--seeds', String(seeds.length), '--from', String(first)]
    const logs = seeds.length === 1 ? [join(dir, 'a.log'), join(dir, 'b.log')] : []
    const started = performance.now()
    const [a, b] = (
      await Promise.all(
        [0, 1].map((i) =>
          // The second process churns its heap: the log must not follow PostgreSQL's row order.
          child([
            ...args,
            ...common(),
            ...(logs[i] ? ['--log', logs[i]] : []),
            ...(i === 1 ? ['--vacuum'] : []),
          ]),
        ),
      )
    ).map((out) => parse<Summary>(out))
    let mismatches = 0

    for (const [i, seed] of seeds.entries()) {
      const x = a![i]
      const y = b![i]

      if (!x || !y || x.hash !== y.hash) {
        mismatches++
        console.log(`seed=${seed} MISMATCH ${x?.hash ?? 'missing'} ${y?.hash ?? 'missing'}`)
      } else if (seeds.length === 1)
        console.log(`seed=${seed} hash=${x.hash} events=${x.events} identical in two processes`)
    }

    if (mismatches && logs.length) {
      const [p, q] = logs.map((file) => readFileSync(file, 'utf8').split('\n'))
      const at = p!.findIndex((line, i) => line !== q![i])
      console.log(`first divergence, line ${at + 1}:\n  ${p![at]}\n  ${q![at]}`)
    }

    const seconds = ((performance.now() - started) / 1000).toFixed(1)

    if (seeds.length > 1)
      console.log(
        `determinism: ${seeds.length - mismatches}/${seeds.length} seeds gave identical log ` +
          `hashes in two fresh processes (${seconds}s)`,
      )

    return mismatches ? 1 : 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------------ exhaustive

async function runExhaustive() {
  const depth = count('depth', values.depth, 0)
  const maxRuns = count('max-runs', values['max-runs'])
  const por = !values['no-por']
  const trial: Trial = { seed: first, knobs, mutant }

  return withCluster(async (cluster) => {
    const result = await exhaustiveClaim(cluster, trial, {
      depth,
      maxRuns,
      por,
      stopOnFailure: values.stop,
    })
    const bounds = [
      depth !== undefined && `depth ${depth}`,
      maxRuns && `${maxRuns} runs`,
      values.stop && 'stopped at the first failure',
    ]
    const bound = result.complete ? 'complete' : `bounded (${bounds.filter(Boolean).join(', ')})`
    console.log(
      `exhaustive: seed=${first} workers=${knobs.workers} mint-jobs=${knobs.mintJobs} ` +
        `horizon=${knobs.horizonMs}ms mutant=${mutant ?? 'none'} reduction=${por ? 'on' : 'off'}`,
    )
    console.log(
      `  ${result.interleavings} interleavings${por ? ' (one per equivalence class)' : ''}, ` +
        `${result.runs} runs, ${result.abandoned} abandoned as reorderings, ` +
        `${result.expanded} presumed-invisible steps expanded; ${bound}`,
    )
    console.log(
      `  up to ${result.steps} steps and ${result.branching} branching steps per run; ` +
        `${result.failing.length} of ${result.interleavings} interleavings break a property; ` +
        `${result.seconds.toFixed(1)}s`,
    )
    const bad = result.failing[0]

    if (!bad) return 0

    const failing: Trial = { ...trial, schedule: { prefix: bad.choices } }
    console.log(
      `first failing interleaving: #${bad.index} (schedule ${formatSchedule(failing.schedule!)}),` +
        ` breaks ${bad.failures.join(', ')}`,
    )

    for (const line of await explain(cluster, failing)) console.log(`  ${line}`)

    console.log(`replay: ${replayCommand(failing)}`)
    record([{ trial: failing, failures: bad.failures }], 'exhaustive')
    return 1
  })
}

// ------------------------------------------------------------------ coverage-guided

interface TrialSummary {
  key: string
  random: boolean
  runs: number
  firstFailure: number | null
  corpus: number
  features: number
  seconds: number
  failing: string[] | null
  failures: string[]
}

async function exploreOnce(random: boolean, key: bigint): Promise<[TrialSummary, ExploreResult]> {
  const runs = count('explore', values.explore)!
  const result = await withCluster((cluster) =>
    explore(cluster, {
      runs,
      key,
      knobs,
      mutant,
      random,
      vary: values.vary,
      stopOnFailure: values.stop,
    }),
  )
  const bad = result.failures[0]
  return [
    {
      key: `0x${key.toString(16)}`,
      random,
      runs: result.runs,
      firstFailure: result.firstFailure ?? null,
      corpus: result.corpus,
      features: result.features,
      seconds: result.seconds,
      failing: bad ? trialArgs(bad.replay) : null,
      failures: bad?.failures ?? [],
    },
    result,
  ]
}

function describeTrials(label: string, list: TrialSummary[], cap: number) {
  const found = list.filter((t) => t.firstFailure !== null)
  const runs = list.map((t) => t.firstFailure ?? Infinity).sort((a, b) => a - b)
  const median = runs[Math.floor((runs.length - 1) / 2)]!
  const mean = found.length ? found.reduce((n, t) => n + t.firstFailure!, 0) / found.length : NaN
  console.log(
    `${label}: found in ${found.length} of ${list.length} trials (cap ${cap} runs); runs to the ` +
      `first failure: median ${Number.isFinite(median) ? median : `>${cap}`}, mean of found ` +
      `${mean.toFixed(1)}; per trial ${list.map((t) => t.firstFailure ?? `>${cap}`).join(' ')}`,
  )
}

async function runExplore() {
  const trials = count('trials', values.trials)!
  const cap = count('explore', values.explore)!
  const root = parseSeed(values.from ?? '1')
  const keys = Array.from({ length: trials }, (_, t) =>
    trials === 1 ? root : draw64(new Random(root).fork(`trial ${t}`)),
  )
  const kinds = values.compare ? [false, true] : [values.random]

  if (trials === 1 && !values.compare) {
    const [summary, result] = await exploreOnce(values.random, root)

    if (values.json) {
      console.log(JSON.stringify(summary))
      return result.failures.length ? 1 : 0
    }

    const kind = values.random ? 'uniformly random seeds' : 'coverage-guided'
    console.log(
      `explore: ${kind} key=${summary.key} ` +
        `workers=${knobs.workers} mint-jobs=${knobs.mintJobs} horizon=${knobs.horizonMs}ms ` +
        `mutant=${mutant ?? 'none'}`,
    )
    console.log(
      `  ${result.runs} runs, corpus ${result.corpus}, features ${result.features}, ` +
        `${result.failures.length} failing runs` +
        (result.firstFailure ? `, the first at run ${result.firstFailure}` : '') +
        `; ${result.seconds.toFixed(1)}s`,
    )

    for (const bad of result.failures.slice(0, 5))
      console.log(`  breaks ${bad.failures.join(', ')}: ${replayCommand(bad.replay)}`)

    record(result.failures.map((r) => ({ trial: r.replay, failures: r.failures })), 'explore')
    return result.failures.length ? 1 : 0
  }

  // Independent searches in parallel processes; each stops at its first failure.
  const queue = kinds.flatMap((random) => keys.map((key) => ({ random, key })))
  const results: TrialSummary[] = []
  const started = performance.now()
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const args = [
        '--explore',
        String(cap),
        '--from',
        `0x${job.key.toString(16)}`,
        '--stop',
        ...(job.random ? ['--random'] : []),
        ...(values.vary ? ['--vary'] : []),
        ...common(),
      ]
      results.push(...parse<TrialSummary>(await child(args)))
    }
  }
  await Promise.all(Array.from({ length: jobs }, worker))
  console.log(
    `explore: ${trials} trials per kind, ${jobs} processes, workers=${knobs.workers} ` +
      `mint-jobs=${knobs.mintJobs} horizon=${knobs.horizonMs}ms mutant=${mutant ?? 'none'}; ` +
      `${((performance.now() - started) / 1000).toFixed(1)}s`,
  )
  const order = (list: TrialSummary[]) =>
    keys.map((key) => list.find((t) => t.key === `0x${key.toString(16)}`)!).filter(Boolean)

  for (const random of kinds)
    describeTrials(
      random ? 'uniformly random seeds' : 'coverage-guided',
      order(results.filter((t) => t.random === random)),
      cap,
    )

  const failing = results.filter((t) => t.failing)

  for (const t of failing.slice(0, 3))
    console.log(`  e.g. ${t.failures.join(', ')}: npm run sim -- ${t.failing!.join(' ')}`)

  if (values.record)
    record(
      failing.map((t) => ({ trial: trialFromArgs(t.failing!), failures: t.failures })),
      'explore',
    )

  return failing.length ? 1 : 0
}

/** The trial a replay command's arguments name. */
function trialFromArgs(args: string[]): Trial {
  const { values: v } = parseArgs({
    args,
    options: {
      seed: { type: 'string' },
      workers: { type: 'string' },
      'mint-jobs': { type: 'string' },
      horizon: { type: 'string' },
      mutant: { type: 'string' },
      schedule: { type: 'string' },
    },
    strict: true,
  })
  return {
    seed: parseSeed(v.seed!),
    knobs: {
      workers: Number(v.workers ?? standard.workers),
      mintJobs: Number(v['mint-jobs'] ?? standard.mintJobs),
      horizonMs: Number(v.horizon ?? standard.horizonMs),
    },
    mutant: v.mutant as Mutant | undefined,
    schedule: v.schedule === undefined ? undefined : parseSchedule(v.schedule),
  }
}

// ------------------------------------------------------------------ main

async function main() {
  if (mode === 'exhaustive') return runExhaustive()

  if (mode === 'explore') return runExplore()

  if (mode === 'witnesses')
    return withCluster(async (cluster) =>
      checkWitnesses(cluster, select(witnesses(cluster), values.witnesses!), {
        refresh: values.refresh,
        from: values.from === undefined ? undefined : parseSeed(values.from),
        file: values['witness-file'],
      }),
    )

  if (mode === 'regressions')
    return withCluster(async (cluster) => {
      const replayed = await replayCorpus(cluster, loadCorpus(values.corpus), (r) =>
        console.log(
          `${r.ok ? 'ok  ' : 'FAIL'} ${r.entry.scenario} ` +
            `${('mutant' in r.entry && r.entry.mutant) || 'real code'} ` +
            `(${r.entry.expect}, found by ${r.entry.found}): ${r.message ?? r.replay}`,
        ),
      )
      return replayed.every((r) => r.ok) ? 0 : 1
    })

  if (values.determinism) return determinism()

  const started = performance.now()
  const runs = jobs > 1 && !values.json ? await parallel() : await local()

  if (seeds.length > 1 && !values.json) report(runs, (performance.now() - started) / 1000)

  return runs.length === seeds.length && runs.every(holds) ? 0 : 1
}

process.exitCode = await main()
