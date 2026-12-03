// Properties of the statement scheduler on real PostgreSQL (Decision 1).
// Every run gets a fresh database cloned from the migrated template. The claim demonstration's
// properties are in claim.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from './budget.ts'
import { EventLog, type Event } from './log.ts'
import { virtualRuntime } from './runtime.ts'
import { Simulator } from './scheduler.ts'
import { Cluster, SimulatedStorage, type StorageOptions } from './storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

/** Runs `body` as actors on a fresh simulated database; returns the run and its events. */
async function simulate(
  seed: bigint,
  options: StorageOptions,
  body: (env: {
    sim: Simulator
    storage: SimulatedStorage
    runtime: ReturnType<typeof virtualRuntime>
  }) => Promise<void>,
) {
  const database = await cluster.create()
  const sim = new Simulator({ seed, log: new EventLog({ keep: true }) })
  const runtime = virtualRuntime(sim)
  const storage = new SimulatedStorage(sim, cluster, database, options)

  try {
    let failure: unknown
    sim.spawn('main', () => body({ sim, storage, runtime })).catch((e: unknown) => (failure = e))
    const summary = await sim.run()

    if (failure) throw failure

    return { summary, events: sim.log.events, hash: sim.log.hash, storage }
  } finally {
    await storage.close()
    await cluster.drop(database)
  }
}

/** The scheduler's own record: at most one statement running, and one result per step. */
function checkSchedule(events: readonly Event[]) {
  const running = new Set<string>()
  const blocked = new Set<string>()
  let step = 0
  let results = 0

  for (const e of events) {
    if (e.step !== step) {
      assert.equal(running.size, 0, `step ${step} ended with ${[...running]} running`)
      step = e.step
      results = 0
    }

    const stmt = String(e.data.stmt)

    if (e.kind === 'send') {
      assert.equal(running.size, 0, `step ${e.step}: ${stmt} sent while ${[...running]} ran`)
      running.add(stmt)
    } else if (e.kind === 'block') {
      assert.ok(running.delete(stmt))
      blocked.add(stmt)
    } else if (e.kind === 'wake') assert.ok(blocked.delete(stmt))
    else if (e.kind === 'done' || e.kind === 'fail') {
      running.delete(stmt)
      results++
      assert.ok(results <= 1, `step ${e.step} resolved two statements`)
    }
  }

  assert.equal(running.size, 0)
  assert.equal(blocked.size, 0)
}

// Transactions over three rows and two advisory locks; `hold` keeps the locks across virtual time.
type Op =
  | { kind: 'update'; row: number }
  | { kind: 'lock'; key: number }
  | { kind: 'hold'; ms: number }
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('update' as const),
      row: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('lock' as const),
      key: fc.integer({ min: 1, max: 2 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('hold' as const),
      ms: fc.integer({ min: 0, max: 7_000 }),
    }),
  },
)
const txArb = fc.array(opArb, { minLength: 1, maxLength: 4 })
const actorsArb = fc.array(fc.array(txArb, { minLength: 1, maxLength: 3 }), {
  minLength: 2,
  maxLength: 4,
})

/** Runs a contention workload: each actor's transactions, then the committed total. */
async function contend(seed: bigint, actors: Op[][][]) {
  const codes: string[] = []
  let committed = 0
  let finished = 0
  const run = await simulate(seed, {}, async ({ sim, storage, runtime }) => {
    const { db } = storage
    await db.transaction((tx) =>
      tx.exec(`CREATE TABLE sim_rows(id int PRIMARY KEY, v int NOT NULL DEFAULT 0);
        INSERT INTO sim_rows(id) SELECT generate_series(1,3)`),
    )
    await Promise.all(
      actors.map((script, i) =>
        sim.spawn(`a${i}`, async () => {
          for (const [k, ops] of script.entries()) {
            await runtime.scheduler.sleep([0, 10, 1_000][(i + k) % 3]!)

            try {
              await db.transaction(async (tx) => {
                for (const op of ops) {
                  if (op.kind === 'update')
                    await tx.query('UPDATE sim_rows SET v=v+1 WHERE id=$1', [op.row])
                  else if (op.kind === 'lock')
                    await tx.query('SELECT pg_advisory_xact_lock($1)', [op.key])
                  else await runtime.scheduler.sleep(op.ms)
                }
              })
              committed += ops.filter((op) => op.kind === 'update').length
            } catch (error) {
              codes.push(String((error as { code?: string }).code))
            }
          }

          finished++
        }),
      ),
    )
    const { rows } = await db.transaction((tx) =>
      tx.query('SELECT sum(v)::int AS total FROM sim_rows'),
    )
    // Only committed increments survive; cancelled statements rolled their work back.
    assert.equal(rows[0]?.total, committed)
  })
  assert.equal(run.summary.stopped, 'idle')
  assert.equal(finished, actors.length)
  return { ...run, codes }
}

