// Bounded exhaustive interleavings (S7). A depth-first search over the
// scheduler's choices: every run replays the choices of the current path from the template
// database, then takes the first allowed candidate at each new step; afterwards the deepest step
// with an unexplored candidate switches to it. Nothing is guessed: the candidates at a step are
// whatever the simulator offers there (statement sends, deliveries, connections, the due timer).
//
// Partial-order reduction (on by default) skips reorderings of steps that commute, judged from
// what each step did, as the log and the database's lock table record it:
// - Sleep sets (Godefroid). After a step's candidate t has been explored, a later sibling u's
//   subtree does not start with t again while every step since was independent of t: those runs
//   are reorderings of ones already explored. A run whose every candidate sleeps is abandoned.
// - Invisible steps first. Opening a connection, or sending BEGIN, touches no table and runs no
//   workload code, so of the candidates at a step it alone is explored. That is checked once it
//   has run: if it turned out to touch anything, every other candidate is explored too.
// Two steps are independent when neither moved virtual time or changed the statement hold, they
// share no workload effect (timer queue, entropy, workload events), they lock no common table or
// advisory key, and neither publishes (commits or rolls back) a resource the other reads, locks
// or publishes. Plain reads of a table commute with another transaction's uncommitted writes
// under READ COMMITTED: only the writer's commit can change what they see.
import type { Event } from './log.ts'
import { EventLog } from './log.ts'
import type { Chooser, Simulator } from './scheduler.ts'
import type { Ran } from './storage.ts'

/** What one step did, gathered when the next step is chosen. */
export interface StepInfo {
  step: number
  chosen: string
  /** Events stamped with this step, including its continuation's. */
  events: readonly Event[]
  /** Statements that ran in the step, with their transactions' locks. */
  ran: readonly Ran[]
  /** Timers registered or cancelled. */
  timerChanges: number
  /** Values drawn from the entropy stream. */
  draws: number
  /** The step fired a timer that moved virtual time. */
  advanced: boolean
}

export interface Footprint {
  /** Dependent on every other step. */
  global: boolean
  reads: string[]
  locks: string[]
  publishes: string[]
  /** Workload-visible effects outside the database: `timers`, `entropy`, `workload`. */
  effects: string[]
}

export type FootprintOf = (step: StepInfo) => Footprint

/** Event kinds of the scheduler and storage themselves; any other kind is a workload effect. */
const machinery = new Set([
  'pick',
  'timer',
  'begin',
  'connect',
  'connect-failed',
  'send',
  'block',
  'reblock',
  'wake',
  'done',
  'fail',
])
/** Events that change what other steps may do. */
const globals = new Set(['hold', 'release', 'cancel', 'halt', 'crash'])

const add = (list: string[], item: string) => void (list.includes(item) || list.push(item))

/** The footprint of a step of a simulated service on real PostgreSQL. */
export function footprint(step: StepInfo): Footprint {
  const fp: Footprint = { global: step.advanced, reads: [], locks: [], publishes: [], effects: [] }

  for (const e of step.events) {
    if (globals.has(e.kind)) fp.global = true
    else if (!machinery.has(e.kind)) add(fp.effects, 'workload')
  }

  if (step.timerChanges || step.chosen.startsWith('timer#')) add(fp.effects, 'timers')

  if (step.draws) add(fp.effects, 'entropy')

  for (const ran of step.ran) {
    for (const lock of ran.locks) {
      const [mode, resource] = lock.split(' ') as [string, string]

      if (ran.kind === 'end') {
        if (mode !== 'AccessShareLock') add(fp.publishes, resource)
      } else if (mode === 'AccessShareLock') add(fp.reads, resource)
      else add(fp.locks, resource)
    }
  }

  return fp
}

const meets = (a: readonly string[], ...bs: (readonly string[])[]) =>
  a.some((x) => bs.some((b) => b.includes(x)))

export function independent(a: Footprint, b: Footprint): boolean {
  return !(
    a.global ||
    b.global ||
    meets(a.effects, b.effects) ||
    meets(a.locks, b.locks) ||
    meets(a.publishes, b.reads, b.locks, b.publishes) ||
    meets(b.publishes, a.reads, a.locks)
  )
}

