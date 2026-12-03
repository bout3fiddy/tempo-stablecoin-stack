// The whole service under the simulator (S2; criterion C2). The
// production composition runs unmodified: the standalone entry's own steps (composeStandalone,
// seedCorporate, standaloneService in server/main/index.ts), so payments() and handlers(), the
// six supervised worker tasks, readiness, the overdue watch, drain and the lifetime fence. Only
// the ports are simulated:
//   - the runtime: virtual time, timers and entropy from the seed (runtime.ts);
//   - the database: real PostgreSQL, one scheduled statement at a time (storage.ts), which also
//     provides the lifetime fence;
//   - the chain: the simulated Tempo chain behind a viem transport (chain/chain.ts), its blocks,
//     inclusion, finality and every RPC answer happening only at scheduler steps;
//   - the bank: the fake bank of the composition itself (server/payments/bank.ts);
//   - the network between browser and service: every request and every response is a scheduler
//     completion, and the service sees requests only through Service.fetch, never a socket.
// A simulated browser drives the journey with the real wallet code (web/), the in-process
// loopback browser and its deterministic P-256 authenticator, keyed from the seed's entropy.
// Two process lifetimes run in order on one ledger and one chain, as in production: the seed
// process (one corporate deposit that backs the sponsor's float), then the serving process. The
// C2 guard (guard.ts) is armed for the whole run: no real clock, timer or socket is used.
import { fileURLToPath } from 'node:url'
import {
  createPublicClient,
  custom,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../chain/protocol.ts'
import { connect, type Client } from '../chain/deploy/network.ts'
import { baseMigrations, type Database } from '../db/index.ts'
import { liveSheetChain, verifySheet } from '../deploy/runtime/sheet.ts'
import { installBrowser } from '../integration/browser.test-support.ts'
import {
  composeStandalone,
  seedCorporate,
  standaloneService,
  type SeedReceipt,
} from '../server/main/index.ts'
import type { Service } from '../server/main/lifecycle.ts'
import { checkWorkers } from '../server/main/protected.ts'
import { httpIntake } from '../server/main/listener.ts'
import type { Deployment } from '../server/main/ports.ts'
import { Diagnostics } from '../server/observability/diagnostics.ts'
import type { Sink } from '../server/observability/sinks.ts'
import { migrateService } from '../server/storage/migration.ts'
import { system } from '../shared/runtime/index.ts'
import { deployment as webDeployment } from '../web/deployment.ts'
import { request } from '../web/http.ts'
import { payments as walletApi } from '../web/payments/api.ts'
import { review, signReviewed } from '../web/payments/review.ts'
import type { Terms } from '../web/payments/terms.ts'
import { openWallet } from '../web/wallet/session.ts'
import { simulatedChain, type SimulatedChain } from './chain/chain.ts'
import {
  accounts,
  demousd,
  alloc,
  controller,
  genesis,
  keys,
  network,
  pathUsd,
  pools,
  sign,
  userLane,
} from './chain/workload.ts'
import { browser as browserClock, trip, trips, type Trip } from './guard.ts'
import { digest, EventLog } from './log.ts'
import type { Random } from './random.ts'
import { SimulatedHalt, virtualRuntime } from './runtime.ts'
import { Simulator, type TimerHandle } from './scheduler.ts'
import {
  SimulatedStorage,
  type Cluster,
  type StorageFaults,
  type StorageMutant,
} from './storage.ts'
import { feeUnits } from '../shared/units.ts'

export const origin = 'http://localhost'
export const credential = 'simulation-only-operator-credential-0001'
export const treasury = accounts.admin
export const validator = network.validators[0]!.address

/** One validator, as the standalone entry admits exactly the manifest's fee route validator. */
export const servedNetwork = { ...network, validators: [network.validators[0]!] }
export const sponsorFloat = '20'
export const p: Deployment = {
  chainId: network.chainId,
  token: demousd,
  controller,
  issuer: accounts.issuer,
  sponsor: accounts.sponsor,
  feeToken: pathUsd,
  feeSymbol: 'pathUSD',
  nonceKey: 2n,
  maxFeeUnits: feeUnits(100_000n),
  startBlock: genesis,
}
export const operator = { treasury, explorerBase: 'https://explore.testnet.tempo.xyz' }
export const env = {
  APP_ORIGIN: origin,
  ADMIN_CREDENTIAL: credential,
  ISSUER_PRIVATE_KEY: keys.issuer,
  SPONSOR_PRIVATE_KEY: keys.sponsor,
  SEED_SPONSOR: accounts.sponsor,
  SPONSOR_GAS_LIMIT: '3000000',
  SPONSOR_FEE_PER_GAS_LIMIT: '2000000000',
  SPONSOR_PRIORITY_LIMIT: '100',
  SPONSOR_WALLET_DAY_UNITS: '1000000',
  ISSUER_MINIMUM_UNITS: '1',
}

/** What the browser's fetch reports while no service is listening. */
export class Refused extends TypeError {
  constructor() {
    super('fetch failed: connection refused')
  }
}

/** P-256 group order: a valid private scalar is in [1, n). */
export const p256Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
export const unitsPerCent = 10_000n

/** The files the service reads: the reviewed migrations and the web build marker. */
export function serviceFiles() {
  const files: Record<string, string | Uint8Array> = { 'web/dist/index.html': '<!doctype html>' }

  for (const name of baseMigrations) {
    const path = fileURLToPath(new URL(`../db/migrations/${name}`, import.meta.url))
    files[path] = system.files.read(path, 524288)
  }

  return files
}

let migrations: Record<string, string | Uint8Array> | undefined

export interface Milestones {
  [name: string]: number
}

export interface Conservation {

  /** demoUSD supply on the simulated chain. */
  supply: string

  /** Fiat held by the fake bank (cents), from the service's own backing report. */
  cashCents: string

  /** The backing report's reconciliation difference: zero when fully backed. */
  backingDifference: string

  /** Chain supply minus what the indexed holdings account for. */
  unattributed: string

  /** The wallet's chain balance and what deposit, transfer and redemption leave. */
  owner: string
  expectedOwner: string

  /** The ledger's finalized balance for the wallet (GET /api/wallet). */
  ledgerOwner: string
  recipient: string
  expectedRecipient: string

  /** Of the report's unpaid cents, burns no app request matched, and what the journey burned. */
  unclaimedCents: string
  expectedUnclaimed: string

  /** Sum of every demoUSD balance on the chain. */
  balances: string
}

export interface ServiceRun {
  seed: bigint
  hash: string
  steps: number
  events: number
  statements: number
  rpcs: number
  requests: number
  virtualMs: number

  /** Virtual milliseconds at each journey milestone. */
  milestones: Milestones
  amounts: { depositCents: number; transferCents: number; redemptionCents: number }
  conservation?: Conservation | undefined

  /** The service's own lifecycle records (diagnostics event `service`), in order. */
  lifecycle: string[]

  /** C2: real clock, timer or socket use during the run (must be empty). */
  trips: Trip[]
  errors: string[]
}

/** Every lifecycle stage the serving process must report: listen, readiness, the six worker
 * tasks and a clean drain. */
export const lifecycleStages = [
  'service:listen:ok',
  'service:ready:ok',
  'service:worker_issue:ok',
  'service:worker_broadcast:ok',
  'service:worker_poll_stalled:ok',
  'service:worker_scan:ok',
  'service:worker_expire_unsigned:ok',
  'service:worker_payout:ok',
  'service:drain:ok',
] as const

/** Whether every property of the service scenario held. */
export function conserved(c: Conservation | undefined) {
  return (
    !!c &&
    BigInt(c.supply) === (BigInt(c.cashCents) - BigInt(c.unclaimedCents)) * unitsPerCent &&
    c.unclaimedCents === c.expectedUnclaimed &&
    c.backingDifference === '0' &&
    c.unattributed === '0' &&
    c.owner === c.expectedOwner &&
    c.ledgerOwner === c.owner &&
    c.recipient === c.expectedRecipient &&
    c.balances === c.supply
  )
}

export const journeySteps = [
  'seeded',
  'ready',
  'registered',
  'deposit-funded',
  'deposit-mint-included',
  'deposit-mint-final',
  'deposit-finalized',
  'balance',
  'transfer-signed',
  'transfer-finalized',
  'redemption-signed',
  'redemption-burned',
  'redemption-paid',
  'backing',
  'startup-admitted',
] as const

export function holds(run: ServiceRun) {
  return (
    !run.trips.length &&
    !run.errors.length &&
    journeySteps.every((step) => step in run.milestones) &&
    lifecycleStages.every((stage) => run.lifecycle.includes(stage)) &&
    conserved(run.conservation)
  )
}

/**
 * Deliberate leaks of real time or I/O into the service, each of which the C2 guard must catch:
 * the production clock, the production timers, the node:http listener, the production RPC
 * client. Only the service's ports change; the chain and the browser stay virtual.
 */
export const leaks = ['real-clock', 'real-timer', 'real-listener', 'real-rpc'] as const
export type Leak = (typeof leaks)[number]

export const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

/** Drives the chain from virtual time: one simulator timer at the chain's next due event. */
export function driveChain(sim: Simulator, chain: SimulatedChain, now: () => number) {
  let timer: TimerHandle | undefined
  let strong = false
  const fire = () => {
    timer = undefined
    chain.tick()
    arm()
  }

  // Strong while a request awaits its answer; otherwise blocks keep coming only while something
  // else keeps the run alive.
  function arm() {
    const delay = Math.max(0, chain.nextDue() - now())
    const wanted = chain.inFlight() > 0

    if (timer && !timer.cancelled && timer.due === sim.now + delay && strong === wanted) return

    timer?.cancel()
    strong = wanted
    timer = sim.timer(delay, 'chain', fire, { weak: !wanted })
  }

  arm()
  return { arm, stop: () => timer?.cancel() }
}

/** What a workload other than the standard journey drives in the serving process. */
export interface JourneyWorld {
  sim: Simulator
  chain: SimulatedChain

  /** Aborts when the serving process stops. */
  signal: AbortSignal
  sleep(ms: number): Promise<void>

  /** Retries while the service boots or refuses (503), bounded by `limitMs` and its life. */
  until<T>(what: string, attempt: () => Promise<T | undefined>): Promise<T>
  mark(name: string): void

  /** A fresh idempotency key from the browser's entropy. */
  key(): string

  /** Steps the service host's wall clock forward; the chain's and SQL's clocks do not move. */
  jump(ms: number): void

  /**
   * Sends `req` to the serving process as it is, through the same scheduled network as the
   * browser's fetch but without the browser's Origin or cookie jar: an adversary's raw request.
   */
  send(req: Request): Promise<Response>

  /** The ledger through the statement scheduler: reads and setup the workload itself makes. */
  db: Database
}

export interface ServiceOptions {
  log?: EventLog

  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string | undefined

  /** Give up on the journey after this many virtual milliseconds. */
  limitMs?: number

  /** A deliberate leak the guard must catch (`leaks`). */
  leak?: Leak | undefined

  /** Replaces the standard journey as the browser actor; `conservation` then stays unset. */
  journey?: (world: JourneyWorld) => Promise<void>

  /** Rewrites the service's SQL as the simulated storage sends it (a mutant, never the app). */
  rewrite?: ((sql: string) => string) | undefined

  /** A storage adapter mutant (S5's `ack-before-commit`), never the app. */
  storageMutant?: StorageMutant | undefined

  /**
   * Also hands each diagnostics line to this sink, after the event log records it. Its throw,
   * rejection or never-settling promise is the service's sink failing or stalling.
   */
  sink?: Sink

  /** Database fault points of the simulated storage (S5), for a journey that aims its own. */
  faults?: StorageFaults

  /** Told every diagnostics record the service emits, parsed, in order. */
  onDiagnostic?: (record: Record<string, unknown>) => void
}

export async function runService(
  cluster: Cluster,
  seed: bigint,
  options: ServiceOptions = {},
): Promise<ServiceRun> {
  migrations ??= serviceFiles()
  const database = options.database ?? (await cluster.create())
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const errors: string[] = []
  const milestones: Milestones = {}
  const tripsBefore = trips().length
  const runtime = virtualRuntime(sim, {
    files: migrations,
    env,
    onHalt: (code, reason) => errors.push(`halt ${code}: ${reason}`),
  })
  const leak = options.leak

  // The service host's wall clock: virtual time plus any forward steps a workload takes.
  let skew = 0
  const host = {
    ...runtime,
    clock: { now: () => runtime.clock.now() + skew, monotonic: runtime.clock.monotonic },
  }

  // What the service code receives; with a leak, one production port replaces a virtual one.
  const serviceRuntime =
    leak === 'real-clock'
      ? { ...runtime, clock: system.clock }
      : leak === 'real-timer'
        ? { ...host, scheduler: system.scheduler }
        : host
  const storage = new SimulatedStorage(sim, cluster, database, {
    ...(options.rewrite && { rewrite: options.rewrite }),
    ...(options.storageMutant && { mutant: options.storageMutant }),
    ...(options.faults && { faults: options.faults }),
  })
  const { db } = storage
  const chainRandom = sim.random.faults.fork('chain')
  const chain = simulatedChain({
    network: servedNetwork,
    clock: runtime.clock,
    random: () => chainRandom.next(),
    genesis,

    // Fee float only: every demoUSD unit is minted by the service, so supply is what it backs.
    alloc: alloc.filter((a) => a.token === pathUsd),
    pools,
  })
  const driver = driveChain(sim, chain, () => runtime.clock.now())
  let rpcs = 0
  const provider = {
    async request(args: { method: string; params?: unknown }) {
      const id = ++rpcs
      sim.record('rpc', { id, method: args.method, params: digest(args.params ?? []) })
      const answer = chain.provider.request(args)
      driver.arm()

      try {
        const result = await answer
        sim.record('rpc-done', { id, result: digest(result) })
        return result
      } catch (error) {
        sim.record('rpc-fail', { id, code: (error as { code?: number }).code ?? 'none' })
        throw error
      }
    },
  }
  const client =
    leak === 'real-rpc'
      ? connect()
      : (createPublicClient({
          chain: tempoModerato,
          transport: custom(provider, { retryCount: 0 }),
          cacheTime: 0,
        }) as unknown as Client)

  // The diagnostics sink is the event log: each record's event, stage and outcome in clear.
  const lifecycle: string[] = []
  const diagnostics = new Diagnostics((line) => {
    const record = JSON.parse(line) as Record<string, unknown>
    const name = `${record.event}:${record.stage}:${record.outcome}`

    if (record.event === 'service') lifecycle.push(name)

    options.onDiagnostic?.(record)
    sim.record('diagnostic', { name, line: digest(line) })
    return options.sink?.(line)
  }, serviceRuntime)
  const halt = runtime.halt.bind(runtime)

  // ------------------------------------------------------------ network: browser <-> service
  let serving: Service | undefined
  let requests = 0
  const exchange = (req: Request) =>
    new Promise<Response>((resolve, reject) => {
      const n = ++requests
      const path = `${req.method} ${new URL(req.url).pathname}`
      sim.record('request', { n, path })
      sim.ready({
        label: `request ${n}`,
        run: () => {
          const target = serving

          if (!target) {
            sim.record('refused', { n })
            sim.ready({
              label: `response ${n}`,
              run: () => reject(new Refused()),
            })
            return
          }

          void sim
            .spawn(`http${n}`, async () => {
              const res = await target.fetch(req)
              const body = new Uint8Array(await res.arrayBuffer())
              return { status: res.status, headers: res.headers, body }
            })
            .then(
              ({ status, headers, body }) => {
                sim.record('response', { n, status, body: digest(body) })
                sim.ready({
                  label: `response ${n}`,
                  run: () =>
                    resolve(
                      new Response([101, 204, 205, 304].includes(status) ? null : body, {
                        status,
                        headers,
                      }),
                    ),
                })
              },
              (error: unknown) => {
                sim.record('response-failed', { n })
                sim.ready({ label: `response ${n}`, run: () => reject(error) })
              },
            )
        },
      })
    })

  // ------------------------------------------------------------ the simulated browser
  const inBrowser = () => sim.actor() === 'browser'
  const browserEntropy = sim.random.entropy.fork('browser')
  let scalar: bigint

  do scalar = BigInt(`0x${Buffer.from(browserEntropy.bytes(32)).toString('hex')}`)
  while (scalar === 0n || scalar >= p256Order)

  const browser = installBrowser(
    exchange,
    Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex'),
  )
  const realFetch = globalThis.fetch
  globalThis.fetch = ((path: string, init?: RequestInit) =>
    inBrowser() ? browser.fetch(path, init) : trip('fetch')) as typeof fetch
  const releaseClock = browserClock({
    inside: inBrowser,
    now: () => runtime.clock.now(),
    monotonic: () => runtime.clock.monotonic(),
    timeout: (ms) => runtime.scheduler.timeout(ms),
    randomBytes: (n) => browserEntropy.bytes(n),
    randomUUID: () => uuid(browserEntropy),
  })

  const workload = sim.random.workload.fork('browser')
  const depositCents = 500 + workload.int(4_501)
  const transferCents = 1 + workload.int(Math.floor(depositCents / 4))
  const redemptionCents = 1 + workload.int(Math.floor(depositCents / 4))
  const recipientKey: Hex = `0x${Buffer.from(
    sim.random.workload.fork('recipient').bytes(32),
  ).toString('hex')}`
  const recipient = privateKeyToAddress(recipientKey)

  // What the recipient later burns straight at the controller, leaving its own fee covered.
  const outsideCents =
    transferCents > 1 ? 1 + sim.random.workload.fork('outside').int(transferCents - 1) : 0
  const mark = (name: string) => {
    milestones[name] = sim.now
    sim.record('journey', { step: name })
  }

  /** Blocks with an included issuer transaction, oldest first (inspection only, no RPC). */
  const issuerBlocks = () =>
    chain.inspect
      .blocks()
      .filter((b) => b.txs.some((t) => t.env.from === accounts.issuer))
      .map((b) => b.number)
  let seededMints = 0

  /** The block of the first issuer transaction after the seed's, if included yet. */
  const issuerMint = (after: number) => issuerBlocks()[after]
  const limitMs = options.limitMs ?? 600_000

  const sleep = (ms: number) => runtime.scheduler.sleep(ms)

  // Retries while the service boots or refuses (503), as a person would; bounded in virtual time
  // and by the service's life.
  async function retry<T>(
    signal: AbortSignal,
    what: string,
    attempt: () => Promise<T | undefined>,
  ): Promise<T> {
    for (;;) {
      if (signal.aborted) throw new Error(`${what}: the service stopped`)

      try {
        const value = await attempt()

        if (value !== undefined) return value
      } catch (error) {
        const status = (error as { status?: number }).status

        if (!(error instanceof Refused) && status !== 503) throw error
      }

      if (runtime.clock.monotonic() > limitMs) throw new Error(`${what} did not complete`)

      await sleep(1000)
    }
  }

  /** A workload of the caller's own in place of the standard journey (`options.journey`). */
  async function drive(stop: AbortController, run: NonNullable<ServiceOptions['journey']>) {
    try {
      await run({
        sim,
        chain,
        signal: stop.signal,
        sleep,
        until: (what, attempt) => retry(stop.signal, what, attempt),
        mark,
        key: () => uuid(browserEntropy),
        jump(ms) {
          skew += ms
          sim.record('clock-jump', { ms })
        },
        send: exchange,
        db,
      })
    } finally {
      stop.abort()
    }
  }

  async function journey(stop: AbortController) {
    const until = <T>(what: string, attempt: () => Promise<T | undefined>) =>
      retry(stop.signal, what, attempt)

    try {
      await until('readiness', async () =>
        (await fetch('/health/ready')).status === 204 ? true : undefined,
      )
      mark('ready')
      const wallet = await openWallet('register')
      const owner = wallet.address
      mark('registered')
      const manifest = webDeployment(await request('/api/deployment'))
      const api = walletApi({ owner, deployment: manifest })
      const key = () => uuid(browserEntropy)

      const deposit = await api.create(
        { kind: 'deposit', amount: dollars(depositCents), alias: 'fake:checking' },
        key(),
      )
      mark('deposit-funded')

      // Observed on the chain, not driven: the issue worker's mint, then its finality.
      const minted = await until('mint inclusion', async () => issuerMint(seededMints))
      mark('deposit-mint-included')
      await until('mint finality', async () =>
        chain.inspect.finalized() >= minted ? true : undefined,
      )
      mark('deposit-mint-final')
      await until('deposit finality', async () =>
        (await api.get(deposit.id)).receipt ? true : undefined,
      )
      mark('deposit-finalized')
      const depositUnits = BigInt(depositCents) * unitsPerCent
      await until('wallet balance', async () =>
        (await api.snapshot()).finalized?.units === depositUnits ? true : undefined,
      )
      mark('balance')

      async function signed(terms: Terms, name: string) {
        const op = await api.create(terms, key())
        const instruction = { id: op.id, owner, terms }
        await signReviewed(
          review(op.quote, instruction, manifest).key,
          async () => (await api.get(op.id)).quote,
          instruction,
          manifest,
          wallet,
          (raw, quoteId) => api.signature(op.id, raw, quoteId),
        )
        mark(`${name}-signed`)
        return op.id
      }

      const transfer = await signed(
        { kind: 'transfer', amount: dollars(transferCents), recipient },
        'transfer',
      )
      await until('transfer finality', async () =>
        (await api.get(transfer)).receipt ? true : undefined,
      )
      mark('transfer-finalized')
      const redemption = await signed(
        { kind: 'redemption', amount: dollars(redemptionCents), alias: 'fake:savings' },
        'redemption',
      )
      await until('burn', async () => {
        const state = (await api.get(redemption)).state
        return state === 'burned' || state === 'finalized' ? true : undefined
      })
      mark('redemption-burned')
      await until('payout', async () => {
        const paid = (await request(`/api/redemptions/${redemption}`, { wallet: owner })) as {
          payout?: string
        }
        return paid.payout === 'paid' ? true : undefined
      })
      mark('redemption-paid')

      // An outside wallet acts on its own, with no app request: the transfer's recipient
      // approves and redeems part of what it received straight at the controller, paying its
      // own fee in demoUSD. Its burn is owed to it, so the books still balance.
      let outsideFee = 0n

      if (outsideCents) {
        const units = BigInt(outsideCents) * unitsPerCent
        const raw = sign(
          recipientKey,
          [
            {
              to: demousd,
              data: encodeFunctionData({
                abi: Abis.tip20,
                functionName: 'approve',
                args: [controller, units],
              }),
            },
            {
              to: controller,
              data: encodeFunctionData({
                abi: controllerAbi,
                functionName: 'redeem',
                args: [keccak256(recipientKey), units],
              }),
            },
          ],
          { nonceKey: userLane, nonce: 0n },
          demousd,
          Math.floor(runtime.clock.now() / 1000) + 3_600,
        )
        const hash = keccak256(raw)
        const landed = await until('outside redemption', async () => {
          const included = chain.inspect.included(hash)

          if (!included)
            await chain.provider
              .request({ method: 'eth_sendRawTransaction', params: [raw] })
              .catch(() => null)

          return included && chain.inspect.finalized() >= included.block.number
            ? included
            : undefined
        })

        if (landed.status !== 'success') throw new Error('the outside redemption reverted')

        const debits = parseEventLogs({
          abi: Abis.tip20,
          eventName: 'Transfer',
          logs: landed.logs as unknown as Parameters<typeof parseEventLogs>[0]['logs'],
        })

        for (const l of debits)
          if (
            isAddressEqual(l.args.from, recipient) &&
            isAddressEqual(l.args.to, Addresses.feeManager)
          )
            outsideFee += l.args.amount

        mark('outside-redeemed')
      }

      // The operator's view: the service's own backing reconciliation, through HTTP, once it
      // has indexed the outside burn as owed to its holder.
      await request('/api/operator/session', { body: { credential } })
      const cut = (await until('backing report', async () => {
        const report = (await request('/api/admin/backing')) as Record<string, unknown>
        return report.state === 'available' &&
          report.unattributedUnits === '0' &&
          report.unclaimedCents === String(outsideCents)
          ? report
          : undefined
      })) as Record<string, string>
      mark('backing')

      // Liveness: the production startup checks (server/main/protected.ts) admit the ledger as
      // it stands, so a restart now would serve again.
      const sheet = liveSheetChain(client, serviceRuntime.clock)
      const release = {
        web: { ...p, explorer: operator.explorerBase },
        c: { treasury, validatorToken: p.feeToken },
        start: p.startBlock,
      }
      let refusal = ''
      await until('startup checks', async () => {
        try {
          await checkWorkers(db, p, sheet, 'admission')
          await verifySheet(db, release, sheet)
          return true
        } catch (error) {
          refusal = (error as Error).message
          return undefined
        }
      }).catch((error: unknown) => {
        throw new Error(`${(error as Error).message}: ${refusal}`)
      })
      mark('startup-admitted')
      const ledger = await api.snapshot()
      const world = chain.inspect.world()
      const balance = (who: Address) => world.balance(demousd, who)
      let balances = 0n

      for (const [k, units] of world.balances)
        if (k.startsWith(`${demousd.toLowerCase()}:`)) balances += units

      return {
        supply: String(world.totalSupply(demousd)),
        cashCents: String(cut.cashCents),
        backingDifference: String(cut.differenceUnits),
        unattributed: String(cut.unattributedUnits),
        owner: String(balance(owner)),
        expectedOwner: String(
          BigInt(depositCents - transferCents - redemptionCents) * unitsPerCent,
        ),
        ledgerOwner: String(ledger.finalized?.units),
        recipient: String(balance(recipient)),
        expectedRecipient: String(BigInt(transferCents - outsideCents) * unitsPerCent - outsideFee),
        unclaimedCents: String(cut.unclaimedCents),
        expectedUnclaimed: String(outsideCents),
        balances: String(balances),
      } satisfies Conservation
    } finally {
      stop.abort()
    }
  }

  let conservation: Conservation | undefined
  let summary
  let hash = ''
  let events = 0

  try {
    const main = sim.spawn('main', async () => {

      // The seed process: corporate deposit to the sponsor, under its own fence.
      let receipt: SeedReceipt | undefined
      const seedLifetime = new AbortController()
      await storage.fence(halt)(async () => {
        await migrateService(db, serviceRuntime.files)
        const composed = await composeStandalone(
          serviceRuntime,
          db,
          client,
          { p, seedProof: null, validator },
          true,
        )
        receipt = await seedCorporate(
          serviceRuntime,
          db,
          p,
          composed.service,
          'sim-corporate-seed',
          sponsorFloat,
          seedLifetime.signal,
          (...line) => sim.record('seed', { line: digest(line.map(String).join(' ')) }),
        )
      })
      seededMints = issuerBlocks().length
      mark('seeded')

      // The serving process, under a new fence, with the seed as its manifest evidence.
      const stop = new AbortController()
      await storage.fence(halt)(async () => {
        await migrateService(db, serviceRuntime.files)
        const composed = await composeStandalone(
          serviceRuntime,
          db,
          client,
          { p, seedProof: receipt!, validator },
          false,
        )

        // Each supervised pass runs as a named actor, so the log attributes its statements and
        // RPCs to the worker task (the tasks themselves are unchanged).
        const { workerStages } = composed.service
        const workers = composed.service.workers as (() => Promise<unknown>)[]
        workers.forEach((work, i) => {
          const name = workerStages[i]!.replace(/^worker_/, '')
          workers[i] = () => sim.spawn(name, () => work())
        })
        const supervised = await standaloneService(
          serviceRuntime,
          db,
          client,
          p,
          composed,
          operator,
          stop.signal,
          { diagnostics, fee: () => null },
        )
        serving = supervised
        const own = options.journey
        const user = sim.spawn('browser', () =>
          own ? drive(stop, own).then(() => undefined) : journey(stop),
        )
        user.then(
          (result) => (conservation = result),
          (error: unknown) => errors.push(`browser: ${(error as Error).message}`),
        )

        try {
          await supervised.run(
            leak === 'real-listener'
              ? httpIntake({ hostname: '127.0.0.1', port: 0 }, supervised.fetch)
              : undefined,
          )
        } finally {
          serving = undefined
          stop.abort()
        }

        await user.catch(() => {})
      })
      driver.stop()
    })
    main.catch((error: unknown) => {
      if (!(error instanceof SimulatedHalt)) errors.push(`main: ${(error as Error).message}`)
    })
    summary = await sim.run()
    hash = sim.log.hash
    events = sim.log.count
  } finally {
    releaseClock()
    browser.uninstall()
    globalThis.fetch = realFetch
    await storage.close()

    if (!options.database) await cluster.drop(database)
  }

  return {
    seed,
    hash,
    steps: summary.steps,
    events,
    statements: storage.statements,
    rpcs,
    requests,
    virtualMs: summary.now,
    milestones,
    amounts: { depositCents, transferCents, redemptionCents },
    conservation,
    lifecycle,
    trips: trips().slice(tripsBefore),
    errors,
  }
}

export function uuid(random: Random) {
  const bytes = random.bytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return [0, 8, 12, 16, 20].map((at, i, cuts) => hex.slice(at, cuts[i + 1])).join('-')
}
