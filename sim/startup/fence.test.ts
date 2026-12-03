// The production lifetime fence (server/main/fence.ts `sessionFence`), property-based over its
// only port, the pg pool: a dedicated lease that takes a session advisory lock, runs the work,
// unlocks and is destroyed, and whose loss at any point halts the instance. The simulator's fence
// (sim/storage.ts `SimulatedStorage.fence`) implements the same contract over a scheduled
// connection; sim/startup/protected.ts checks it on real PostgreSQL ("fence": a lost session
// halts the holder before its next write, and the lifetime and upgrade fences refuse while it is
// held). This file checks that the production fence wires the loss to the halt the same way,
// for a loss at every point of its life. It needs no database: the lease is a fake whose answers
// and loss the property draws, and nothing waits on time.
//
// Property: for any lock answer (granted or busy), work outcome, unlock answer and loss of the
// session (an `end` or `error` while the lock is requested, during the work, while unlocking, or
// after the release):
//   - halt is called, once, exactly when the session is lost between connect and release;
//   - a busy lock refuses (`ledger busy`) without running the work;
//   - otherwise the work runs once, between the lock and the unlock, and its value or error is
//     the fence's, unless the unlock is refused: that fails as `ledger fence lost`;
//   - the lease is released once, destroyed, with no listener left on it.
// Mutation: a one-off patch that drops `lease.on('end', lost)` fails it (see the S8 report).
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import fc from 'fast-check'
import type { Pool } from 'pg'
import { sessionFence } from '../../server/main/fence.ts'
import { runs } from '../budget.ts'

type Loss = 'none' | 'lock' | 'work' | 'unlock' | 'released'

interface Case {
  busy: boolean
  unlocked: boolean
  fails: boolean
  loss: Loss
  kind: 'end' | 'error'
}

/** One lease of a fake pool: answers the lock and unlock as the case says, loses itself there. */
class Lease extends EventEmitter {
  readonly trace: string[]
  releases: boolean[] = []

  constructor(
    private readonly c: Case,
    trace: string[],
  ) {
    super()
    this.trace = trace
  }

  lose(at: Loss) {
    if (this.c.loss !== at) return

    this.trace.push(`lost:${at}`)
    this.emit(at === 'released' ? 'end' : this.c.kind, new Error('connection lost'))
  }

  async query(sql: string) {
    const unlock = sql.includes('pg_advisory_unlock')
    this.trace.push(unlock ? 'unlock' : 'lock')
    await Promise.resolve()
    this.lose(unlock ? 'unlock' : 'lock')
    return { rows: [{ ok: unlock ? this.c.unlocked : !this.c.busy }] }
  }

  release(destroy?: boolean) {
    this.releases.push(destroy === true)
    this.trace.push('release')

    // Destroying the client ends its connection, as pg does.
    if (destroy) this.emit('end')
  }
}

const caseArb = fc.record({
  busy: fc.boolean(),
  unlocked: fc.boolean(),
  fails: fc.boolean(),
  loss: fc.constantFrom<Loss>('none', 'lock', 'work', 'unlock', 'released'),
  kind: fc.constantFrom<'end' | 'error'>('end', 'error'),
})

test('a lost fence session halts its holder, a busy one refuses, the lease goes', async () => {
  await fc.assert(
    fc.asyncProperty(caseArb, async (c) => {
      const trace: string[] = []
      const lease = new Lease(c, trace)
      const halts: string[] = []
      const pool = { connect: async () => lease } as unknown as Pool
      const runtime = {
        halt: ((code: number, reason: string) => {
          halts.push(`${code}:${reason}`)
          trace.push('halt')
        }) as never,
      }
      const failure = new Error('work failed')
      const outcome = await sessionFence(
        pool,
        runtime,
      )(async () => {
        trace.push('work')
        lease.lose('work')

        if (c.fails) throw failure

        return 'value'
      }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      lease.lose('released')

      const ran = !c.busy
      const reached: Loss[] = ['lock', ...(ran ? (['work', 'unlock'] as const) : [])]
      assert.equal(halts.length, reached.includes(c.loss) ? 1 : 0, trace.join(' '))

      if (halts.length) assert.deepEqual(halts, ['1:Ledger fence lost'])

      assert.equal(trace.filter((t) => t === 'work').length, ran ? 1 : 0)

      if (!ran) assert.match(String((outcome as { error?: Error }).error), /ledger busy/)
      else {
        const order = trace.filter((t) => ['lock', 'work', 'unlock', 'release'].includes(t))
        assert.deepEqual(order, ['lock', 'work', 'unlock', 'release'])

        // A refused unlock means the lock was not held to the end: that refusal wins.
        if (!c.unlocked)
          assert.match(String((outcome as { error?: Error }).error), /ledger fence lost/)
        else if (c.fails) assert.equal((outcome as { error?: unknown }).error, failure)
        else assert.deepEqual(outcome, { value: 'value' })
      }

      assert.deepEqual(lease.releases, [true])
      assert.equal(lease.listenerCount('end') + lease.listenerCount('error'), 0)
    }),
    { seed: 0xfe4ce, numRuns: runs(200, 2000) },
  )
})
