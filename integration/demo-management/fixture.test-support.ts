// The hosted demo dashboard over real components: Postgres (or PGlite) with the service's own
// migrations (011 included), the real payments ledger and corporate deposit path, the report and
// serving application, and the production node:http listener. Only the chain and the testnet
// faucet are controlled: the faucet records every request it receives and the chain proves a
// faucet grant final once a test includes it. Its receipts are read by the live faucet adapter
// (faucetCapability), so finality, canonical-block and credit checks run as deployed. The Fee AMM pool runs through the production host
// path (`poolBroker`): the relay on its private socket with its pinned relay.json, the app's
// availability check and capability, and the real broker over its journal in the same database,
// with only the Moderato chain, KMS and the faucet controlled (integration/pool-funding).
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  TransactionReceiptNotFoundError,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { Abis } from 'viem/tempo'
import type { Database } from '../../db/index.ts'
import { testDatabase } from '../../db/test-database.ts'
import { p as feePins } from '../../chain/fee-amm/fixture.test-support.ts'
import { relayHandler } from '../../deploy/pool-broker/relay.ts'
import type { PoolFundingPort } from '../../server/pool-funding/capability.ts'
import { BrokerRefusedInvoke, parseBrokerRequest } from '../../server/pool-funding/contract.ts'
import { brokerJournal } from '../../server/pool-funding/journal.ts'
import {
  brokerFor,
  controlledWorld as poolWorld,
  hostedPool,
  postgresRecords,
} from '../pool-funding/world.test-support.ts'
import type { ReadInventory } from '../../server/admin/chain.ts'
import { demoOrigin } from '../../server/admin/demo.ts'
import { topUpJournal } from '../../server/admin/demo-journal.ts'
import { demoTopUps } from '../../server/admin/demo-topups.ts'
import {
  faucetCapability,
  sponsorCapability,
  type DemoDashboard,
} from '../../server/admin/demo-wiring.ts'
import { createLedger } from '../../server/admin/ledger.ts'
import { createReport } from '../../server/admin/report.ts'
import { application } from '../../server/main/app.ts'
import { httpIntake } from '../../server/main/listener.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { createOperations } from '../../server/payments/operations.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { system } from '../../shared/runtime/index.ts'
import { tokenUnits } from '../../shared/units.ts'
import { operator, p } from '../../sim/service.ts'

export { demoOrigin, feePins, p }

export const credential = 'demo operator credential that no visitor ever receives'
export const explorerBase = 'https://explore.testnet.tempo.xyz'

const emptyInventory: ReadInventory = async (_deployment, pin, wallets) => ({
  blockHash: zeroHash,
  head: BigInt(pin.number),
  supply: tokenUnits(0n),
  balances: new Map(wallets.map((wallet) => [wallet, tokenUnits(0n)])),
  poolId: zeroHash,
  lpShares: 0n,
  lpSupply: 0n,
})

/**
 * The controlled chain and faucet, shared by every service instance of one test. `faucet` lists
 * every grant request that reached the faucet, so a test proves none repeats; `receipts` counts
 * receipt reads. `seconds` is the wall clock every instance reads. The fault switches make the
 * next faucet call or sponsor deposit fail after (`Lost`) or without (`Refused`) its effect.
 * An included grant credits its own wallet in the fee token unless `creditTo` or `creditAsset`
 * says otherwise; `reorged` moves its block off the canonical chain.
 */
export function controlledWorld() {
  return {
    seconds: 1001,
    faucet: [] as Address[],
    receipts: 0,
    included: false,
    reverted: false,
    reorged: false,
    creditTo: null as Address | null,
    creditAsset: null as Address | null,
    faucetLost: false,
    depositLost: false,
    depositRefused: false,
    deposits: 0,
  }
}

export type World = ReturnType<typeof controlledWorld>

export async function migratedDatabase(t: TestContext) {
  const { db, close } = await testDatabase()
  t.after(close)
  await migrateService(db, system.files)
  await db.transaction((tx) =>
    tx.query("INSERT INTO scan_cursors VALUES ($1,$2,'settlement',1,$3)", [
      p.chainId,
      p.controller.toLowerCase(),
      zeroHash,
    ]),
  )
  return db
}

/** The hash the controlled faucet returns for its `n`th grant (1-based). */
export function faucetHash(n: number) {
  return keccak256(`0x${n.toString(16).padStart(2, '0')}`)
}