test('the scheduler never resolves two statements at once; contention stays exact', async () => {
  const codes = new Set<string>()
  let waits = 0

  await fc.assert(
    fc.asyncProperty(seedArb, actorsArb, async (seed, actors) => {
      const run = await contend(seed, actors)
      checkSchedule(run.events)
      waits += run.storage.lockWaits

      for (const code of run.codes) codes.add(code)
    }),
    { seed: 0xc0de, numRuns: runs(40, 80) },
  )

  // The workloads contended, reached both emulated failures, and failed in no other way.
  assert.ok(waits > 0)
  assert.ok(codes.has('40P01') && codes.has('55P03'), [...codes].join())
  assert.ok(
    [...codes].every((code) => ['40P01', '55P03', '57014'].includes(code)),
    [...codes].join(),
  )
})

test('contention replays: the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, actorsArb, async (seed, actors) => {
      const a = await contend(seed, actors)
      const b = await cluster.churned(() => contend(seed, actors))
      assert.equal(a.hash, b.hash)
    }),
    { seed: 0x2e91, numRuns: runs(5, 20) },
  )
})

// Every waiter on a transaction id is granted at once when it ends. Without the scheduler's hold,
// a rollback here let the remaining inserters race inside PostgreSQL: 50 of 200 seeds diverged.
test('waiters on one unique key replay exactly, whichever way the first inserter ends', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.integer({ min: 2, max: 4 }),
      fc.boolean(),
      async (seed, inserters, commit) => {
        const race = async () => {
          const outcomes: string[] = []
          const run = await simulate(seed, {}, async ({ sim, storage, runtime }) => {
            const { db } = storage
            await db.transaction((tx) => tx.exec('CREATE TABLE u(k int PRIMARY KEY, who text)'))
            await Promise.all(
              Array.from({ length: inserters }, (_, i) =>
                sim.spawn(`a${i}`, async () => {
                  try {
                    await db.transaction(async (tx) => {
                      await tx.query('INSERT INTO u VALUES (1,$1)', [`a${i}`])
                      await runtime.scheduler.sleep(10)

                      if (i === 0 && !commit) throw new Error('give up')
                    })
                    outcomes.push('ok')
                  } catch (error) {
                    outcomes.push(String((error as { code?: string }).code ?? 'gave up'))
                  }
                }),
              ),
            )
          })
          checkSchedule(run.events)
          return { hash: run.hash, outcomes: outcomes.sort() }
        }
        const a = await race()
        const b = await race()
        assert.equal(a.hash, b.hash)
        // Exactly one insert wins; a0 may give up only if it got there first; the rest conflict.
        const count = (outcome: string) => a.outcomes.filter((o) => o === outcome).length
        assert.equal(count('ok'), 1)
        assert.ok(count('gave up') <= (commit ? 0 : 1))
        assert.equal(count('23505') + count('gave up') + 1, inserters)
      },
    ),
    { seed: 0x1d5, numRuns: runs(8, 25) },
  )
})

