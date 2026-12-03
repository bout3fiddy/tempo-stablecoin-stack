// The whole service under seeded faults (S5; criterion C5). The world of the
// S2 scenario (sim/service.ts): one ledger database, one simulated Tempo chain, a browser running
// the real wallet code, and the service composed by the production entry steps. Here the service
// runs as a sequence of simulated processes (sim/process.ts) that the fault plan (sim/faults.ts)
// kills and restarts, while PostgreSQL, the chain, the host clock and the network misbehave.
// After the fault phase the plan heals and the run continues until the client's journey is done.
//
// The client retries like a careful wallet: the same idempotency key, and the same signed bytes,
// after anything that may not have reached the service (refused, reset, timed out, 5xx, 429); a
// new instruction only once the old one is terminal without effect. (S6 replaces this journey with
// its workloads; the fault machinery does not depend on it.)
//
// Properties, each a list of violations in the run:
//   - conservation: supply equals the bank's cash, the backing report reconciles, every unit is
//     attributed, and the wallet, ledger and recipient balances match what finalized;
//   - liveness: every acknowledged operation reaches a terminal state (a finalized redemption is
//     paid) within `boundMs` virtual ms of the later of the heal and its acknowledgement, and the
//     journey completes;
//   - acknowledged: an operation the service acknowledged never disappears;
//   - finality: a receipt the service reports final is final on the chain when reported;
//   - durability: at every process death, each open write transaction is aborted by PostgreSQL
//     unless its COMMIT already reached it, and none had been reported committed to the service;
//   - progress: while a serving process lives, its supervisor never idles longer than the largest
//     worker backoff (60 s) plus its 1 s pause (62 s allowed);
//   - guard: no real clock, timer or socket was used (C2).
import { Client as Pg } from 'pg'
import { createPublicClient, custom, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import type { Client } from '../chain/deploy/network.ts'
import { liveSheetChain, verifySheet } from '../deploy/runtime/sheet.ts'
import { installBrowser } from '../integration/browser.test-support.ts'
import {
  composeStandalone,
  seedCorporate,
  standaloneService,
  type SeedReceipt,
} from '../server/main/index.ts'
import type { Hooks } from '../server/main/ports.ts'
import { checkWorkers } from '../server/main/protected.ts'
import { Diagnostics } from '../server/observability/diagnostics.ts'
import { createBank } from '../server/payments/bank.ts'
import { migrateService } from '../server/storage/migration.ts'
import { deployment as webDeployment } from '../web/deployment.ts'
import { HttpError, request } from '../web/http.ts'
import { payments as walletApi, terminal, type Operation } from '../web/payments/api.ts'
import { review, signReviewed } from '../web/payments/review.ts'
import type { Terms } from '../web/payments/terms.ts'
import { openWallet } from '../web/wallet/session.ts'
import { decodeEnvelope, simulatedChain } from './chain/chain.ts'
import { accounts, alloc, genesis, pathUsd, pools } from './chain/workload.ts'
import {
  exposedBy,
  FaultPlan,
  faultMutants,
  sqlMutant,
  type FaultMutant,
  type FaultOptions,
  type PointName,
} from './faults.ts'
import { browser as browserClock, trip, trips, type Trip } from './guard.ts'
import { digest, EventLog } from './log.ts'
import { HostClock, Processes, type Crash, type Proc } from './process.ts'
import { virtualRuntime } from './runtime.ts'
import { Simulator } from './scheduler.ts'
import {
  conserved,
  credential,
  dollars,
  driveChain,
  env,
  operator,
  p,
  p256Order,
  Refused,
  serviceFiles,
  servedNetwork,
  sponsorFloat,
  treasury,
  unitsPerCent,
  uuid,
  validator,
  type Conservation,
} from './service.ts'
import type { Cluster, StorageFaults } from './storage.ts'

/** What the browser's fetch reports when the service process dies with the request open. */
class Reset extends TypeError {
  constructor() {
    super('fetch failed: connection reset')
  }
}

/** The journey gave up: a step did not complete before the deadline. */
class GaveUp extends Error {}

/** Largest worker backoff (server/main/lifecycle.ts) plus the loop's pause and one step. */
export const progressLimitMs = 62_000

export interface FaultedOptions {
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string | undefined
  faults?: FaultOptions | undefined
  mutant?: FaultMutant | undefined
  /** Liveness bound after heal, virtual ms. Default 300 s. */
  boundMs?: number
}

export interface Violation {
  property:
    | 'conservation'
    | 'liveness'
    | 'acknowledged'
    | 'idempotency'
    | 'finality'
    | 'durability'
    | 'progress'
    | 'guard'
    | 'error'
  detail: string
}

export interface OpRecord {
  kind: Terms['kind']
  key: string
  terms: Terms
  id?: string
  ackAt?: number
  terminalAt?: number
  state?: string
}

export interface FaultRun {
  seed: bigint
  hash: string
  steps: number
  events: number
  statements: number
  rpcs: number
  requests: number
  virtualMs: number
  mutant: FaultMutant | undefined
  classes: readonly string[]
  /** Points on in this run, with their drawn rates. */
  rates: Partial<Record<PointName, number>>
  /** How often each point fired. */
  fired: Record<PointName, number>
  /** Chain RPC failures delivered to the service, by JSON-RPC code. */
  chainFailures: Record<string, number>
  processes: number
  /** Statements that waited on a lock, over every process. */
  lockWaits: number
  crashes: Crash[]
  clockJumps: number
  /** Issuer attempts retired as proven absent, then issued again (server/storage/retirement.ts). */
  retired: number
  healedAt: number | undefined
  completed: boolean
  operations: OpRecord[]
  /** Worst virtual ms from max(heal, acknowledgement) to terminal, over acknowledged operations. */
  worstAfterHealMs: number | undefined
  conservation?: Conservation | undefined
  violations: Violation[]
  trips: Trip[]
}

export const faultHolds = (run: FaultRun) => run.completed && !run.violations.length

export async function runFaulted(
  cluster: Cluster,
  seed: bigint,
  options: FaultedOptions = {},
): Promise<FaultRun> {
  const files = serviceFiles()
  const database = options.database ?? (await cluster.create())
  const mutant = options.mutant
  const boundMs = options.boundMs ?? 300_000
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const tripsBefore = trips().length
  const violations: Violation[] = []
  const violate = (property: Violation['property'], detail: string) => {
    violations.push({ property, detail })
    sim.record('violation', { property, detail: digest(detail) })
  }
  const base = virtualRuntime(sim, { files, env })
  const plan = new FaultPlan(sim, options.faults)
  const faultMs = plan.faultMs
  /** Liveness: a step begun at `since` is done `boundMs` after the later of it and the heal. */
  const due = (since: number) => Math.max(faultMs, since) + boundMs
  const host = new HostClock(sim)
  plan.onHeal(() => host.reset())
  sim.timerRace = plan.rates['clock.timerRace']
  plan.onHeal(() => (sim.timerRace = 0))

  // ------------------------------------------------------------ the chain (a separate machine)
  const chainRandom = sim.random.faults.fork('chain')
  const chain = simulatedChain({
    network: servedNetwork,
    clock: base.clock,
    random: () => chainRandom.next(),
    genesis,
    alloc: alloc.filter((a) => a.token === pathUsd),
    pools,
    faults: plan.chainFaults(),
  })
  plan.onHeal(() => chain.heal())
  const driver = driveChain(sim, chain, () => base.clock.now())
  let rpcs = 0
  /** Chain failures the service saw, by JSON-RPC code (lost answers, ambiguous sync, ...). */
  const chainFailures: Record<string, number> = {}
  const issuer = accounts.issuer.toLowerCase()
  const never = <T>() => new Promise<T>(() => {})
  const sends = new Set(['eth_sendRawTransactionSync', 'eth_sendRawTransaction'])

  /** The chain transport of one process: its answers die with it. */
  function chainClient(proc: Proc): Client {
    const provider = {
      async request(args: { method: string; params?: unknown }) {
        if (!proc.alive) return never()

        const id = ++rpcs
        let params = (args.params ?? []) as unknown[]

        // The chain mutant: the service's finalized-head read asks for the latest block.
        if (
          mutant === 'settle-on-latest' &&
          args.method === 'eth_getBlockByNumber' &&
          params[0] === 'finalized'
        )
          params = ['latest', ...params.slice(1)]

        sim.record('rpc', { id, process: proc.name, method: args.method, params: digest(params) })
        const answer = chain.provider.request({ method: args.method, params })
        driver.arm()
        let outcome: { ok: true; value: unknown } | { ok: false; error: unknown }

        try {
          outcome = { ok: true, value: await answer }
        } catch (error) {
          outcome = { ok: false, error }
        }

        // An answer to a dead process is lost with it.
        if (!proc.alive) return never()

        const code = outcome.ok ? '' : String((outcome.error as { code?: number }).code ?? 'none')
        sim.record(outcome.ok ? 'rpc-done' : 'rpc-fail', {
          id,
          result: outcome.ok ? digest(outcome.value) : code,
        })

        if (!outcome.ok) chainFailures[code] = (chainFailures[code] ?? 0) + 1

        if (sends.has(args.method)) {
          let mint = false

          try {
            mint = decodeEnvelope(params[0] as Hex, servedNetwork.chainId).from === issuer
          } catch {
            // Not a transaction the chain accepts: neither point applies.
          }

          if (plan.fire(mint ? 'crash.mintReply' : 'crash.spendReply', { process: proc.name })) {
            procs.die(proc, mint ? 'crash.mintReply' : 'crash.spendReply')
            return never()
          }
        }

        if (!outcome.ok) throw outcome.error

        return outcome.value
      },
    }
    return createPublicClient({
      chain: tempoModerato,
      transport: custom(provider, { retryCount: 0 }),
      cacheTime: 0,
    }) as unknown as Client
  }

  // ------------------------------------------------------------ storage faults (all real)
  const storageFaults: StorageFaults = {
    send: (s) =>
      s.fence
        ? undefined
        : plan.fire('db.connectionLoss', { stmt: s.label })
          ? 'connection-loss'
          : plan.fire('db.statementTimeout', { stmt: s.label })
            ? 'statement-timeout'
            : undefined,
    commitAck: (s) => plan.fire('db.commitAckLost', { stmt: s.label }),
    lockTimeoutMs: (s) =>
      plan.fire('db.lockTimeout', { stmt: s.label })
        ? plan.size('lock-timeout', 0, 1_000)
        : undefined,
    latencyMs: (s) =>
      plan.fire('clock.slowStatement', { stmt: s.label }) ? plan.size('statement', 1, 500) : 0,
  }

  // ------------------------------------------------------------ the service processes
  let seedReceipt: SeedReceipt | undefined
  const lifecycle: string[] = []

  async function boot(proc: Proc) {
    const { runtime, storage } = proc
    const { db } = storage
    const client = chainClient(proc)
    const halt = runtime.halt.bind(runtime)
    const crashHere = async (point: PointName) => {
      if (!plan.fire(point, { process: proc.name })) return

      procs.die(proc, point)
      await never()
    }
    const hooks: Hooks = {
      afterCreditBeforeJob: () => crashHere('crash.afterCreditBeforeJob'),
      afterBindBeforeSubmit: () => crashHere('crash.afterBindBeforeSubmit'),
      afterFinalityBeforeSettlement: () => crashHere('crash.afterFinalityBeforeSettlement'),
    }
    // Production's bank (composition.ts: createBank(db, { id })), with its crash seam.
    const bank = createBank(db, {
      id: () => runtime.entropy.uuid(),
      afterPayoutCommit: () => crashHere('crash.afterPayoutCommit'),
    })
    const diagnostics = new Diagnostics((line) => {
      const record = JSON.parse(line) as Record<string, unknown>
      const name = `${record.event}:${record.stage}:${record.outcome}`

      if (record.event === 'service') lifecycle.push(`${proc.name}:${name}`)

      sim.record('diagnostic', { process: proc.name, name, line: digest(line) })
    }, runtime)

    if (proc.mode === 'seed') {
      await storage.fence(halt)(async () => {
        await migrateService(db, runtime.files)
        const composed = await composeStandalone(
          runtime,
          db,
          client,
          { p, seedProof: null, validator },
          true,
          { hooks, bank },
        )
        seedReceipt = await seedCorporate(
          runtime,
          db,
          p,
          composed.service,
          'sim-corporate-seed',
          sponsorFloat,
          proc.stop.signal,
          (...line) => sim.record('seed', { line: digest(line.map(String).join(' ')) }),
        )
      })
      return
    }

    await storage.fence(halt)(async () => {
      await migrateService(db, runtime.files)
      const composed = await composeStandalone(
        runtime,
        db,
        client,
        { p, seedProof: seedReceipt!, validator },
        false,
        { hooks, bank },
      )
      const { workerStages } = composed.service
      const workers = composed.service.workers as (() => Promise<unknown>)[]
      proc.tasks = workers.length
      workers.forEach((work, i) => {
        const name = `${proc.name}:${workerStages[i]!.replace(/^worker_/, '')}`
        workers[i] = async () => {
          const span = { task: i, start: sim.now, end: Infinity }
          proc.passes.push(span)

          try {
            return await sim.spawn(name, () => work())
          } finally {
            span.end = sim.now
          }
        }
      })
      const supervised = await standaloneService(
        runtime,
        db,
        client,
        p,
        composed,
        operator,
        proc.stop.signal,
        { diagnostics, fee: () => null },
      )
      proc.serving = supervised
      proc.supervisedAt = sim.now

      try {
        await supervised.run()
      } finally {
        proc.serving = undefined
      }
    })
  }

  const rewrite = sqlMutant(mutant)
  const procs = new Processes({
    sim,
    cluster,
    database,
    base,
    host,
    plan,
    storage: {
      faults: storageFaults,
      ...(rewrite && { rewrite }),
      ...(mutant === 'ack-before-commit' && { mutant }),
    },
    wallDurations: mutant === 'wall-clock-durations',
    boot,
    next: (proc) => (proc.mode === 'seed' ? 'serve' : undefined),
  })

  // Step-level fault points: a crash, the fence session lost, a jump of the host clock.
  sim.inject = () => {
    if (procs.down) return undefined

    const live = procs.live

    if (live && plan.fire('crash.step', { process: live.name }))
      return { label: `crash ${live.name}`, run: () => procs.crash('crash.step') }

    if (live && plan.fire('db.fenceLoss', { process: live.name }))
      return {
        label: `fence-loss ${live.name}`,
        run: () => live.storage.loseFence().then(() => {}),
      }

    // The host clock steps to a new skew within 10 minutes of true time, either way.
    if (plan.fire('clock.jump')) {
      const to = plan.size('jump', -600_000, 600_000)
      return { label: 'clock-jump', run: () => host.jump(to - host.offset) }
    }

    return undefined
  }
  const heal = sim.timer(faultMs, 'heal', () => plan.heal(), { weak: true })

  // ------------------------------------------------------------ network: browser <-> service
  let requests = 0
  const latency = () =>
    plan.fire('clock.slowRequest') ? plan.size('request', 1, 2_000) : 0
  const later = (label: string, run: () => void) => {
    const ms = latency()

    if (ms) sim.timer(ms, label, run)
    else sim.ready({ label, run })
  }
  const exchange = (req: Request) =>
    new Promise<Response>((resolve, reject) => {
      const n = ++requests
      sim.record('request', { n, path: `${req.method} ${new URL(req.url).pathname}` })
      let done = false
      const finish = (outcome: () => void) => {
        if (done) return

        done = true
        later(`response ${n}`, outcome)
      }
      req.signal.addEventListener('abort', () => finish(() => reject(req.signal.reason)), {
        once: true,
      })
      later(`request ${n}`, () => {
        const proc = procs.live
        const target = proc?.serving

        if (!proc || !target || done) {
          sim.record('refused', { n })
          finish(() => reject(new Refused()))
          return
        }

        const reset = () => {
          sim.record('reset', { n })
          finish(() => reject(new Reset()))
        }
        proc.requests.add(reset)
        void sim
          .spawn(`${proc.name}:http${n}`, async () => {
            const res = await target.fetch(req)
            const body = new Uint8Array(await res.arrayBuffer())
            return { status: res.status, headers: res.headers, body }
          })
          .then(
            ({ status, headers, body }) => {
              proc.requests.delete(reset)

              if (!proc.alive) return

              sim.record('response', { n, status, body: digest(body) })
              finish(() =>
                resolve(
                  new Response([101, 204, 205, 304].includes(status) ? null : body, {
                    status,
                    headers,
                  }),
                ),
              )
            },
            (error: unknown) => {
              proc.requests.delete(reset)

              if (!proc.alive) return

              sim.record('response-failed', { n })
              finish(() => reject(error))
            },
          )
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
    now: () => base.clock.now(),
    monotonic: () => base.clock.monotonic(),
    timeout: (ms) => base.scheduler.timeout(ms),
    randomBytes: (n) => browserEntropy.bytes(n),
    randomUUID: () => uuid(browserEntropy),
  })

  const workload = sim.random.workload.fork('browser')
  const depositCents = 500 + workload.int(4_501)
  const transferCents = 1 + workload.int(Math.floor(depositCents / 4))
  const redemptionCents = 1 + workload.int(Math.floor(depositCents / 4))
  const recipient = privateKeyToAddress(
    `0x${Buffer.from(sim.random.workload.fork('recipient').bytes(32)).toString('hex')}`,
  )
  const operations: OpRecord[] = []
  let completed = false
  let conservation: Conservation | undefined

  async function journey() {
    const sleep = (ms: number) => base.scheduler.sleep(ms)
    const transient = (error: unknown) =>
      error instanceof Refused ||
      error instanceof Reset ||
      (error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name)) ||
      (error instanceof HttpError && (error.status >= 500 || error.status === 429))
    let reauthenticate: (() => Promise<void>) | undefined

    // Retries what may not have reached the service; a lost session is renewed with the passkey.
    async function until<T>(
      what: string,
      attempt: () => Promise<T | undefined>,
      any = false,
    ): Promise<T> {
      const since = sim.now

      for (;;) {
        try {
          const value = await attempt()

          if (value !== undefined) return value
        } catch (error) {
          if (error instanceof GaveUp) throw error

          if (error instanceof HttpError && error.status === 401 && reauthenticate)
            await reauthenticate().catch(() => {})
          else if (!any && !transient(error)) throw error
        }

        if (sim.now > due(since))
          throw new GaveUp(`${what} not done ${boundMs} ms after the heal (began ${since})`)

        await sleep(1000)
      }
    }

    await until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    // First use registers the passkey; once it is created, finishing uses it to sign in.
    let first = true
    const wallet = await until(
      'wallet',
      async () => {
        const mode = first ? 'register' : 'return'
        first = false
        return openWallet(mode)
      },
      true,
    )
    const owner = wallet.address
    reauthenticate = async () => {
      await openWallet('return')
    }
    const manifest = webDeployment(await until('deployment', () => request('/api/deployment')))
    const api = walletApi({ owner, deployment: manifest })
    const key = () => uuid(browserEntropy)

    async function create(terms: Terms): Promise<{ op: Operation; record: OpRecord }> {
      const record: OpRecord = { kind: terms.kind, key: key(), terms }
      operations.push(record)
      let ambiguous = false
      // A deposit retried with its original key, after an attempt that may have reached the
      // service, must get the original operation, never a refusal. (A spend's replay may be
      // refused once its quote is no longer signable; the wallet then starts a new one.)
      const op = await until(`${terms.kind} request`, async () => {
        try {
          return await api.create(terms, record.key)
        } catch (error) {
          if (
            ambiguous &&
            terms.kind === 'deposit' &&
            error instanceof HttpError &&
            error.status < 500 &&
            error.status !== 429
          ) {
            violate('idempotency', `deposit key ${record.key} retried: ${error.status}`)
            throw new GaveUp('deposit retry refused')
          }

          ambiguous ||= transient(error)
          throw error
        }
      })
      record.id = op.id
      record.ackAt = sim.now
      record.state = op.state
      sim.record('acknowledged', { kind: terms.kind, id: op.id })
      return { op, record }
    }

    const get = (record: OpRecord) => until('status', () => api.get(record.id!, record.terms))
    let pinChecked = false
    // The wallet's finalized balance must sit at a block the chain has finalized.
    const snapshot = async () => {
      const view = await api.snapshot()
      const final = chain.inspect.finalized()

      if (view.finalized && view.finalized.block > final && !pinChecked) {
        pinChecked = true
        violate('finality', `wallet balance final at block ${view.finalized.block}, chain ${final}`)
      }

      return view
    }

    /** Polls until terminal, checking the acknowledged and finality properties on the way. */
    async function settle(record: OpRecord): Promise<Operation> {
      let finality = false

      for (;;) {
        let op: Operation | undefined

        try {
          op = await api.get(record.id!, record.terms)
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) {
            violate('acknowledged', `${record.kind} ${record.id} acknowledged at ${record.ackAt}`)
            throw new GaveUp('acknowledged operation lost')
          }

          if (error instanceof HttpError && error.status === 401 && reauthenticate)
            await reauthenticate().catch(() => {})
          else if (!transient(error)) throw error
        }

        if (op) {
          record.state = op.state

          if (op.receipt && !finality) {
            finality = true
            const final = chain.inspect.finalized()

            if (op.receipt.block > final)
              violate(
                'finality',
                `${record.kind} ${record.id} final at block ${op.receipt.block}, chain ${final}`,
              )
          }

          if (terminal(op.state)) {
            record.terminalAt = sim.now
            sim.record('terminal', { kind: record.kind, id: record.id!, state: op.state })
            return op
          }
        }

        if (sim.now > due(record.ackAt!))
          throw new GaveUp(`${record.kind} ${record.id} not terminal ${boundMs} ms after the heal`)

        await sleep(1000)
      }
    }

    /** A refused request (4xx other than a lost session): the wallet's answer is final. */
    const refused = (error: unknown) =>
      error instanceof HttpError && error.status < 500 && ![401, 429].includes(error.status)

    async function spend(terms: Terms): Promise<boolean> {
      const since = sim.now

      for (let instruction = 0; instruction < 4; ) {
        let created

        // A refusal (an open signing lane, a stale observation) waits, then a new instruction.
        try {
          created = await create(terms)
        } catch (error) {
          if (!refused(error)) throw error

          if (sim.now > due(since))
            throw new GaveUp(`${terms.kind} refused ${boundMs} ms after the heal (began ${since})`)

          await sleep(1000)
          continue
        }

        instruction++
        const record = created.record
        let op = created.op
        const order = { id: op.id, owner, terms }

        for (let tries = 0; op.state === 'prepared' && tries < 6; tries++) {
          try {
            await signReviewed(
              review(op.quote, order, manifest).key,
              async () => (await get(record)).quote,
              order,
              manifest,
              wallet,
              (raw, quoteId) => {
                // A double submit: the same signed bytes handed off twice at once (the two
                // contend for the wallet lock) are accepted as one; neither may be refused.
                const twice = api.signature(op.id, raw, quoteId).then(
                  () => undefined,
                  (error: unknown) => error,
                )
                return until('signature', async () => {
                  await api.signature(op.id, raw, quoteId)
                  return true
                }).then(async () => {
                  const error = await twice

                  if (refused(error))
                    violate(
                      'idempotency',
                      `${terms.kind} ${op.id}: one of two identical hand-offs refused ` +
                        `(${(error as HttpError).status})`,
                    )
                })
              },
            )
            break
          } catch (error) {
            if (error instanceof GaveUp) throw error
            // Refused, stale or changed: read the operation again.
          }

          op = await get(record)
        }

        if ((await settle(record)).state === 'finalized') return true
      }

      return false
    }

    let deposited = 0n
    let transferred = 0n
    let redeemed = 0n
    const { record: deposit } = await create({
      kind: 'deposit',
      amount: dollars(depositCents),
      alias: 'fake:checking',
    })

    if ((await settle(deposit)).state === 'finalized')
      deposited = BigInt(depositCents) * unitsPerCent

    await until('wallet balance', async () =>
      (await snapshot()).finalized?.units === deposited ? true : undefined,
    )

    if (deposited) {
      if (await spend({ kind: 'transfer', amount: dollars(transferCents), recipient }))
        transferred = BigInt(transferCents) * unitsPerCent

      const redemption = {
        kind: 'redemption',
        amount: dollars(redemptionCents),
        alias: 'fake:savings',
      } as const

      if (await spend(redemption)) {
        redeemed = BigInt(redemptionCents) * unitsPerCent
        const last = operations.at(-1)!
        await until('payout', async () => {
          const paid = (await request(`/api/redemptions/${last.id}`, { wallet: owner })) as {
            payout?: string
          }
          return paid.payout === 'paid' ? true : undefined
        })
      }
    }

    // The operator's view: the service's own backing reconciliation, through HTTP.
    const cut = await until(
      'backing report',
      async () => {
        await request('/api/operator/session', { body: { credential } })
        const report = (await request('/api/admin/backing')) as Record<string, unknown>
        return report.state === 'available' && report.unattributedUnits === '0' ? report : undefined
      },
      true,
    )
    // The wallet's finalized balance is the ledger at the scanner's pin, which lags while faults
    // back the scanner off: wait (within the liveness bound) until it reflects the journey.
    const expectedOwner = deposited - transferred - redeemed
    const ledger = await until('wallet catch-up', async () => {
      const view = await snapshot()
      return view.finalized?.units === expectedOwner ? view : undefined
    })
    const world = chain.inspect.world()
    const balance = (who: Address) => world.balance(p.token, who)
    let balances = 0n

    for (const [k, units] of world.balances)
      if (k.startsWith(`${p.token.toLowerCase()}:`)) balances += units

    conservation = {
      supply: String(world.totalSupply(p.token)),
      cashCents: String(cut.cashCents),
      backingDifference: String(cut.differenceUnits),
      unattributed: String(cut.unattributedUnits),
      owner: String(balance(owner)),
      expectedOwner: String(expectedOwner),
      ledgerOwner: String(ledger.finalized?.units),
      recipient: String(balance(recipient)),
      expectedRecipient: String(transferred),
      unclaimedCents: String(cut.unclaimedCents ?? '0'),
      expectedUnclaimed: '0',
      balances: String(balances),
    }

    // Liveness: after every crash and restart, the production startup checks
    // (server/main/protected.ts) admit the ledger as it stands.
    const release = {
      web: { ...p, explorer: operator.explorerBase },
      c: { treasury, validatorToken: p.feeToken },
      start: p.startBlock,
    }
    let refusal = ''
    await until(
      'startup checks',
      async () => {
        const live = procs.live

        if (!live) return undefined

        const sheet = liveSheetChain(chainClient(live), live.runtime.clock)

        try {
          await checkWorkers(live.storage.db, p, sheet, 'admission')
          await verifySheet(live.storage.db, release, sheet)
          return true
        } catch (error) {
          refusal = (error as Error).message
          return undefined
        }
      },
      true,
    ).catch((error: unknown) => {
      throw new Error(`${(error as Error).message}: ${refusal}`)
    })
    completed = true
  }

  let summary
  let hash = ''
  let retired = 0
  let events = 0

  try {
    procs.start('seed')
    sim.spawn('browser', () => journey())
      .catch((error: unknown) =>
        error instanceof GaveUp
          ? violate('liveness', `journey: ${error.message}`)
          : violate('error', `browser: ${(error as Error).message}`),
      )
      .finally(() => {
        heal.cancel()
        driver.stop()
        procs.shutdown()
      })
    summary = await sim.run()
    hash = sim.log.hash
    events = sim.log.count
  } finally {
    releaseClock()
    browser.uninstall()
    globalThis.fetch = realFetch

    for (const proc of procs.all) await proc.storage.close()

    retired = await retirements(cluster, database)

    if (!options.database) await cluster.drop(database)
  }

  // ------------------------------------------------------------ properties
  if (completed && !conserved(conservation))
    violate('conservation', JSON.stringify(conservation))

  const healedAt = plan.healedAt
  let worstAfterHealMs: number | undefined

  for (const op of operations) {
    if (op.ackAt === undefined) continue

    if (op.terminalAt === undefined) {
      if (completed) violate('liveness', `${op.kind} ${op.id} never terminal`)

      continue
    }

    if (healedAt === undefined) continue

    const after = op.terminalAt - Math.max(healedAt, op.ackAt)
    worstAfterHealMs = Math.max(worstAfterHealMs ?? 0, after)

    if (after > boundMs)
      violate('liveness', `${op.kind} ${op.id} terminal ${after} ms after heal (bound ${boundMs})`)
  }

  for (const crash of procs.crashes)
    for (const open of crash.killed?.open ?? []) {
      if (open.acknowledged && open.status !== 'committed')
        violate('durability', `${crash.process}: ${open.tx} reported committed, ${open.status}`)
      else if (!open.commitSent && open.xid && open.status !== 'aborted')
        violate('durability', `${crash.process}: ${open.tx} open at death is ${open.status}`)
    }

  // Per worker task: the time it waited while no pass ran (the loop runs one pass at a time).
  for (const proc of procs.all) {
    if (proc.supervisedAt === undefined) continue

    const end = proc.endedAt ?? summary?.now ?? 0
    const busy = (from: number, to: number) =>
      proc.passes.reduce(
        (n, x) => n + Math.max(0, Math.min(x.end, to) - Math.max(x.start, from)),
        0,
      )
    for (let task = 0; task < proc.tasks; task++) {
      let since = proc.supervisedAt
      const waited = (until: number) => until - since - busy(since, until)

      for (const pass of proc.passes.filter((x) => x.task === task)) {
        if (waited(pass.start) > progressLimitMs)
          violate('progress', `${proc.name}: task ${task} waited ${waited(pass.start)} ms`)

        since = pass.end
      }

      // Until the process died; a graceful stop ends the loop on purpose.
      if (Number.isFinite(since) && !proc.stop.signal.aborted && waited(end) > progressLimitMs)
        violate('progress', `${proc.name}: task ${task} waited ${waited(end)} ms until it died`)
    }
  }

  const tripped = trips().slice(tripsBefore)

  if (tripped.length) violate('guard', tripped.map((t) => t.what).join(','))

  return {
    seed,
    hash,
    steps: summary?.steps ?? 0,
    events,
    statements: procs.all.reduce((n, proc) => n + proc.storage.statements, 0),
    rpcs,
    requests,
    virtualMs: summary?.now ?? 0,
    mutant,
    classes: plan.classes,
    rates: plan.enabled(),
    fired: plan.fired,
    chainFailures,
    processes: procs.all.length,
    lockWaits: procs.all.reduce((n, proc) => n + proc.storage.lockWaits, 0),
    crashes: procs.crashes,
    clockJumps: host.jumps.length,
    retired,
    healedAt,
    completed,
    operations,
    worstAfterHealMs,
    conservation,
    violations,
    trips: tripped,
  }
}

/** Issuer attempts the run retired, read once every process has stopped. */
async function retirements(cluster: Cluster, database: string) {
  const client = new Pg({ connectionString: cluster.connectionString(database) })
  await client.connect()

  try {
    const { rows } = await client.query('SELECT count(*)::int AS n FROM issuer_absences')
    return rows[0].n as number
  } finally {
    await client.end()
  }
}

/** The fault classes and mutant a mutant run uses: its own class, every point on. */
export function mutantFaults(mutant: FaultMutant): FaultOptions {
  return { classes: [exposedBy(mutant)], enable: 1 }
}

export { faultMutants }
