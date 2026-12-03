// Coverage-guided exploration (S7). Each run's event log is reduced to a
// signature, the set of features it reached. An actor's state is its last statement class (the
// statement's SQL digest; `begin` for BEGIN; `:empty` when the result had no rows) or its last
// workload event (the demonstration's `claim`), and its role is its name without the number.
//   e|kind|role|...        an event of a role, with the statement class and whether a result was
//                          empty (event kind and actor role)
//   l|role|class|lock|by   a lock wait: who waited, in which statement, on what, behind whom
//                          (lock-wait class)
//   t|role|from>to         an actor's state transition
//   f|...                  a fault: an error code, a cancellation, a crash or halt (fault kind)
//   i|role:state>role:state
//                          a due timer fired only after another actor's step: work raced the
//                          clock, with both actors' states
//   tie|role:state>role:state
//                          two actors' timers fell due at the same instant and fired in this order
// The search keeps the first few runs that reached each feature as its witnesses; while a feature
// is still rare, runs of other seeds that reach it replace the oldest witness, since one witness
// may be a dead end (the same preemption on a path that cannot go on to fail). The next run is
// usually a mutant of a witness of a feature chosen with weight 1/(hits + tries)² (hits: runs that
// reached it; tries: mutants aimed at it), so rare behaviour gets the attention (as in FairFuzz)
// and a feature whose mutants lead nowhere fades. Mutations keep the seed, hence the
// workload and its timing, and change the schedule at or just before the step where that feature
// appeared:
//   delay      replay the witness's choices up to the last step at or before that one where a
//              due timer won a race, then keep due timers waiting for a few branching steps (a
//              delay-bounded perturbation: work gets ahead of the clock);
//   flip       replay up to that step and take another candidate there;
//   resuffix   replay through that step;
//   reschedule keep only the seed;
// each continuing with a new scheduling stream;
//   knobs      a neighbouring workload (one more or fewer worker or job, another horizon), when
//              asked for;
//   fresh      (one run in five) a new seed.
// A run records its choices, so every run, however it was proposed, replays from its seed and its
// full list of choices.
import { digest, type Event } from './log.ts'
import { Random } from './random.ts'
import type { Knobs, Trial, TrialRun } from './trial.ts'

const empties = new Set(
  ['SELECT', 'UPDATE', 'INSERT', 'DELETE'].map((command) =>
    digest({ command, rowCount: 0, rows: [] }),
  ),
)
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
  'cancel',
  'hold',
  'release',
  'spawn',
  'exit',
  'crash',
  'halt',
])

const role = (actor: string) => actor.replace(/\d+$/, '') || actor
const txOf = (stmt: string) => stmt.split('#')[0]!

