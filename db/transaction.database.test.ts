// The production transaction adapter (db/index.ts `postgres`) on real PostgreSQL. It sits outside
// the simulation boundary: the simulator replaces it with its statement scheduler (sim/storage.ts),
// which reproduces these settings and the COMMIT check, so this is the smallest property-based
// check of the adapter itself. Properties, over random session settings and workloads:
//   - every transaction runs READ COMMITTED with synchronous_commit on, a 5 s lock timeout and a
//     30 s statement timeout, whatever the session has, and the session keeps its own settings
//     afterwards (SET LOCAL, never SET);
//   - work that resolves commits its writes; work that throws rolls them back and rethrows its own
//     error; work that swallows a failed statement is refused ("Transaction did not commit"), as
//     PostgreSQL answers its COMMIT with ROLLBACK, and its writes are gone;
//   - at most 64 transactions are admitted at once; the rest are refused before taking a
//     connection.
// Mutations (documented one-off patches to db/index.ts, each reverted): dropping
// `SET LOCAL synchronous_commit=on`, or writing `SET` for `SET LOCAL`, fails the first property;
// dropping the COMMIT command check fails the second; an admission limit of 65 fails the third.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { Pool } from 'pg'
import { postgres } from './index.ts'

const url = process.env.DATABASE_URL
const skip = !url && 'requires a PostgreSQL server (DATABASE_URL)'
const session = fc.record({
  synchronous_commit: fc.constantFrom('off', 'local', 'remote_write', 'on', 'remote_apply'),
  lock_timeout: fc.integer({ min: 0, max: 600_000 }).map((ms) => `${ms}ms`),
  statement_timeout: fc.integer({ min: 0, max: 600_000 }).map((ms) => `${ms}ms`),
})
const show = `SELECT current_setting('synchronous_commit') AS synchronous_commit,
  current_setting('lock_timeout') AS lock_timeout,
  current_setting('statement_timeout') AS statement_timeout,
  current_setting('transaction_isolation') AS isolation`
const normalized = `SELECT current_setting('synchronous_commit') AS synchronous_commit,
  current_setting('lock_timeout')::interval AS lock_timeout,
  current_setting('statement_timeout')::interval AS statement_timeout`

test(
  'a transaction runs with durable commits and bounded waits; the session keeps its settings',
  { skip },
  async (t) => {
    const pool = new Pool({ connectionString: url, max: 1 })
    t.after(() => pool.end())
    const db = postgres(pool)
    await fc.assert(
      fc.asyncProperty(session, async (settings) => {
        for (const [name, value] of Object.entries(settings))
          await pool.query(`SELECT set_config($1,$2,false)`, [name, value])

        const before = (await pool.query(normalized)).rows[0]
        const inside = (await db.transaction((tx) => tx.query(show))).rows[0]
        assert.deepEqual(inside, {
          synchronous_commit: 'on',
          lock_timeout: '5s',
          statement_timeout: '30s',
          isolation: 'read committed',
        })
        assert.deepEqual((await pool.query(normalized)).rows[0], before)
        assert.equal(before.synchronous_commit, settings.synchronous_commit)
      }),
      { seed: 0xdb1, numRuns: 25 },
    )
  },
)

test('only completed work commits; a failure keeps none of its writes', { skip }, async (t) => {
  const pool = new Pool({ connectionString: url, max: 1 })
  t.after(() => pool.end())
  const db = postgres(pool)
  await pool.query('CREATE TEMP TABLE written (v int)')
  const ending = fc.constantFrom('resolve', 'throw', 'swallow')
  const writes = fc.array(fc.integer(), { minLength: 1, maxLength: 5 })
  await fc.assert(
    fc.asyncProperty(writes, ending, async (values, end) => {
      await pool.query('TRUNCATE written')
      const failure = new Error('work failed')
      const done = db.transaction(async (tx) => {
        for (const v of values) await tx.query('INSERT INTO written VALUES ($1)', [v])

        if (end === 'throw') throw failure

        if (end === 'swallow') await tx.query('SELECT 1/0').catch(() => {})

        return values.length
      })

      if (end === 'resolve') assert.equal(await done, values.length)
      else if (end === 'throw') await assert.rejects(done, (e) => e === failure)
      else await assert.rejects(done, /Transaction did not commit/)

      const { rows } = await pool.query('SELECT count(*)::int AS n FROM written')
      assert.equal(rows[0].n, end === 'resolve' ? values.length : 0)
    }),
    { seed: 0xdb2, numRuns: 25 },
  )
})

test('at most 64 transactions are admitted at once', { skip }, async (t) => {
  const pool = new Pool({ connectionString: url, max: 4 })
  t.after(() => pool.end())
  const db = postgres(pool)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 96 }), async (n) => {
      const results = await Promise.allSettled(
        Array.from({ length: n }, () => db.transaction((tx) => tx.query('SELECT 1'))),
      )
      const refused = results.filter(
        (r) => r.status === 'rejected' && /Database admission limit/.test(String(r.reason)),
      )
      assert.equal(refused.length, Math.max(0, n - 64))
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, Math.min(n, 64))
    }),
    { seed: 0xdb3, numRuns: 10 },
  )
})
