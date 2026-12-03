// Outbox leases under racing broadcasters (sim/outbox.ts), on real PostgreSQL: the production
// issuer, outbox and transport, two or three broadcasters with stops longer than a lease, lost
// commit acknowledgements and a lagging finality. Exclusive leases, sends only under a live
// lease, one set of signed bytes per deposit and no resend of an included transaction, closed
// attempts that stay closed, one mint per deposit, and progress, on every seed; a seed replays
// exactly, also while the heap changes under it. The mutants are caught in
// outbox/leases.database.test.ts and outbox/bytes.database.test.ts. The push runs one fresh seed
// of each property, the sweep (SIM_SWEEP=1) 60 and 10.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from './budget.ts'
import { broken, runOutbox } from './outbox.ts'
import { Cluster } from './storage.ts'
import { outboxReplay } from './witness/outbox.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('the outbox properties hold as broadcasters race, stop and lose replies', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runOutbox(cluster, seed)
      assert.deepEqual(
        run.violations,
        [],
        `seed ${seed} broke ${broken(run).join(', ')}; replay: ${outboxReplay(seed)}`,
      )
      assert.ok(run.claims > 0 && run.sends > 0, `seed ${seed} never broadcast`)
    }),
    { seed: 0x0b0c, numRuns: runs(1, 60) },
  )
})

// The second run has a connection outside the simulator vacuum the ledger throughout, in real
// time: the heap then changes at moments no seed decides, as opportunistic pruning changes it on
// a loaded machine, so an unordered read returns rows in another order. Before the scenario's own
// reads were ordered, a seed's log diverged at its auditor's read on a loaded push check (seed 19)
// and here on seeds 4, 6, 7 and 8 of 1-8.
test('the same seed gives the same log hash, however PostgreSQL lays out the heap', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runOutbox(cluster, seed)
      const b = await runOutbox(cluster, seed, { vacuum: true })
      assert.equal(a.hash, b.hash, `seed ${seed}: the log depends on the heap's row order`)
      assert.equal(a.statements, b.statements)
    }),
    { seed: 0x0b0d, numRuns: runs(1, 10) },
  )
})
