// Clears a halted pool funding lane after the operator's review (deploy/pool-broker/apply, "A
// halted lane"), with the demo account's operator credentials (AWS_PROFILE, as for ./deploy.sh):
//
//   node deploy/pool-broker/unhalt.ts STATE_DIR            show the lane, its version and the
//                                                          float's nonces; changes nothing
//   node deploy/pool-broker/unhalt.ts STATE_DIR VERSION    clear the halt reviewed at VERSION
//
// STATE_DIR is the broker's state directory under ./deploy.sh's ($RUN_DIR/deploy-sh/pool-broker);
// its pool-broker.json names the journal table. POOL_BROKER_RPC_URL optionally overrides the
// Moderato RPC. Clearing writes `halted: null` and the float's finalized nonce in one conditional
// write on VERSION (server/pool-funding/journal.ts unhaltLane). Never edit the lane or a request
// record in the console: an edit that keeps the version can be overwritten by a stale broker
// write, and clearing `halted` alone halts again on the old nonce.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dynamoRecords, fixedCredentials } from '../../server/pool-funding/aws.ts'
import { moderatoClient } from '../../server/pool-funding/chain.ts'
import { brokerJournal, unhaltLane } from '../../server/pool-funding/journal.ts'

const [state, reviewed, ...rest] = process.argv.slice(2)

if (!state || rest.length || (reviewed !== undefined && !/^[1-9]\d{0,15}$/.test(reviewed))) {
  console.error('usage: node deploy/pool-broker/unhalt.ts STATE_DIR [VERSION]')
  process.exit(2)
}

const table: unknown = JSON.parse(readFileSync(join(state, 'pool-broker.json'), 'utf8')).journal

if (typeof table !== 'string') throw new Error('pool-broker.json names no journal table')

const exported = JSON.parse(
  execFileSync('aws', ['configure', 'export-credentials', '--format', 'process'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }),
)
const journal = brokerJournal(
  dynamoRecords(
    {
      region: 'eu-north-1',
      credentials: fixedCredentials({
        accessKeyId: exported.AccessKeyId,
        secretAccessKey: exported.SecretAccessKey,
        sessionToken: exported.SessionToken ?? null,
        expiresAt: null,
      }),
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      timeout: (ms) => AbortSignal.timeout(ms),
    },
    table,
  ),
)
const client = moderatoClient(process.env.POOL_BROKER_RPC_URL || undefined)

if ((await client.getChainId()) !== client.chain.id) throw new Error('The RPC is not Moderato')

const nonces = async (address: `0x${string}`) => {
  const [finalized, pending] = await Promise.all([
    client.getTransactionCount({ address, blockTag: 'finalized' }),
    client.getTransactionCount({ address, blockTag: 'pending' }),
  ])
  return { finalized, pending }
}

if (reviewed === undefined) {
  const { lane } = await journal.read('00000000-0000-4000-8000-000000000000')

  if (!lane) throw new Error('The journal has no lane yet')

  console.log(JSON.stringify({ version: lane.version, lane: lane.value }, null, 2))
  console.log(JSON.stringify({ float: await nonces(lane.value.float) }))
  console.log(
    lane.value.halted
      ? `Review the lane against the explorer, then rerun with VERSION ${lane.version}.`
      : 'The lane is not halted.',
  )
} else {
  const done = await unhaltLane(journal, nonces, Number(reviewed))
  console.log(`Cleared "${done.cleared}" at nonce ${done.nonce}; the lane is at ${done.version}.`)
}
