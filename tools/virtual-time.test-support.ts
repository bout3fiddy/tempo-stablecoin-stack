// Virtual time for the supervisor properties (tools/fee-amm/browser, tools/passkey-browser). The
// global setTimeout and clearTimeout are replaced for one test, so a supervisor's deadline and
// grace timers join one queue with the scenario's own events; time moves only when the queue is
// stepped, and every promise chain settles between steps. Ties run in scheduling order.
import type { TestContext } from 'node:test'

type Entry = { at: number; seq: number; run: () => void }
export type Handle = { readonly id: number }

/** Lets every queued microtask run (one turn of the real event loop; virtual time stays). */
export const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

export class Clock {
  now = 0
  readonly timers: Handle[] = [] // created through the global setTimeout, in order
  readonly cleared = new Map<number, number>() // timer id -> virtual time of clearTimeout
  private seq = 0
  private readonly queue = new Map<number, Entry>()

  /** Runs `run` at absolute virtual time `at` (never earlier than now). */
  at(at: number, run: () => void): Handle {
    const id = ++this.seq
    this.queue.set(id, { at: Math.max(at, this.now), seq: id, run })
    return { id }
  }

  after(ms: number, run: () => void): Handle {
    return this.at(this.now + ms, run)
  }

  cancel(handle: unknown) {
    if (handle && typeof handle === 'object' && 'id' in handle && typeof handle.id === 'number') {
      this.queue.delete(handle.id)
      this.cleared.set(handle.id, this.now)
    }
  }

  armed(handle: Handle) {
    return this.queue.has(handle.id)
  }

  /** Steps the queue until `done()` holds, the queue is empty or the next entry is past `horizon`. */
  async run(done: () => boolean, horizon = Infinity) {
    for (;;) {
      await settle()

      if (done()) return

      let next: Entry | undefined

      for (const entry of this.queue.values()) {
        if (!next || entry.at < next.at || (entry.at === next.at && entry.seq < next.seq)) {
          next = entry
        }
      }

      if (!next || next.at > horizon) return

      this.queue.delete(next.seq)
      this.now = next.at
      next.run()
    }
  }
}

/** Replaces the global timers for the rest of test `t`; each call of the result starts a clock. */
export function virtualTimers(t: TestContext) {
  let clock = new Clock()
  t.mock.method(globalThis, 'setTimeout', ((run: (...args: unknown[]) => void, ms?: number) => {
    const handle = clock.after(Math.max(0, Number(ms) || 0), () => run())
    clock.timers.push(handle)
    return handle
  }) as unknown as typeof setTimeout)
  t.mock.method(globalThis, 'clearTimeout', ((handle?: unknown) =>
    clock.cancel(handle)) as typeof clearTimeout)
  return () => (clock = new Clock())
}

/** Waits in real time (event-loop turns, bounded) for work outside virtual time, such as files. */
export async function eventually(predicate: () => boolean, turns = 200_000) {
  for (let i = 0; i < turns && !predicate(); i++) await settle()

  return predicate()
}
