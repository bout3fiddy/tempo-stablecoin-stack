// The payments API under seeded clients (sim/domain/payments/scenario.ts), on real PostgreSQL: the
// whole service, Alice on the real wallet code and raw clients with their own passkeys. Refusals
// (malformed bodies and keys, conflicting terms, an occupied lane, a host clock behind the quote,
// every admission limit) change nothing; retries in any spelling, alone or at once, name one
// operation with one credit; a credit interrupted before its mint job or at COMMIT leaves
// nothing, and one whose COMMIT landed stands, its retry naming it; one signing lane per wallet,
// released by an unsigned quote's expiry and held by a signed attempt until the chain settles
// it, or at once by the owner's withdrawal, which a racing signature excludes; each admission
// limit refuses exactly the requests past it, concurrent ones included, and a freed slot admits
// the refused retry; a retry is answered from the ledger while the chain is unreachable.
//
// Every mutant of the payments API (`paymentsMutants`) is caught on its pinned witness
// (sim/witnesses.json), where the real code passes; a mutant run ends at its first violation. The
// witnesses share seed 3, the property's first seed, so one real run serves both. A sweep
// (SIM_SWEEP=1) also searches fresh seeds.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../../budget.ts'
import { paymentsMutantNames, paymentsReplay } from './scenario.ts'
import { paymentsSuite } from './witnessing.ts'

const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
const suite = paymentsSuite()

/** Every part of the scenario a seed must reach. */
const reached = [
  'new deposit',
  'concurrent new',
  'replay',
  'concurrent replay',
  'conflicting terms',
  'bad key',
  'interrupted credit (job-timeout)',
  'interrupted credit (commit-loss)',
  'interrupted credit (ack-lost)',
  'racing transfers',
  'redemption on an open lane',
  'replay prepared',
  'other recipient under the key',
  'quote expiry',
  'clock regression at admission',
  'retry after regression',
  'create while signed before its validity',
  'create while signed past its validity',
  'lane reopens',
  'review to withdraw',
  "withdraw another wallet's review",
  'withdraw an unknown operation',
  'withdraw a deposit',
  'withdraw a review',
  'withdraw again',
  'replay withdrawn',
  'lane free after withdrawal',
  'withdrawal races a signature',
  'withdraw while signed',
  'sixth deposit in a minute',
  'replay at the rate limit',
  'open-work limit',
  'seventeenth open operation',
  'global limit',
  'retry after a freed slot',
  'a deposit past capacity',
  'replay without the chain',
  'a transfer without the chain',
]

test('the payments API follows its rules for seeded clients', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await suite.real(seed)
      assert.deepEqual(run.violations, [], `seed ${seed}; replay: ${paymentsReplay(seed)}`)

      for (const what of reached) assert.ok(run.counts[what], `seed ${seed}: never reached ${what}`)
    }),
    // Seed 3 first: the witnesses' seed. On push, only it.
    { seed: 0x9a71, numRuns: runs(1, 60), examples: [[3n]] },
  )
})

test('the same seed gives the same log hash, the heap churned under the second run', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await suite.real(seed)
      const b = await suite.churned(seed)
      assert.equal(b.hash, a.hash, `seed ${seed}; replay: ${paymentsReplay(seed)}`)
    }),
    // On push, seed 3: its plain run is the property's.
    { seed: 0x9a72, numRuns: runs(1, 6), examples: [[3n]] },
  )
})

suite.confirm(paymentsMutantNames)
