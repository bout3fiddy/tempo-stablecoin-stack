import { isAddressEqual, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { requireThat, type Client } from '../../chain/deploy/network.ts'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Operations as FeeOperations } from '../admin/amm-service.ts'
import { chainInventory } from '../admin/chain.ts'
import type { DemoDashboard } from '../admin/demo-wiring.ts'
import { createLedger } from '../admin/ledger.ts'
import { serviceBalances } from '../admin/services.ts'
import { createReport } from '../admin/report.ts'
import { liveSource, mintPricing, mintReview } from '../chain/live.ts'
import { createBank } from '../payments/bank.ts'
import { reportDatabase } from '../storage/report-database.ts'
import { outbox } from '../storage/outbox.ts'
import { broadcastDue, broadcastOne, rawNetwork } from '../submission/broadcast.ts'
import { issuance } from '../workers/issuance.ts'
import { payouts } from '../workers/payout.ts'
import { scanner } from '../workers/reconcile.ts'
import type { Window } from '../workers/scan-plan.ts'
import { clientBlockTime, linkMatcher, memoTopic, type BlockTime } from '../links/match.ts'
import type { Diagnostics, WorkerStage } from '../observability/diagnostics.ts'
import { application } from './app.ts'
import { referenceGate } from './config.ts'
import type { Deployment, Hooks, ReceiptSource } from './ports.ts'
import { sponsoredService } from './sponsored.ts'

function cachedFinalizedCursorTime(
  db: Database,
  p: Deployment,
  source: ReceiptSource,
  client: Client,
) {
  let cached: { hash: Hex; time: Date } | undefined
  return async (): Promise<Date | null> => {
    const {
      rows: [cursor],
    } = await db.transaction((tx) =>
      tx.query<{ block_number: string; block_hash: Hex }>(
        `SELECT block_number::text,block_hash FROM scan_cursors
        WHERE chain_id=$1 AND emitter=$2 AND stream='settlement'`,
        [p.chainId, p.controller.toLowerCase()],
      ),
    )

    if (!cursor) return null

    if (cached && cached.hash === cursor.block_hash) return cached.time

    const height = BigInt(cursor.block_number)

    // Status reads, signatures and deposits all ask for this time. When the block cannot be read
    // they answer from the last cursor time read, or none: both only defer a wallet-paid expiry.
    try {
      const block = source.history
        ? await source.history.block(height)
        : await client.getBlock({ blockNumber: height })
      const blockHash = block.hash?.toLowerCase()
      requireThat(blockHash === cursor.block_hash.toLowerCase(), 'Cursor hash changed')
      const time = new Date(Number(block.timestamp) * 1000)
      cached = { hash: cursor.block_hash, time }
      return time
    } catch {
      return cached?.time ?? null
    }
  }
}

function cachedBlockTime(token: Address, fallback: BlockTime) {
  const times = new Map<string, Date>()
  const key = (height: bigint, hash: Hex) => `${height}:${hash.toLowerCase()}`
  const preparePage = async (work: readonly Window[]) => {
    times.clear()

    for (const item of work) {
      if (!item.settle || item.receipt.status !== 'success') continue

      const hasMemo = item.receipt.logs.some(
        (l) => isAddressEqual(l.address, token) && l.topics[0] === memoTopic,
      )

      if (!hasMemo) continue

      const k = key(item.receipt.blockNumber, item.receipt.blockHash)

      if (!times.has(k)) {
        times.set(k, await fallback(item.receipt.blockNumber, item.receipt.blockHash))
      }
    }
  }
  const time: BlockTime = async (blockNumber, blockHash) =>
    times.get(key(blockNumber, blockHash)) ?? fallback(blockNumber, blockHash)
  return { preparePage, time }
}

const workerStageMap = {
  issue: 'worker_issue',
  broadcast: 'worker_broadcast',
  pollStalled: 'worker_poll_stalled',
  scan: 'worker_scan',
  expireUnsigned: 'worker_expire_unsigned',
  payout: 'worker_payout',
} as const satisfies Record<string, WorkerStage>

function createScannerWorker(
  db: Database,
  p: Deployment,
  client: Client,
  source: ReturnType<typeof liveSource>,
  reconcile: ReturnType<typeof outbox>['reconcile'],
  hooks: Hooks,
) {
  const progress = { head: null as string | null, scanFailed: false }
  const blockTimes = cachedBlockTime(p.token, clientBlockTime(client))
  const links = linkMatcher(p, blockTimes.time)
  const settle: typeof reconcile = async (tx, receipt) => {
    await reconcile(tx, receipt)
    await links(tx, receipt)
  }
  const scan = scanner(
    db,
    p,
    source,
    settle,
    hooks,
    undefined,
    (height) => {
      progress.head = String(height)
    },
    blockTimes.preparePage,
  )
  const scanOnce = async () => {
    try {
      const committed = await scan()
      progress.scanFailed = false
      return committed
    } catch (error) {
      progress.scanFailed = true
      throw error
    }
  }
  return { progress, scanOnce }
}

