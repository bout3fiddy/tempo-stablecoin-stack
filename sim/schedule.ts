// Forced schedules (S7). A schedule names the choice at each branching step (a
// step with more than one candidate), in order, and then a scheduling stream for every later
// branching step. Exhaustive mode replays the interleavings it enumerates this way, and
// coverage-guided search mutates around a run by keeping a prefix of its choices and drawing the
// rest from a new stream. With an empty prefix and no key, a schedule draws exactly what the
// seed's own scheduling stream would, so it reproduces the seed's run, log hash included.
// A search may also delay due timers for a while after the prefix; every run records its choices,
// and the full list is what replays it, so that policy never needs a text form.
import { Random, stream } from './random.ts'
import type { Chooser } from './scheduler.ts'

export interface Schedule {
  /** The choice at each branching step, in order. */
  readonly prefix: readonly number[]
  /** Key of the stream for the branching steps after the prefix; default: the seed's own. */
  readonly key?: bigint
  /**
   * After the prefix, at this many branching steps where a due timer competes, pick among the
   * other candidates instead: work gets ahead of the clock (a delay-bounded perturbation).
   */
  readonly delay?: number
}

const digits = '0123456789abcdefghijklmnopqrstuvwxyz'

/**
 * `0102@0x1f`: one base-36 digit per choice, then the stream key. A choice of 36 or more (more
 * candidates than a step has ever had) switches to a comma list, which always holds a comma.
 */
export function formatSchedule(schedule: Schedule): string {
  const { prefix, key } = schedule
  const text = prefix.every((c) => c < digits.length)
    ? prefix.map((c) => digits[c]).join('')
    : `${prefix.join(',')},`
  return key === undefined ? text : `${text}@0x${key.toString(16)}`
}

export function parseSchedule(text: string): Schedule {
  const match = /^([\da-z]*|(?:\d+,)+\d*)(?:@(0x[\da-f]{1,16}))?$/.exec(text)

  if (!match) throw new Error(`invalid schedule ${text}`)

  const [, body = '', key] = match
  const prefix = body.includes(',')
    ? body.split(',').filter(Boolean).map(Number)
    : [...body].map((c) => digits.indexOf(c))
  return key === undefined ? { prefix } : { prefix, key: BigInt(key) }
}

/** A chooser that follows a schedule and records each branching choice it makes. */
export class Follow {
  /** The choice made at each branching step. */
  readonly choices: number[] = []
  /** How many candidates each branching step offered. */
  readonly counts: number[] = []
  /** The step number of each branching step. */
  readonly steps: number[] = []
  /** Whether each branching step chose a due timer over other candidates: the clock won. */
  readonly timers: boolean[] = []
  /** Index of the first prefix choice that did not fit (the code changed since), or -1. */
  diverged = -1
  readonly #prefix: readonly number[]
  readonly #rest: Random
  #delay: number

  constructor(schedule: Schedule, seed: bigint) {
    this.#prefix = schedule.prefix
    this.#delay = schedule.delay ?? 0
    this.#rest = schedule.key === undefined ? stream(seed, 'scheduling') : new Random(schedule.key)
  }

  /** The chooser for one run; `step` reads the simulator's current step. */
  chooser(step: () => number): Chooser {
    return ({ labels, timer }) => {
      const n = labels.length

      if (n === 1) return 0

      const i = this.choices.length
      let choice = this.#prefix[i]

      if (choice === undefined || this.diverged >= 0 || choice >= n) {
        if (choice !== undefined && this.diverged < 0) this.diverged = i

        if (this.#delay > 0 && timer === n - 1) {
          // The timer is the last candidate: pick among the others.
          this.#delay--
          choice = this.#rest.int(n - 1)
        } else choice = this.#rest.int(n)
      }

      this.choices.push(choice)
      this.counts.push(n)
      this.steps.push(step())
      this.timers.push(choice === timer)
      return choice
    }
  }

  /** The schedule that replays this run exactly. */
  get schedule(): Schedule {
    return { prefix: [...this.choices] }
  }
}