/** Features of one run, each with the first step that reached it. */
export function signature(events: readonly Event[]): Map<string, number> {
  const features = new Map<string, number>()
  const txActor = new Map<string, string>()
  const stmtClass = new Map<string, string>()
  const state = new Map<string, string>()
  let prev: { actor: string; state: string } | undefined
  let lastTimer: { t: number; actor: string; state: string } | undefined
  const hit = (feature: string, step: number) => {
    if (!features.has(feature)) features.set(feature, step)
  }

  for (let i = 0; i < events.length; ) {
    const step = events[i]!.step
    let j = i

    while (j < events.length && events[j]!.step === step) j++

    const group = events.slice(i, j)
    i = j

    // The actor whose work this step resumed: the first event that names one.
    const actorOf = (e: Event): string | undefined => {
      if (typeof e.data.actor === 'string') return e.data.actor

      if (typeof e.data.stmt === 'string') return txActor.get(txOf(e.data.stmt))

      if (e.kind === 'pick' && typeof e.data.label === 'string') {
        const target = e.data.label.split(' ')[1]
        return target && txActor.get(txOf(target))
      }

      return undefined
    }

    for (const e of group)
      if (e.kind === 'begin') txActor.set(String(e.data.tx), String(e.data.actor))

    const actor = group.map(actorOf).find((a) => a !== undefined)
    const first = group[0]!

    if (actor && step > 0 && first.kind === 'timer') {
      const before = state.get(actor) ?? 'start'
      hit(`e|timer|${role(actor)}|${before}`, step)

      if (prev && prev.actor !== actor)
        hit(`i|${role(prev.actor)}:${prev.state}>${role(actor)}:${before}`, step)

      if (lastTimer && lastTimer.t === first.t && lastTimer.actor !== actor)
        hit(`tie|${role(lastTimer.actor)}:${lastTimer.state}>${role(actor)}:${before}`, step)

      lastTimer = { t: first.t, actor, state: before }
    }

    for (const e of group) {
      const who = actorOf(e) ?? '-'
      const r = role(who)
      const stmt = typeof e.data.stmt === 'string' ? e.data.stmt : ''
      const cls = stmtClass.get(stmt) ?? '?'
      const move = (to: string) => {
        hit(`t|${r}|${state.get(who) ?? 'start'}>${to}`, step)
        state.set(who, to)
      }

      switch (e.kind) {
        case 'send': {
          const c = e.data.kind === 'begin' ? 'begin' : String(e.data.sql).slice(0, 8)
          stmtClass.set(stmt, c)
          hit(`e|send|${r}|${c}`, step)
          move(c)
          break
        }
        case 'done': {
          const empty = empties.has(String(e.data.rows))
          hit(`e|done|${r}|${cls}|${empty ? 'empty' : 'rows'}`, step)

          if (empty && state.get(who) === cls) state.set(who, `${cls}:empty`)

          break
        }
        case 'fail':
          hit(`e|fail|${r}|${cls}|${e.data.code}`, step)
          hit(`f|${e.data.code}`, step)
          break
        case 'block':
        case 'reblock': {
          const by = String(e.data.by)
            .split(',')
            .map((tx) => role(txActor.get(tx) ?? '?'))
            .sort()
            .join('+')
          hit(`l|${r}|${cls}|${e.data.lock}|${by}`, step)
          break
        }
        case 'cancel':
          hit(`f|cancel|${e.data.reason}`, step)
          break
        case 'crash':
        case 'halt':
          hit(`f|${e.kind}|${r}`, step)
          break
        case 'hold':
        case 'release':
          hit(`e|${e.kind}`, step)
          break
        default:
          if (!machinery.has(e.kind)) {
            hit(`e|${e.kind}|${r}`, step)
            move(e.kind)
          }
      }
    }

    if (actor && step > 0) prev = { actor, state: state.get(actor) ?? 'start' }
  }

  return features
}

/** A uniformly random 64-bit value. */
export function draw64(random: Random): bigint {
  return (BigInt(random.next()) << 32n) | BigInt(random.next())
}

interface Entry {
  trial: Trial
  choices: number[]
  counts: number[]
  /** Whether each branching step chose a due timer. */
  timers: boolean[]
}

/** A run that reached a feature, and the branching index where it first did. */
interface Witness {
  entry: Entry
  at: number
}

/** Witnesses kept per feature. */
const witnessesPerFeature = 3
/** A feature reached by at most this many runs still takes witnesses of new seeds. */
const rare = 16

export interface SearchOptions {
  /** The workload every fresh trial starts from. */
  knobs: Knobs
  mutant?: Trial['mutant']
  /** Key of the search's own randomness: the same key gives the same sequence of trials. */
  key: bigint
  /** Uniformly random seeds instead (the baseline coverage guidance is compared with). */
  random?: boolean
  /** Also try neighbouring workloads (one more or fewer worker or job, another horizon). */
  vary?: boolean
}

export type Mutation = 'fresh' | 'delay' | 'flip' | 'resuffix' | 'reschedule' | 'knobs'

/** The search: proposes trials and learns from their runs. */
export class Search {
  /** Runs kept as witnesses. */
  corpus = 0
  /** Runs that reached each feature. */
  readonly hits = new Map<string, number>()
  /** Mutants aimed at each feature. */
  readonly tries = new Map<string, number>()
  /** The mutation that produced the latest trial, and the feature it aimed at. */
  op: Mutation = 'fresh'
  target = ''
  readonly #witnesses = new Map<string, Witness[]>()
  readonly #rng: Random
  readonly #options: SearchOptions

  constructor(options: SearchOptions) {
    this.#options = options
    this.#rng = new Random(options.key)
  }

  get features(): number {
    return this.hits.size
  }

