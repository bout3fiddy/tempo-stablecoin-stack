// Interim drivers for the simulated chain until the S3 scheduler and seeded streams land
// (sim/random.ts and the actor scheduler belong to that milestone). They hold no state of their
// own beyond the virtual time they are given.
import { system, type Clock } from '../../shared/runtime/index.ts'
import type { SimulatedChain } from './chain.ts'

export interface ManualClock extends Clock {
  set(ms: number): void
  advance(ms: number): void
}

/** A virtual clock that moves only when told to. `onSet` mirrors it (e.g. into a mocked Date). */
export function manualClock(startMs: number, onSet?: (ms: number) => void): ManualClock {
  let now = startMs
  const set = (ms: number) => {
    if (ms < now) throw new Error('virtual time cannot go backwards')

    now = ms
    onSet?.(ms)
  }
  return { now: () => now, monotonic: () => now - startMs, set, advance: (ms) => set(now + ms) }
}

/** A SplitMix32 uint32 stream: a stand-in for one stream of sim/random.ts. */
export function seeded(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x9e3779b9) >>> 0
    let z = state
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0
    return (z ^ (z >>> 16)) >>> 0
  }
}

// Lets every promise continuation run. No I/O happens in simulation, so this is deterministic.
const turn = () => new Promise<void>((resolve) => system.scheduler.defer(resolve))

/** Steps virtual time to each due chain event until `work` settles (or `limitMs` passes). */
export async function settle<T>(
  chain: SimulatedChain,
  clock: ManualClock,
  work: Promise<T>,
  limitMs = 600_000,
): Promise<T> {
  let done = false
  const tracked = work.finally(() => {
    done = true
  })
  tracked.catch(() => {})
  const deadline = clock.now() + limitMs

  for (;;) {
    await turn()

    if (done) return tracked

    const next = chain.nextDue()

    if (next > deadline) throw new Error('simulated work did not settle')

    if (next > clock.now()) clock.set(next)

    chain.tick()
  }
}

/** Advances virtual time by `ms`, running every chain step due on the way. */
export async function advance(chain: SimulatedChain, clock: ManualClock, ms: number) {
  const target = clock.now() + ms

  for (;;) {
    await turn()
    const next = chain.nextDue()

    if (next > target) break

    if (next > clock.now()) clock.set(next)

    chain.tick()
  }

  if (target > clock.now()) clock.set(target)

  chain.tick()
  await turn()
}