test('SQL time is virtual: now() is the transaction start, clock_timestamp() now', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.integer({ min: 0, max: 10 ** 9 }),
      fc.integer({ min: 1, max: 10 ** 6 }),
      async (seed, start, pause) => {
        const seen: number[] = []
        await simulate(seed, {}, async ({ storage, runtime }) => {
          await runtime.scheduler.sleep(start)
          await storage.db.transaction(async (tx) => {
            // A migrated column default bound now() when the template was built.
            const read = async (name: string) => {
              const { rows } = await tx.query(
                `WITH probe AS (INSERT INTO schema_migrations(name,sha256) VALUES ($1,'probe')
                  RETURNING applied_at)
                SELECT (extract(epoch FROM now())*1000)::bigint AS now,
                  (extract(epoch FROM clock_timestamp())*1000)::bigint AS clock,
                  (SELECT (extract(epoch FROM applied_at)*1000)::bigint FROM probe) AS defaulted`,
                [name],
              )
              seen.push(...Object.values(rows[0] ?? {}).map(Number))
            }
            await read('sim-probe-1')
            await runtime.scheduler.sleep(pause)
            await read('sim-probe-2')
          })
          seen.push(runtime.clock.now())
        })
        const t0 = seen[6]! - pause
        assert.deepEqual(seen, [t0, t0, t0, t0, t0 + pause, t0, t0 + pause])
      },
    ),
    { seed: 0x71ce, numRuns: runs(10, 40) },
  )
})

test('lock_timeout and statement_timeout fire in virtual time', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.integer({ min: 1, max: 9_000 }),
      fc.integer({ min: 2_000, max: 8_000 }),
      async (seed, hold, statementLimit) => {
        let outcome = ''
        let at = -1
        const options = { statementTimeoutMs: statementLimit }
        await simulate(seed, options, async ({ sim, storage, runtime }) => {
          const { db } = storage
          const holder = sim.spawn('holder', () =>
            db.transaction(async (tx) => {
              await tx.query('SELECT pg_advisory_xact_lock(7)')
              await runtime.scheduler.sleep(hold)
            }),
          )
          const waiter = sim.spawn('waiter', async () => {
            await runtime.scheduler.sleep(1)

            try {
              await db.transaction((tx) => tx.query('SELECT pg_advisory_xact_lock(7)'))
              outcome = 'ok'
            } catch (error) {
              outcome = String((error as { code?: string }).code)
            }

            at = runtime.clock.monotonic()
          })
          await Promise.all([holder, waiter])
        })
        // The holder takes the lock at 0 and keeps it until `hold`; the waiter queues at 1.
        const limit = Math.min(5_000, statementLimit)
        const code = statementLimit < 5_000 ? '57014' : '55P03'

        if (hold - 1 < limit) assert.deepEqual([outcome, at], ['ok', Math.max(hold, 1)])
        else if (hold - 1 > limit) assert.deepEqual([outcome, at], [code, 1 + limit])
        else assert.ok(['ok', code].includes(outcome))
      },
    ),
    { seed: 0x7173, numRuns: runs(10, 30) },
  )
})

test('deadlocks are detected deadlock_timeout after the wait, in virtual time', async () => {
  const outcomes = new Set<string>()

  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const results: string[] = []
      const times: number[] = []
      await simulate(seed, {}, async ({ sim, storage, runtime }) => {
        const { db } = storage
        const locker = (first: number, second: number) => async () => {
          try {
            await db.transaction(async (tx) => {
              await tx.query('SELECT pg_advisory_xact_lock($1)', [first])
              await tx.query('SELECT pg_advisory_xact_lock($1)', [second])
            })
            results.push('ok')
          } catch (error) {
            results.push(String((error as { code?: string }).code))
            times.push(runtime.clock.monotonic())
          }
        }
        await Promise.all([sim.spawn('a', locker(1, 2)), sim.spawn('b', locker(2, 1))])
      })
      results.sort()
      outcomes.add(results.join())
      // Either the order avoided the cycle, or exactly one side lost after one virtual second.
      assert.ok(
        (results.join() === 'ok,ok' && !times.length) ||
          (results.join() === '40P01,ok' && times[0] === 1_000),
        results.join(),
      )
    }),
    { seed: 0xdead, numRuns: runs(30, 60) },
  )

  assert.deepEqual([...outcomes].sort(), ['40P01,ok', 'ok,ok'])
})
