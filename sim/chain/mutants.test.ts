// Evidence that each chain property can fail: a deliberately broken chain (a mutant) must produce
// a counterexample for the property aimed at it, with that property's own violation message.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import type { Mutant } from './chain.ts'
import type { Property } from './oracle.ts'
import { duplicates, run, scenario } from './workload.ts'

const options = { seed: 0x5e4, numRuns: 300, endOnFailure: true }
const cases: [Mutant, Property, typeof scenario][] = [
  ['mint-skips-supply', 'conservation', scenario],
  ['revert-keeps-nonce', 'nonces', scenario],
  ['early-receipt', 'receipts', scenario],
  ['finality-rollback', 'finality', scenario],
  ['logs-drop-last-block', 'logs', scenario],
  ['duplicate-reexecutes', 'exactly-once', duplicates],
]

for (const [mutant, property, inputs] of cases)
  test(`the ${property} property catches the ${mutant} chain`, async () => {
    const result = await fc.check(
      fc.asyncProperty(inputs, async (s) => {
        await run(s, new Set([property]), mutant)
      }),
      options,
    )
    assert.ok(result.failed, `${property} missed ${mutant}`)
    assert.match(String(result.errorInstance), new RegExp(`Error: ${property}: `))
  })

test('the determinism property catches state shared between chain instances', async () => {
  const result = await fc.check(
    fc.asyncProperty(scenario, async (s) => {
      const first = await run(s, new Set(), 'ambient-state')
      const second = await run(s, new Set(), 'ambient-state')
      assert.equal(second.chain.digest(), first.chain.digest())
    }),
    options,
  )
  assert.ok(result.failed, 'determinism missed ambient-state')
  assert.match(String(result.errorInstance), /Expected values to be strictly equal/)
})