/**
 * The Moderato reads the live faucet adapter makes: a finalized head at the world clock, the
 * canonical block hash at each height, and the receipt of each grant the faucet returned.
 */
function faucetChain(world: World) {
  const included = 90n
  const canonical = (n: bigint) => keccak256(`0x${n.toString(16).padStart(8, '0')}`)
  return {
    getChainId: async () => 42431,
    async getBlock(args: { blockTag?: 'finalized'; blockNumber?: bigint }) {
      if (args.blockTag === 'finalized')
        return { number: 100n, hash: canonical(100n), timestamp: BigInt(world.seconds) }

      return { hash: canonical(args.blockNumber!) }
    },
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      world.receipts++
      const grant = world.faucet.findIndex((_, i) => faucetHash(i + 1) === hash)

      if (grant < 0 || !(world.included || world.reverted))
        throw new TransactionReceiptNotFoundError({ hash })

      const to = world.creditTo ?? world.faucet[grant]!
      const credit = {
        address: world.creditAsset ?? feePins.validatorToken,
        topics: encodeEventTopics({
          abi: Abis.tip20,
          eventName: 'Transfer',
          args: { from: zeroAddress, to },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }], [1_000_000n]),
      }
      return {
        transactionHash: hash,
        blockNumber: included,
        blockHash: world.reorged ? keccak256(hash) : canonical(included),
        status: world.reverted ? 'reverted' : 'success',
        logs: world.reverted ? [] : [credit],
      }
    },
    request: async () => {
      throw new Error('The controlled faucet funds through `fund`')
    },
  }
}

/** The real payment operations of one service instance, with the mint route delivered. */
export function paymentOperations(db: Database, now: () => Date) {
  const unexpected = async () => {
    throw new Error('Unexpected chain call')
  }
  return createOperations({
    ...p,
    db,
    sponsorWallet: p.sponsor,
    runtime: system,
    now,
    relay: { prepare: unexpected },

    // The controlled chain's answer to the mint route review: delivered to the requested wallet.
    reviewRoute: async ({ requestedAddress }) => ({
      requestedAddress,
      resolvedReceiver: requestedAddress,
      blockHash: zeroHash,
      expectedDisposition: 'delivered',
    }),
  })
}

/**
 * The pool broker behind the host relay for one test, journaled in `db`. `chain` is the
 * controlled Moderato world of integration/pool-funding (its own clock: `chain.advance`);
 * `received` lists every request that reached the broker, in order. `loseNextReply` lets the
 * broker run, then loses its answer on the way back, as a Lambda timeout would;
 * `refuseNextInvoke` has the relay's invoke refused before the broker runs, as an IAM denial or
 * a throttle would; `dropNextRequest` loses the request itself with an unknown outcome, so the
 * app cannot tell it from a lost reply. The relay's availability cache reads the dashboard
 * world's clock.
 */
export async function poolBroker(t: TestContext, db: Database, world: World) {
  await db.transaction((tx) =>
    tx.exec(`CREATE TABLE IF NOT EXISTS pool_broker_records (
      key text PRIMARY KEY,
      version integer NOT NULL CHECK (version > 0),
      body text NOT NULL)`),
  )
  const chain = poolWorld()
  const store = postgresRecords(db, randomUUID())
  const received: { requestId: string; action: string }[] = []
  const faults = { loseNextReply: false, refuseNextInvoke: false, dropNextRequest: false }
  const relay = await hostedPool(
    relayHandler(async (payload) => {
      if (faults.refuseNextInvoke) {
        faults.refuseNextInvoke = false
        throw new BrokerRefusedInvoke('Broker invoke refused (403)')
      }

      if (faults.dropNextRequest) {
        faults.dropNextRequest = false
        throw new Error('the connection to Lambda reset; the request may not have arrived')
      }

      received.push(parseBrokerRequest(payload))
      const reply = JSON.stringify(await brokerFor(chain, store).handle(payload))

      if (faults.loseNextReply) {
        faults.loseNextReply = false
        throw new Error('the broker ran; its reply was lost')
      }

      return reply
    }),
    () => world.seconds * 1000,
  )
  t.after(relay.stop)
  return {
    ...relay,
    chain,
    store,
    received,
    faults,

    /** The broker's own journal record of `id`, or null. */
    record: async (id: string) => (await brokerJournal(store).read(id)).request?.value ?? null,
  }
}

