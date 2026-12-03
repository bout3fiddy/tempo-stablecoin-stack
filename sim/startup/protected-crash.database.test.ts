// Seeded deterministic simulation of HostClock propagation into PostgreSQL (DST-02) and
// protected startup resilience under co-located NTP wall-clock jumps (DST-03).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { HostClock } from '../process.ts'
import { defaultEpoch, virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import { Cluster, SimulatedStorage } from '../storage.ts'
import { runProtectedStartup } from './protected.ts'
import { Ledgers } from './world.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 48n) - 1n })
const jumpArb = fc.integer({ min: -600_000, max: 600_000 }).filter((n) => n !== 0)

let cluster: Cluster
let ledgers: Ledgers

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
  ledgers = await Ledgers.open(cluster)
})

after(async () => {
  await ledgers?.close()
  await cluster?.close()
})

async function queryTimes(storage: SimulatedStorage) {
  return storage.db.transaction(async (tx) => {
    const { rows } = await tx.query<{ now_ms: string; clock_ms: string }>(
      `SELECT floor(extract(epoch FROM now()) * 1000)::bigint::text AS now_ms,
        floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS clock_ms`,
    )
    return { nowMs: Number(rows[0]!.now_ms), clockMs: Number(rows[0]!.clock_ms) }
  })
}

async function runClockJump(seed: bigint, jumpMs: number) {
  const database = await cluster.create()
  const sim = new Simulator({ seed })
  const runtime = virtualRuntime(sim)
  const host = new HostClock(sim)
  const storage = new SimulatedStorage(sim, cluster, database, {
    epoch: defaultEpoch,
    clockOffset: () => host.offset,
  })
  const observed: { beforeNow: number; midClock: number; afterNow: number; resetNow: number } = {
    beforeNow: 0,
    midClock: 0,
    afterNow: 0,
    resetNow: 0,
  }

  try {
    void sim.spawn('clock-actor', async () => {
      const start = await queryTimes(storage)
      observed.beforeNow = start.nowMs
      assert.equal(start.nowMs, defaultEpoch + sim.now)
      assert.equal(start.clockMs, defaultEpoch + sim.now)

      // Mid-transaction HostClock jump must update clock_timestamp() while keeping now() stable.
      await storage.db.transaction(async (tx) => {
        const before = await tx.query<{ now_ms: string }>(
          `SELECT floor(extract(epoch FROM now()) * 1000)::bigint::text AS now_ms`,
        )
        host.jump(jumpMs)
        const mid = await tx.query<{ now_ms: string; clock_ms: string }>(
          `SELECT floor(extract(epoch FROM now()) * 1000)::bigint::text AS now_ms,
            floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS clock_ms`,
        )
        assert.equal(Number(mid.rows[0]!.now_ms), Number(before.rows[0]!.now_ms))
        observed.midClock = Number(mid.rows[0]!.clock_ms)
        assert.equal(observed.midClock, defaultEpoch + sim.now + host.offset)
      })

      const afterJump = await queryTimes(storage)
      observed.afterNow = afterJump.nowMs
      assert.equal(afterJump.nowMs, defaultEpoch + sim.now + jumpMs)
      assert.equal(afterJump.clockMs, defaultEpoch + sim.now + jumpMs)

      await runtime.scheduler.sleep(500)
      host.reset()
      const afterReset = await queryTimes(storage)
      observed.resetNow = afterReset.nowMs
      assert.equal(afterReset.nowMs, defaultEpoch + sim.now)
    })
    await sim.run()
  } finally {
    await storage.close()
    await cluster.drop(database)
  }

  return { hash: sim.log.hash, observed }
}

test('HostClock jumps propagate into PostgreSQL sim.now and sim.clock', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, jumpArb, async (seed, jumpMs) => {
      const first = await runClockJump(seed, jumpMs)
      const second = await runClockJump(seed, jumpMs)
      assert.equal(second.hash, first.hash)
      assert.deepEqual(second.observed, first.observed)
    }),
    { seed: 0xc10c, numRuns: runs(6, 20) },
  )
})

test('protected startup holds invariants and replays deterministically', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const first = await runProtectedStartup(ledgers, seed)
      assert.deepEqual(first.violations, [], `seed ${seed}`)
      const second = await runProtectedStartup(ledgers, seed)
      assert.equal(second.hash, first.hash)
    }),
    { seed: 0x9a80, numRuns: runs(1, 6) },
  )
})