// Both entry points classify incompatible funding before constructing signers. The protected
// caller also verifies the sheet and worker safety checks. Maintenance never calls this factory.
// Every clock read and ID comes from `ports.runtime`. A fixture may override the ledger's wall
// clock (`now`) and IDs (`id`) without moving the chain-freshness clock, as before. `hooks` are
// the workers' crash seams (ports.ts); production passes none.
export function payments(
  db: Database,
  p: Deployment,
  client: Client,
  keys: { issuer: Hex; sponsor: Hex },
  policy: Parameters<typeof sponsoredService>[2],
  checks: Parameters<typeof sponsoredService>[4],
  ports: {
    runtime: Runtime
    source?: ReturnType<typeof liveSource>
    network?: ReturnType<typeof rawNetwork>
    now?: () => Date
    id?: () => string
    bank?: Parameters<typeof payouts>[1]
    hooks?: Hooks
  },
) {
  const { runtime } = ports
  const id = ports.id ?? (() => runtime.entropy.uuid())
  const hooks = ports.hooks ?? {}
  const price = mintPricing(client, p, keys.issuer, runtime.clock)
  const review = mintReview(p, price)
  const source = ports.source ?? liveSource(client, p)
  const cursorTime = cachedFinalizedCursorTime(db, p, source, client)
  const { ops, sponsored, expireUnsigned } = sponsoredService(
    db,
    p,
    policy,
    keys.sponsor,
    {
      ...checks,
      finalizedCursorTime: checks.finalizedCursorTime ?? cursorTime,
      receiptLookup: checks.receiptLookup ?? ((hash) => source.receipt(hash)),
    },
    (terms, signal) => {
      const isDeposit = terms.kind === 'deposit' || terms.kind === 'corporate_deposit'
      requireThat(isDeposit, 'Expected mint')
      referenceGate(p, terms.kind, terms.operationId)
      return review(terms, signal)
    },
    runtime,
    ports.now,
    id,
    hooks.afterCreditBeforeJob,
  )
  const now = () => Math.floor((ports.now?.().getTime() ?? runtime.clock.now()) / 1000)
  const issue = issuance(db, p, price, now, hooks, id)
  const writer = outbox(db, p, source, hooks, id)
  const { store, finalized, reconcile, pollStalled } = writer
  const broadcast = {
    store,
    finalized,
    network: ports.network ?? rawNetwork(client, p.chainId),
    ...(checks.senderAuthorized ? { senderAuthorized: checks.senderAuthorized } : {}),
  }
  const { progress, scanOnce } = createScannerWorker(db, p, client, source, reconcile, hooks)
  const tasks = {
    issue,
    broadcast: () => broadcastDue(broadcast),
    pollStalled,
    scan: scanOnce,
    expireUnsigned,
    payout: payouts(db, ports.bank ?? createBank(db, { id })),
  }
  const names = Object.keys(tasks) as (keyof typeof tasks)[]
  return {
    tasks,
    writer,
    ops,
    issue,
    pollStalled,
    scanOnce,
    progress,
    sponsored,
    source,
    send: (attemptId: string) => broadcastOne(broadcast, attemptId),
    workers: names.map((name) => tasks[name]),
    workerStages: names.map((name) => workerStageMap[name]),
  }
}

// `fee` builds the Fee AMM pool reader (with the entry point's own client) when the admin
// routes mount, exactly where they used to build it; null shows no pool. `demo` is the hosted
// demo dashboard's public top-ups, null on every other deployment.
export async function handlers(
  db: Database,
  p: Deployment,
  client: Client,
  service: Awaited<ReturnType<typeof payments>>,
  operator: { treasury: Hex; explorerBase: string },
  auth: Parameters<typeof application>[4],
  diagnostics: Diagnostics,
  fee: () => FeeOperations | null,
  demo: DemoDashboard | null = null,
) {
  requireThat(auth.runtime.files.list('web/dist').includes('index.html'), 'Missing web build')
  const reportDb = await reportDatabase(db)
  const reported = { ...p, ...operator, validatorToken: p.feeToken }

  // The ledger rides on the report: the live console's change signal and holder history.
  const services = serviceBalances(client, { ...p, treasury: operator.treasury })
  const inventory = chainInventory(client, auth.runtime.clock)
  const report = Object.assign(createReport(reportDb, reported, inventory, auth.runtime.clock), {
    ledger: createLedger(reportDb, reported, {
      maxFeeUnits: p.maxFeeUnits,
      feeSymbol: p.feeSymbol,
      services,
    }),
    operations: fee,
  })
  return application(
    db,
    p,
    service.ops,

    // One round trip: the balance counts only once the chain and the block's hash check out.
    async (owner, blockNumber, hash) => {
      const [chainId, units, indexed] = await Promise.all([
        client.getChainId(),
        client.readContract({
          address: p.token,
          abi: Abis.tip20,
          functionName: 'balanceOf',
          args: [owner],
          blockNumber,
        }),
        service.source.blockHash(blockNumber),
      ])
      requireThat(chainId === p.chainId, 'Unexpected chain')
      requireThat(indexed === hash, 'Indexed block changed')
      return units
    },
    auth,
    service.sponsored,
    () => service.progress,
    report,
    diagnostics,
    demo,
  )
}