/** The demo capabilities of one service instance over `db`, with the controlled faucet. */
export function demoCapabilities(
  db: Database,
  world: World,
  ops: ReturnType<typeof createOperations>,
  pool: PoolFundingPort | null = null,
): DemoDashboard {
  const sponsor = sponsorCapability(ops, p.sponsor)
  return {
    origin: demoOrigin,
    topUps: demoTopUps({
      journal: topUpJournal(db),
      recipients: {
        sponsor: p.sponsor,
        issuer: p.issuer,
        treasury: feePins.treasury,
        poolId: feePins.poolId,
        feeSymbol: p.feeSymbol,
        feeToken: feePins.validatorToken,
      },
      explorerBase,
      now: () => new Date(world.seconds * 1000),
      sponsor: {
        async deposit(key, amount) {
          world.deposits++

          if (world.depositRefused) {
            world.depositRefused = false
            throw Object.assign(new Error('deposits paused'), { status: 409 })
          }

          const operation = await sponsor.deposit(key, amount)

          // The ledger created the deposit, but its reply was lost on the way back.
          if (world.depositLost) {
            world.depositLost = false
            throw new Error('connection reset after the deposit committed')
          }

          return operation
        },
        delivered: sponsor.delivered,
      },
      faucet: {
        async fund(account) {
          world.faucet.push(account)

          if (world.faucetLost) throw new Error('faucet timed out after accepting')

          return [faucetHash(world.faucet.length)]
        },
        receipt: faucetCapability(
          faucetChain(world) as unknown as Parameters<typeof faucetCapability>[0],
          { now: () => world.seconds * 1000, monotonic: () => world.seconds * 1000 },
          [p.issuer, feePins.treasury],
        ).receipt,
      },
      pool,
    }),
  }
}

/**
 * One serving application on `db` behind the production listener. With `demo` it is the hosted
 * demo; without it, the guarded deployment every other origin gets. `pool` is the host's pool
 * funding port; without one the deployment has no pool broker.
 */
export async function serve(
  t: TestContext,
  db: Database,
  world: World,
  demo: boolean,
  pool: PoolFundingPort | null = null,
) {
  const unexpected = async () => {
    throw new Error('Unexpected chain call')
  }
  const ops = paymentOperations(db, () => new Date(world.seconds * 1000))
  const deployment = { ...p, ...operator, validatorToken: p.feeToken }
  const report = createReport(db, deployment, emptyInventory)
  const ledger = createLedger(db, deployment, {
    feeSymbol: p.feeSymbol,
    maxFeeUnits: p.maxFeeUnits,
    services: async () => [],
  })
  const app = application(
    db,
    p,
    ops,
    unexpected,
    { origin: demoOrigin, rpId: 'demousd.example', credential, runtime: system },
    undefined,
    undefined,
    Object.assign(report, { ledger }),
    new Diagnostics(() => {}, system),
    demo ? demoCapabilities(db, world, ops, pool) : null,
  )
  const fetchApp = async (request: Request) => app.fetch(request)
  const send = await transport(t, fetchApp)
  const get = (path: string, headers: Record<string, string> = {}) =>
    send(path, { headers, redirect: 'manual' })
  const post = (path: string, body: unknown, origin: string | null = demoOrigin) =>
    send(path, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...(origin !== null && { Origin: origin }),
      },
      body: JSON.stringify(body),
    })
  return { get, post, handle: fetchApp }
}

/** Only a sandbox that forbids sockets sets this; acceptance runs use the real listener. */
const inProcess = process.env.DEMO_TEST_TRANSPORT === 'in-process'

/**
 * Requests travel over the production node:http listener on a loopback port. Only a sandbox that
 * forbids sockets sets DEMO_TEST_TRANSPORT=in-process, which hands the same Request objects to
 * the same application without the socket; acceptance runs use the listener.
 */
async function transport(t: TestContext, handle: (request: Request) => Promise<Response>) {
  let port = 0

  if (!inProcess) {
    const intake = httpIntake({ hostname: '127.0.0.1', port: 0 }, handle, (bound) => {
      port = bound
    })
    await intake.open()
    intake.listening?.()
    t.after(async () => {
      intake.force?.()
      await intake.close()
    })
  }

  const base = inProcess ? 'http://127.0.0.1' : `http://127.0.0.1:${port}`
  return (path: string, init: RequestInit) =>
    inProcess ? handle(new Request(base + path, init)) : fetch(base + path, init)
}