  /** The next trial to run. */
  next(): Trial {
    const rng = this.#rng
    const { knobs: base, mutant } = this.#options
    this.op = 'fresh'
    this.target = ''

    if (this.#options.random || !this.#witnesses.size || rng.chance(0.2))
      return { seed: draw64(rng), knobs: base, mutant }

    // A feature, with weight 1/(hits + tries)²: the rarer the behaviour, the more attention it
    // gets, until mutants aimed at it keep leading nowhere.
    const features = [...this.#witnesses.keys()]
    const weights = features.map(
      (f) => 1 / ((this.hits.get(f) ?? 1) + (this.tries.get(f) ?? 0)) ** 2,
    )
    let x = rng.float() * weights.reduce((a, b) => a + b, 0)
    let index = 0

    while (index < weights.length - 1 && x >= weights[index]!) x -= weights[index++]!

    this.target = features[index]!
    this.tries.set(this.target, (this.tries.get(this.target) ?? 0) + 1)
    const { entry, at: target } = rng.pick(this.#witnesses.get(this.target)!)
    const { seed, knobs } = entry.trial
    const roll = rng.float()
    const key = draw64(rng)

    if (roll < 0.1 && this.#options.vary) {
      this.op = 'knobs'
      return { seed, knobs: neighbour(knobs, rng), mutant }
    }

    if (roll < 0.2) {
      this.op = 'reschedule'
      return { seed, knobs, mutant, schedule: { prefix: [], key } }
    }

    if (roll < 0.55) {
      // From the last step at or before the feature where the clock won a race.
      let at = target

      while (at > 0 && !entry.timers[at]) at--

      this.op = 'delay'
      return {
        seed,
        knobs,
        mutant,
        schedule: { prefix: entry.choices.slice(0, at), key, delay: 1 + rng.int(8) },
      }
    }

    // Mostly at the step where the feature appeared, sometimes a little before it.
    const at = Math.max(0, target - rng.pick([0, 0, 0, 0, 0, 0, 0, 1, 1, 2]))
    const prefix = entry.choices.slice(0, at)

    const n = entry.counts[at] ?? 1

    if (roll < 0.8 && n > 1) {
      this.op = 'flip'
      const alt = (entry.choices[at]! + 1 + rng.int(n - 1)) % n
      return { seed, knobs, mutant, schedule: { prefix: [...prefix, alt], key } }
    }

    this.op = 'resuffix'
    return { seed, knobs, mutant, schedule: { prefix: entry.choices.slice(0, at + 1), key } }
  }

  /** Learns from a run of a proposed trial. Returns the number of new features it reached. */
  learn(result: TrialRun): number {
    const follow = result.follow!
    let entry: Entry | undefined
    let fresh = 0

    for (const [feature, step] of signature(result.events)) {
      const hits = (this.hits.get(feature) ?? 0) + 1
      this.hits.set(feature, hits)

      if (hits === 1) fresh++

      if (this.#options.random) continue

      const witnesses = this.#witnesses.get(feature) ?? []
      const full = witnesses.length >= witnessesPerFeature

      // A full list takes a new seed only while the feature is rare, in place of its oldest.
      if (full && (hits > rare || witnesses.some((w) => w.entry.trial.seed === result.trial.seed)))
        continue

      if (!entry) {
        entry = {
          trial: result.trial,
          choices: follow.choices,
          counts: follow.counts,
          timers: follow.timers,
        }
        this.corpus++
      }

      // The branching choice that led to the step: the last one at or before it.
      let at = 0

      while (at + 1 < follow.steps.length && follow.steps[at + 1]! <= step) at++

      if (full) witnesses.shift()

      witnesses.push({ entry, at })
      this.#witnesses.set(feature, witnesses)
    }

    return fresh
  }
}

/** One step to a neighbouring workload: a worker, a job or half a second more or fewer. */
function neighbour(knobs: Knobs, rng: Random): Knobs {
  const next = { ...knobs }
  const delta = rng.pick([-1, 1])
  const field = rng.pick(['workers', 'mintJobs', 'horizonMs'] as const)

  if (field === 'workers') next.workers = Math.min(4, Math.max(2, next.workers + delta))
  else if (field === 'mintJobs') next.mintJobs = Math.min(4, Math.max(1, next.mintJobs + delta))
  else next.horizonMs = Math.min(5_000, Math.max(1_000, next.horizonMs + delta * 500))

  return next
}
