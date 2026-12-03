// The mutants of the relay handoff (sim/domain/relay/handoff.ts `handoffMutants`), persistence and
// binding alike, each break a handoff property on their pinned witness while the real code holds on
// the same seed (sim/witness/domain-relay.ts); the witnesses share that seed, so one real run serves
// them all. A drifted witness fails with the command that pins a fresh one.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Cluster } from '../../storage.ts'
import { domainRelayWitnesses } from '../../witness/domain-relay.ts'
import { confirmPinned } from '../../witnesses.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('each persistence mutant fails the handoff properties on its pinned witness', async () => {
  for (const witness of domainRelayWitnesses(['persist-any-time', 'persist-any-state']))
    await confirmPinned(cluster, witness)
})

test('each binding mutant fails the handoff properties on its pinned witness', async () => {
  for (const witness of domainRelayWitnesses(['any-owner', 'attempt-nonce-shifted']))
    await confirmPinned(cluster, witness)
})
