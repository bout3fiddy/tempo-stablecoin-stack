// Properties of the unified wallet history (server/payments/history.ts) over generated ledgers,
// on real PostgreSQL 18.7 (S8; formerly the example-based
// server/payments/history.database.test.ts). Each case seed draws a ledger the indexer and the
// payment flows could have written (ledger.ts) and walks the production history pages against an
// independent model of the documented feed (model.ts):
//   - every wallet's walk from newest is the model's pages exactly: open work first, movements by
//     (block, log), a request merged with a movement only where its verified delivery proves that
//     log (an ambiguous or shared leg never), a resolved unlinked request below the next linked
//     one, pages of 25 with only the last short, each entry once, only the owner's requests, no
//     movement above the wallet's pinned block and none before its first pinned read;
//   - a walk that meets new records (open requests, movements above its pin, a pin that advances)
//     reopens every issued page exactly as it was; one that meets a status change (a request
//     resolved, a pending leg proven) is refused (409, HistoryChanged) at every issued cursor; it
//     never shows an entry twice nor misses one that existed; a fresh walk is the model's again;
//   - each history mutant (mutants.ts) breaks one of them on its pinned case
//     (sim/witness/domain-history.ts), including the negative control: without the order
//     fingerprint a walk across a status change repeats an entry, or skips one.
// HISTORY_CASES=S[,S...] runs those case seeds first (the replay of a failure).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import {
  caseClient,
  historyReplay,
  historyWitness,
  historyWitnessKeys,
} from '../../witness/domain-history.ts'
import { confirmPinned } from '../../witnesses.ts'
import { changeCase, walkCase } from './cases.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const caseArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
const replays = (process.env.HISTORY_CASES ?? '')
  .split(',')
  .filter(Boolean)
  .map((s) => [BigInt(s)] as [bigint])
let cluster: Cluster
let connection: Awaited<ReturnType<typeof caseClient>>

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
  connection = await caseClient(cluster)
})

after(async () => {
  await connection?.close()
  await cluster?.close()
})

test('every wallet history is the model: each entry once, merged only where proven', async () => {
  await fc.assert(
    fc.asyncProperty(caseArb, async (seed) => {
      const { violations } = await walkCase(connection.client, seed)
      assert.deepEqual(violations, [], `replay: ${historyReplay(seed)}`)
    }),
    { seed: 0x41570, numRuns: runs(6, 400), examples: replays },
  )
})

test('a walk keeps its pages under new records, is refused on a status change', async () => {
  await fc.assert(
    fc.asyncProperty(caseArb, async (seed) => {
      const { violations } = await changeCase(connection.client, seed)
      assert.deepEqual(violations, [], `replay: ${historyReplay(seed)}`)
    }),
    { seed: 0x41571, numRuns: runs(6, 400), examples: replays },
  )
})

test('every history mutant breaks a history property on its pinned case', async () => {
  // The push confirms each pinned case (the real code holds it, the mutant does not) on this
  // file's connection; a sweep also searches afresh, so a property that lost its witness shows.
  const shared = async () => ({ client: connection.client, close: async () => {} })

  for (const key of historyWitnessKeys) {
    const witness = historyWitness(key, shared)
    await confirmPinned(cluster, witness)

    if (sweeping)
      assert.ok(
        await witness.search(cluster, 1_000n),
        `no fresh case from 1000 witnesses ${witness.id}`,
      )
  }
})