export const invisible = (fp: Footprint) =>
  !fp.global && !fp.reads.length && !fp.locks.length && !fp.publishes.length && !fp.effects.length

/** Candidates that cannot touch shared state: opening a backend, and a transaction's BEGIN. */
const presumedInvisible = (label: string) =>
  label.startsWith('connect ') || /^send tx\d+#1$/.test(label)

/** A scenario the search can run repeatedly, each time from the same initial state. */
export interface Scenario {
  /**
   * Runs once under `choose`, recording into `log` (which keeps its events) and reporting every
   * statement to `observe`. Resolves with the names of the properties the run broke. A chooser
   * error must propagate.
   */
  run(hooks: {
    choose: (sim: Simulator) => Chooser
    observe: (ran: Ran) => void
    log: EventLog
  }): Promise<string[]>
}

export interface ExhaustiveOptions {
  /** Branch only at the first `depth` branching steps; later steps take the first candidate. */
  depth?: number | undefined
  /** Partial-order reduction (default on). */
  por?: boolean
  /** Stop after this many runs (complete or abandoned). */
  maxRuns?: number | undefined
  stopOnFailure?: boolean
  footprint?: FootprintOf
  /** Called after every complete run. */
  onRun?: (run: Explored) => void | Promise<void>
}

export interface Explored {
  /** Its position among complete runs, from 1. */
  index: number
  /** The choice at each branching step: replays the run through a schedule prefix. */
  choices: number[]
  /** The label chosen at every step. */
  labels: string[]
  failures: string[]
}

export interface ExhaustiveResult {
  /** Runs started, including abandoned ones. */
  runs: number
  /** Complete runs: distinct interleavings (one per equivalence class with reduction). */
  interleavings: number
  /** Runs abandoned because every candidate slept: reorderings of explored runs. */
  abandoned: number
  /** Steps presumed invisible that turned out not to be, so every candidate was explored. */
  expanded: number
  failing: Explored[]
  /** No bound cut the search: every interleaving (or equivalence class) was explored. */
  complete: boolean
  /** Longest run in steps, and most branching steps in one run. */
  steps: number
  branching: number
}

interface Node {
  labels: string[]
  chosen: string
  /** Inherited sleeping candidates with their footprints. */
  sleep: Map<string, Footprint>
  /** Candidates explored here before `chosen`, with their footprints. */
  done: Map<string, Footprint>
  todo: string[]
  /** Candidates not asleep on entry. */
  allowed: string[]
  fp?: Footprint | undefined
  eager: boolean
  /** Branching steps before this one. */
  branch: number
  timer: number
  advances: boolean
}

class Abandon extends Error {
  constructor() {
    super('every candidate sleeps')
  }
}

/** Gives repeated labels a suffix so every candidate of a step has its own name. */
function distinct(labels: readonly string[]) {
  const seen = new Map<string, number>()
  return labels.map((label) => {
    const n = (seen.get(label) ?? 0) + 1
    seen.set(label, n)
    return n === 1 ? label : `${label}~${n}`
  })
}

