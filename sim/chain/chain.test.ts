// Properties of the simulated Tempo chain over random transactions, ticks and faults
// (S4). fast-check runs derandomized from a fixed seed.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { properties } from './oracle.ts'
import { duplicates, run, scenario } from './workload.ts'

const all = new Set(properties)
const options = { seed: 0x5e4 }

test('conservation, nonces, receipts, finality and logs hold under every fault', async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (s) => {
      await run(s, all)
    }),
    { ...options, numRuns: 200 },
  )
})

test('the same seed and inputs give an identical chain history', async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async (s) => {
      const first = await run(s, new Set())
      const second = await run(s, new Set())
      assert.equal(second.chain.digest(), first.chain.digest())
      assert.deepEqual(second.chain.inspect.transcript(), first.chain.inspect.transcript())
    }),
    { ...options, numRuns: 50 },
  )
})

test('a duplicated submission never mints twice', async () => {
  await fc.assert(
    fc.asyncProperty(duplicates, async (s) => {
      await run(s, new Set(['exactly-once', 'conservation']))
    }),
    { ...options, numRuns: 100 },
  )
})