export async function exhaustive(
  scenario: Scenario,
  options: ExhaustiveOptions = {},
): Promise<ExhaustiveResult> {
  const depth = options.depth ?? Infinity
  const por = options.por ?? true
  const footprintOf = options.footprint ?? footprint
  const maxRuns = options.maxRuns ?? Infinity
  const result: ExhaustiveResult = {
    runs: 0,
    interleavings: 0,
    abandoned: 0,
    expanded: 0,
    failing: [],
    complete: true,
    steps: 0,
    branching: 0,
  }
  const path: Node[] = []

  /** Expands an eager node whose candidate turned out visible. */
  function settle(node: Node) {
    if (!node.eager || invisible(node.fp!)) return

    node.eager = false
    result.expanded++

    if (node.branch < depth)
      node.todo = node.allowed.filter((l) => l !== node.chosen && !node.done.has(l))
    else if (node.allowed.length > 1) result.complete = false
  }

  function open(labels: string[], at: number): Node {
    const prev = path[at - 1]
    const sleep = new Map<string, Footprint>()

    if (por && prev)
      for (const [label, fp] of [...prev.sleep, ...prev.done])
        if (independent(fp, prev.fp!)) sleep.set(label, fp)

    const allowed = labels.filter((l) => !sleep.has(l))
    // An asleep candidate confirmed invisible commutes with everything, so every run from here is
    // a reordering of one that starts with it: all of them are covered.
    const covered = labels.some((l) => {
      const asleep = sleep.get(l)
      return asleep !== undefined && invisible(asleep)
    })

    if (!allowed.length || covered) throw new Abandon()

    const branch = prev ? prev.branch + (prev.labels.length > 1 ? 1 : 0) : 0
    const eager = por ? allowed.find(presumedInvisible) : undefined
    const chosen = eager ?? allowed[0]!
    let todo: string[] = []

    if (eager === undefined) {
      if (branch < depth) todo = allowed.slice(1)
      else if (allowed.length > 1) result.complete = false
    }

    return {
      labels,
      chosen,
      sleep,
      done: new Map(),
      todo,
      allowed,
      eager: eager !== undefined,
      branch,
      timer: -1,
      advances: false,
    }
  }

  for (;;) {
    if (result.runs >= maxRuns) {
      result.complete = false
      break
    }

    result.runs++
    const log = new EventLog({ keep: true })
    const ran = new Map<number, Ran[]>()
    let sim: Simulator | undefined
    let cursor = 0
    let timers = 0
    let draws = 0
    let last = 0

    /** Computes the footprint of `step`, which has finished. */
    const close = (step: number) => {
      const node = path[step - 1]!
      const events: Event[] = []

      while (cursor < log.events.length && log.events[cursor]!.step <= step) {
        const e = log.events[cursor++]!

        if (e.step === step) events.push(e)
      }

      const counters = { timers: sim!.timerChanges, draws: sim!.random.entropy.draws }
      node.fp = footprintOf({
        step,
        chosen: node.chosen,
        events,
        ran: ran.get(step) ?? [],
        timerChanges: counters.timers - timers,
        draws: counters.draws - draws,
        advanced: node.advances && node.labels.indexOf(node.chosen) === node.timer,
      })
      timers = counters.timers
      draws = counters.draws
      settle(node)
    }

    const choose = (s: Simulator): Chooser => {
      sim = s
      return (choice) => {
        const step = s.step

        if (step > 1) close(step - 1)
        else {
          timers = s.timerChanges
          draws = s.random.entropy.draws
        }

        const labels = distinct(choice.labels)
        let node = path[step - 1]

        if (node) {
          if (node.labels.join('\n') !== labels.join('\n'))
            throw new Error(
              `replay diverged at step ${step}: ${labels.join(', ')} ` +
                `after ${node.labels.join(', ')}`,
            )
        } else {
          node = open(labels, step - 1)
          path.push(node)
        }

        node.timer = choice.timer
        node.advances = choice.advances
        last = step
        return labels.indexOf(node.chosen)
      }
    }

    let failures: string[] | undefined

    try {
      failures = await scenario.run({
        choose,
        observe: (r) => {
          const list = ran.get(r.step)

          if (list) list.push(r)
          else ran.set(r.step, [r])
        },
        log,
      })
    } catch (error) {
      if (!(error instanceof Abandon)) throw error

      result.abandoned++
    }

    if (failures) {
      if (last) close(last)

      // Steps the scenario never reached again (it may stop early) leave the path.
      path.length = last
      result.interleavings++
      result.steps = Math.max(result.steps, last)
      const branching = path.filter((n) => n.labels.length > 1)
      result.branching = Math.max(result.branching, branching.length)
      const explored: Explored = {
        index: result.interleavings,
        choices: branching.map((n) => n.labels.indexOf(n.chosen)),
        labels: path.map((n) => n.chosen),
        failures,
      }

      if (failures.length) result.failing.push(explored)

      await options.onRun?.(explored)

      if (failures.length && options.stopOnFailure) {
        result.complete = false
        break
      }
    }

    // Backtrack: the deepest step with a candidate left switches to it.
    for (;;) {
      const node = path.at(-1)

      if (!node) return result

      if (node.todo.length) {
        node.done.set(node.chosen, node.fp!)
        node.chosen = node.todo.shift()!
        node.fp = undefined
        break
      }

      path.pop()
    }
  }

  return result
}
