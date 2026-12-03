// The S6 workload: the whole service under the simulator, as in S2
// (service.ts), driven by several client browsers, an operator and the bank's auditor, with S4's
// chain faults and lost responses as adversity until every client has run its script. Then the
// adversity heals, every client follows its operations to the end, the operator reads a final
// backing report, the service drains, and the checkers (checkers.ts) judge the recorded history
// against the final ledger and the chain. With the `crashes` knob the service also dies and
// restarts during adversity (S5's crash class over sim/process.ts), so the same exactly-once
// checkers judge a history with process deaths in it.
import { Client as PgClient } from 'pg'
import { createPublicClient, custom, type Address } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Addresses } from 'viem/tempo'
import type { Client } from '../../chain/deploy/network.ts'
import {
  composeStandalone,
  seedCorporate,
  standaloneService,
  type SeedReceipt,
} from '../../server/main/index.ts'
import type { Service } from '../../server/main/lifecycle.ts'
import type { Hooks } from '../../server/main/ports.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { createBank } from '../../server/payments/bank.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { decodeEnvelope, simulatedChain, type Block } from '../chain/chain.ts'
import { accounts, demousd, alloc, controller, genesis, pathUsd, pools } from '../chain/workload.ts'
import { check, type ChainView, type CheckInput, type Violation } from '../checkers.ts'
import { FaultPlan, type PointName } from '../faults.ts'
import { trips, type Trip } from '../guard.ts'
import { History } from '../history.ts'
import { digest, EventLog } from '../log.ts'
import { HostClock, Processes, type Proc } from '../process.ts'
import { SimulatedHalt, virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import {
  driveChain,
  env,
  operator as operatorDeployment,
  p,
  Refused,
  serviceFiles,
  servedNetwork,
  sponsorFloat,
  treasury,
  validator,
} from '../service.ts'
import { SimulatedStorage, type Cluster, type StorageFaults } from '../storage.ts'
import { readLedger } from './audit.ts'
import { installBrowsers } from './browsers.ts'
import { auditor, client, Lost, operator, type Session } from './clients.ts'
import { serviceMutants, type MutantName } from './mutants.ts'
import { defaultKnobs, plan as makePlan, type WorkloadKnobs, type Plan } from './plan.ts'

let files: Record<string, string | Uint8Array> | undefined

/** Opt-in boundary observer for deterministic trace emission (never alters schedule or RNG). */
export interface WorkloadObserver {
  attach(context: {
    cluster: Cluster
    database: string
    chainId: number
    token: Address
    controller: Address
    sponsor: Address
  }): Promise<void>
  onCommit(): Promise<void>
  onBlocks(blocks: readonly Block[]): void
  close(): Promise<void>
}

export interface WorkloadOptions {
  knobs?: Partial<WorkloadKnobs>
  /** A service mutant (mutants.ts) the checkers must catch. */
  mutant?: MutantName
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string
  /** Optional observer for committed Postgres + Tempo chain transitions (TLA+ trace validation). */
  observer?: WorkloadObserver
}

export interface WorkloadRun {
  seed: bigint
  /** Event-log hash: equal for equal seeds in fresh processes (C3). */
  hash: string
  /** Digest of the recorded client-visible history. */
  historyDigest: string
  steps: number
  events: number
  statements: number
  rpcs: number
  requests: number
  virtualMs: number
  /** Virtual ms of the heal (end of adversity), if reached. */
  healMs?: number
  plan: Plan
  /** S5 database fault points that fired (with --db-faults). */
  dbFaultsFired: number
  /** Service process deaths (with --crashes), and how often each crash point fired. */
  crashes: number
  crashesFired: Partial<Record<PointName, number>>
  counts: {
    instructions: number
    operations: number
    exchanges: number
    lost: number
    chainEvents: number
    bankMovements: number
    reports: number
    notes: number
  }
  /** How much of the hazard surface this seed reached. */
  exercise: {
    /** Deposit keys the service accepted (2xx, delivered or lost) more than once. */
    sameKeyDeposits: number
    /** Creates re-sent under a new key after a lost response (the duplicate-credit hazard). */
    newKey: number
    /** Distinct operations a client saw concurrently open on one wallet (max). */
    concurrentOnWallet: number
    /** Final ledger states of every operation. */
    outcomes: Record<string, number>
    /** Latest first terminal observation of any operation, in virtual ms after the heal. */
    settleMs: number
    /** Issuer attempts retired with an absence proof, then issued again (the ledger's count). */
    retired: number
    /** Reviews whose withdrawal was answered (POST /api/operations/:id/cancel). */
    withdrawn: number
  }
  /** What the checkers judged (for properties over tampered histories). */
  checked?: CheckInput
  history: History
  violations: Violation[]
  /** How many statements the mutant rewrote (0: not exercised). */
  mutantApplied?: number
  trips: Trip[]
  errors: string[]
}

/** DDL on the seed's database before the run (a mutant's schema change). */
async function alter(cluster: Cluster, database: string, ddl: string) {
  const client = new PgClient({ connectionString: cluster.connectionString(database) })
  await client.connect()

  try {
    await client.query(ddl)
  } finally {
    await client.end()
  }
}

/** Payment API paths whose responses adversity may lose. Identity and operator paths are kept. */
const lossy = (path: string) =>
  /^\/api\/(?:deposits|transfers|redemptions|operations|wallet)(?:\/|$)/.test(path)

export async function runWorkload(
  cluster: Cluster,
  seed: bigint,
  options: WorkloadOptions = {},
): Promise<WorkloadRun> {
  files ??= serviceFiles()
  const knobs: WorkloadKnobs = { ...defaultKnobs, ...options.knobs }
  const database = options.database ?? (await cluster.create())
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const history = new History(() => ({ step: sim.step, t: sim.now }))
  const plan = makePlan(knobs, sim.random.workload.fork('plan'), sim.random.faults)
  const errors: string[] = []
  const tripsBefore = trips().length
  const runtime = virtualRuntime(sim, {
    files,
    env,
    onHalt: (code, reason) => errors.push(`halt ${code}: ${reason}`),
  })
  const mutant = options.mutant ? serviceMutants[options.mutant]() : undefined

  if (mutant?.schema) await alter(cluster, database, mutant.schema)

  // S5's database fault class, opt-in: every point on, as sim/faulted.ts feeds its storage, from
  // the moment the service serves until the workload heals (boot is not under test here). The
  // fence's own connection is spared: this world has no restarts.
  let dbFaultsLive = false
  const dbFaults =
    knobs.databaseFaults && knobs.adversity
      ? new FaultPlan(sim, {
          classes: ['database'],
          enable: 1,
          rates: { 'db.fenceLoss': 0 },
        })
      : undefined
  const storageFaults: StorageFaults | undefined = dbFaults && {
    send: (s) =>
      s.fence || !dbFaultsLive
        ? undefined
        : dbFaults.fire('db.connectionLoss', { stmt: s.label })
          ? 'connection-loss'
          : dbFaults.fire('db.statementTimeout', { stmt: s.label })
            ? 'statement-timeout'
            : undefined,
    commitAck: (s) =>
      dbFaultsLive && !s.fence && dbFaults.fire('db.commitAckLost', { stmt: s.label }),
    lockTimeoutMs: (s) =>
      dbFaultsLive && dbFaults.fire('db.lockTimeout', { stmt: s.label })
        ? dbFaults.size('lock-timeout', 0, 1_000)
        : undefined,
  }
  const observer = options.observer
  const onCommit = observer ? () => observer.onCommit() : undefined
  const storage = new SimulatedStorage(sim, cluster, database, {
    ...(mutant && { rewrite: (sql: string) => mutant.rewrite(sql) }),
    ...(storageFaults && { faults: storageFaults }),
    ...(onCommit && { onCommit }),
  })
  const { db } = storage

  // S5's crash class, opt-in: every point on, from the moment the service first serves until the
  // workload heals. The seed process and the first boot are not under test here.
  const crashes =
    knobs.crashes && knobs.adversity
      ? new FaultPlan(sim, { classes: ['crash'], enable: 0.5 })
      : undefined
  /** The serving processes, with crashes (serveCrashing, below). */
  let procs: Processes | undefined
  const chainRandom = sim.random.faults.fork('chain')
  const chain = simulatedChain({
    network: servedNetwork,
    clock: runtime.clock,
    random: () => chainRandom.next(),
    genesis,
    alloc: alloc.filter((a) => a.token === pathUsd),
    pools,
    // Faults start once the service serves (harm, below): boot is not under test here.
    timing: plan.adversity.timing,
  })
  // Chain events enter the history as the blocks that hold them are produced.
  const tick = chain.tick.bind(chain)
  chain.tick = () => {
    tick()
    const blocks = chain.inspect.blocks()
    history.blocks(blocks, demousd, controller)
    observer?.onBlocks(blocks)
  }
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
  const chainClient = createPublicClient({
    chain: tempoModerato,
    transport: custom(provider, { retryCount: 0 }),
    cacheTime: 0,
  }) as unknown as Client
  const never = <T>() => new Promise<T>(() => {})
  const sends = new Set(['eth_sendRawTransactionSync', 'eth_sendRawTransaction'])
  const issuer = accounts.issuer.toLowerCase()

  /**
   * The chain transport of one service process (with `crashes`): its answers die with it, and the
   * reply to a mint or spend broadcast may kill it after the node has the transaction.
   */
  function processClient(proc: Proc, fire: (point: PointName) => boolean): Client {
    const transport = {
      async request(args: { method: string; params?: unknown }) {
        if (!proc.alive) return never()

        const id = ++rpcs
        const params = (args.params ?? []) as unknown[]
        sim.record('rpc', { id, process: proc.name, method: args.method, params: digest(params) })
        const answer = chain.provider.request(args)
        driver.arm()
        let outcome: { ok: true; value: unknown } | { ok: false; error: unknown }

        try {
          outcome = { ok: true, value: await answer }
        } catch (error) {
          outcome = { ok: false, error }
        }

        if (!proc.alive) return never()

        sim.record(outcome.ok ? 'rpc-done' : 'rpc-fail', {
          id,
          ...(outcome.ok
            ? { result: digest(outcome.value) }
            : { code: (outcome.error as { code?: number }).code ?? 'none' }),
        })

        if (sends.has(args.method)) {
          let mint = false

          try {
            mint = decodeEnvelope(params[0] as `0x${string}`, servedNetwork.chainId).from === issuer
          } catch {
            // Not a transaction the chain accepts: neither point applies.
          }

          const point = mint ? 'crash.mintReply' : 'crash.spendReply'

          if (fire(point)) {
            procs!.die(proc, point)
            return never()
          }
        }

        if (!outcome.ok) throw outcome.error

        return outcome.value
      },
    }
    return createPublicClient({
      chain: tempoModerato,
      transport: custom(transport, { retryCount: 0 }),
      cacheTime: 0,
    }) as unknown as Client
  }
  const diagnostics = new Diagnostics((line) => {
    const record = JSON.parse(line) as Record<string, unknown>
    sim.record('diagnostic', {
      name: `${record.event}:${record.stage}:${record.outcome}`,
      line: digest(line),
    })
  }, runtime)
  const halt = runtime.halt.bind(runtime)

  // ------------------------------------------------------------ network: browsers <-> service
  let serving: Service | undefined
  let requests = 0
  let lose = plan.adversity.lose
  const network = sim.random.faults.fork('network')
  const exchange = (browser: string, req: Request) =>
    new Promise<Response>((resolve, reject) => {
      const n = ++requests
      const record = history.request(n, browser, req)
      sim.record('request', { n, path: `${req.method} ${record.path}` })
      sim.ready({
        label: `request ${n}`,
        run: () => {
          // With crashes the live process serves; a request open when it dies is reset, which
          // the browser sees as a dropped connection: the client cannot know whether it applied.
          const proc = procs?.live
          const target = procs ? proc?.serving : serving

          if (!target) {
            sim.record('refused', { n })
            sim.ready({
              label: `response ${n}`,
              run: () => {
                history.outcome(record, 'refused')
                reject(new Refused())
              },
            })
            return
          }

          const reset = () => {
            sim.record('reset', { n })
            sim.ready({
              label: `response ${n}`,
              run: () => {
                history.outcome(record, 'failed')
                reject(new Lost())
              },
            })
          }
          proc?.requests.add(reset)
          void sim
            .spawn(`http${n}`, async () => {
              const res = await target.fetch(req)
              const body = new Uint8Array(await res.arrayBuffer())
              return { status: res.status, headers: res.headers, body }
            })
            .then(
              ({ status, headers, body }) => {
                if (proc) {
                  proc.requests.delete(reset)

                  if (!proc.alive) return
                }

                const lost = lose > 0 && lossy(record.path) && network.chance(lose)
                sim.record('response', { n, status, body: digest(body), lost })
                sim.ready({
                  label: `response ${n}`,
                  run: () => {
                    if (lost) {
                      history.outcome(record, 'lost', status)
                      reject(new Lost())
                      return
                    }

                    history.outcome(record, 'response', status, body)
                    resolve(
                      new Response([101, 204, 205, 304].includes(status) ? null : body, {
                        status,
                        headers,
                      }),
                    )
                  },
                })
              },
              (error: unknown) => {
                if (proc) {
                  proc.requests.delete(reset)

                  if (!proc.alive) return
                }

                sim.record('response-failed', { n })
                sim.ready({
                  label: `response ${n}`,
                  run: () => {
                    history.outcome(record, 'failed')
                    reject(error)
                  },
                })
              },
            )
        },
      })
    })

  // ------------------------------------------------------------ browsers and phases
  const names = plan.actors.map((a) => a.name)
  const browsers = installBrowsers(sim, [...names, 'operator'], exchange, {
    now: () => runtime.clock.now(),
    monotonic: () => runtime.clock.monotonic(),
    timeout: (ms) => runtime.scheduler.timeout(ms),
  })
  const latch = (count: number) => {
    const done = new Set<string>()
    let open!: () => void
    const promise = new Promise<void>((resolve) => (open = resolve))

    if (!count) open()

    return {
      promise,
      arrive(name: string) {
        done.add(name)

        if (done.size === count) open()
      },
      /** Opens the latch; returns who never arrived. */
      force() {
        const missing = names.filter((n) => !done.has(n))
        open()
        return missing
      },
    }
  }
  const registered = latch(names.length)
  const scripted = latch(names.length)
  const settled = latch(names.length)
  let healAt: number | undefined
  let finished = false
  const stop = new AbortController()
  const session: Session = {
    sim,
    history,
    runtime,
    knobs,
    entropy: (browser) => sim.random.entropy.fork(`keys:${browser}`),
    registered: registered.promise,
    register(actor, wallet) {
      history.wallets[actor] = wallet
      registered.arrive(actor)
    },
    scripted: (actor) => scripted.arrive(actor),
    healed: scripted.promise.then(() => {
      // Adversity stops: the chain heals and responses are no longer lost.
      chain.heal()
      dbFaults?.heal()
      crashes?.heal()
      lose = 0
      healAt = runtime.clock.monotonic()
      history.mark('heal')
    }),
    healAt: () => healAt,
    settle: (actor) => settled.arrive(actor),
    settled: settled.promise.then(() => history.mark('settled')),
    stopped: () => stop.signal.aborted,
  }
  const lastEventBlock = () =>
    history.chain.reduce((n, e) => (BigInt(e.block) > n ? BigInt(e.block) : n), 0n)

  /**
   * Adversity starts and every actor runs, once the service first serves. Resolves when the run is
   * done: the final report is read, the auditor has stopped and the service is told to stop.
   */
  function begin() {
    chain.harm(plan.adversity.faults)
    dbFaultsLive = dbFaults !== undefined
    history.mark('adversity')
    // A client that fails is an error of the run; it releases every phase it would have
    // reached, so the others still heal, settle and end.
    for (const a of plan.actors)
      void sim
        .spawn(a.name, () => client(session, a))
        .catch((error: unknown) => {
          errors.push(`${a.name}: ${(error as Error).message}`)

          for (const phase of [registered, scripted, settled]) phase.arrive(a.name)
        })

    const reports = sim
      .spawn('operator', () => operator(session, lastEventBlock))
      .catch((error: unknown) => errors.push(`operator: ${(error as Error).message}`))
    const bank = sim.spawn('bank', () => auditor(session, db, () => finished))
    return sim.spawn('control', async () => {
      // A client stuck in its script or in following its work is marked (a liveness
      // violation), and the run goes on to heal, settle and end without it.
      const scriptLimit = runtime.scheduler.after(knobs.scriptLimitMs, () => {
        registered.force()

        for (const name of scripted.force()) history.mark(`unfinished script ${name}`)
      })
      await session.healed
      scriptLimit.cancel()
      const settleLimit = runtime.scheduler.after(knobs.boundMs + 60_000, () => {
        for (const name of settled.force()) history.mark(`unfinished settle ${name}`)
      })
      await reports
      settleLimit.cancel()
      finished = true
      await bank.catch((error: unknown) => errors.push(`bank: ${(error as Error).message}`))
      history.mark('done')
      stop.abort()
    })
  }

  /**
   * The serving processes under the crash plan (sim/process.ts): each boots through the production
   * composition on the same database and chain with the crash seams wired, and dies when the plan
   * says so; a death resets its open requests and a fresh process boots after a virtual delay. The
   * actors start once, when the first process serves, and crashes are armed from then until the
   * heal. Returns once the run is done and the last process has drained.
   */
  async function serveCrashing(fault: FaultPlan, seedProof: SeedReceipt) {
    let armed = false
    let control: Promise<void> | undefined
    const fire = (point: PointName, process: string) => armed && fault.fire(point, { process })
    const processes = new Processes({
      sim,
      cluster,
      database,
      base: runtime,
      host: new HostClock(sim),
      plan: fault,
      storage: {
        ...(mutant && { rewrite: (sql: string) => mutant.rewrite(sql) }),
        ...(storageFaults && { faults: storageFaults }),
        ...(onCommit && { onCommit }),
      },
      next: () => undefined,
      async boot(proc) {
        const { runtime: r, storage: s } = proc
        const client = processClient(proc, (point) => fire(point, proc.name))
        const crashHere = async (point: PointName) => {
          if (!fire(point, proc.name)) return

          processes.die(proc, point)
          await never()
        }
        const hooks: Hooks = {
          afterCreditBeforeJob: () => crashHere('crash.afterCreditBeforeJob'),
          afterBindBeforeSubmit: () => crashHere('crash.afterBindBeforeSubmit'),
          afterFinalityBeforeSettlement: () => crashHere('crash.afterFinalityBeforeSettlement'),
        }
        // Production's bank (composition.ts: createBank(db, { id })), with its crash seam.
        const bank = createBank(s.db, {
          id: () => r.entropy.uuid(),
          afterPayoutCommit: () => crashHere('crash.afterPayoutCommit'),
        })
        await s.fence(r.halt.bind(r))(async () => {
          await migrateService(s.db, r.files)
          const composed = await composeStandalone(
            r,
            s.db,
            client,
            { p, seedProof, validator },
            false,
            { hooks, bank },
          )
          const { workerStages } = composed.service
          const workers = composed.service.workers as (() => Promise<unknown>)[]
          workers.forEach((work, i) => {
            const name = `${proc.name}:${workerStages[i]!.replace(/^worker_/, '')}`
            workers[i] = () => sim.spawn(name, () => work())
          })
          const supervised = await standaloneService(
            r,
            s.db,
            client,
            p,
            composed,
            operatorDeployment,
            proc.stop.signal,
            { diagnostics, fee: () => null },
          )
          proc.serving = supervised

          if (!control) {
            control = begin()
            armed = true
          }

          try {
            await supervised.run()
          } finally {
            proc.serving = undefined
          }
        })
      },
    })
    procs = processes
    stop.signal.addEventListener('abort', () => processes.shutdown(), { once: true })
    void session.healed.then(() => (armed = false))

    // Step-level crashes: the live process dies between any two steps.
    sim.inject = () => {
      const live = processes.live

      if (!live || processes.down || !fire('crash.step', live.name)) return undefined

      return { label: `crash ${live.name}`, run: () => processes.crash('crash.step') }
    }

    processes.start('serve')

    // The first process serves before the actors exist; wait for it, then for the run to end.
    while (!control) await runtime.scheduler.sleep(1_000)

    await control

    while (processes.live) await runtime.scheduler.sleep(1_000)

    driver.stop()
  }

  let summary

  try {
    if (observer)
      await observer.attach({
        cluster,
        database,
        chainId: p.chainId,
        token: demousd,
        controller,
        sponsor: p.sponsor,
      })

    const main = sim.spawn('main', async () => {
      // The seed process: corporate deposit to the sponsor, under its own fence.
      let receipt: SeedReceipt | undefined
      const seedLifetime = new AbortController()
      await storage.fence(halt)(async () => {
        await migrateService(db, runtime.files)
        const composed = await composeStandalone(
          runtime,
          db,
          chainClient,
          { p, seedProof: null, validator },
          true,
        )
        receipt = await seedCorporate(
          runtime,
          db,
          p,
          composed.service,
          'sim-corporate-seed',
          sponsorFloat,
          seedLifetime.signal,
          (...line) => sim.record('seed', { line: digest(line.map(String).join(' ')) }),
        )
      })
      history.mark('seeded')

      // The serving process, with the seed as its manifest evidence; with crashes, a sequence of
      // them (serveCrashing, below).
      if (crashes) {
        await serveCrashing(crashes, receipt!)
        return
      }

      await storage.fence(halt)(async () => {
        await migrateService(db, runtime.files)
        const composed = await composeStandalone(
          runtime,
          db,
          chainClient,
          { p, seedProof: receipt!, validator },
          false,
        )
        const { workerStages } = composed.service
        const workers = composed.service.workers as (() => Promise<unknown>)[]
        workers.forEach((work, i) => {
          const name = workerStages[i]!.replace(/^worker_/, '')
          workers[i] = () => sim.spawn(name, () => work())
        })
        const supervised = await standaloneService(
          runtime,
          db,
          chainClient,
          p,
          composed,
          operatorDeployment,
          stop.signal,
          { diagnostics, fee: () => null },
        )
        serving = supervised
        const control = begin()

        try {
          await supervised.run()
        } finally {
          serving = undefined
          stop.abort()
        }

        await control
      })
      driver.stop()
    })
    main.catch((error: unknown) => {
      if (!(error instanceof SimulatedHalt)) errors.push(`main: ${(error as Error).message}`)
    })
    // The workload's own limits end every run; the step cap only guards against a broken harness.
    // Past every phase limit (script, settle, final report and drain) the run stops.
    const horizon = knobs.scriptLimitMs + knobs.boundMs + 300_000
    summary = await sim.run({ until: horizon }).catch((error: unknown) => {
      errors.push(`run: ${(error as Error).message}`)
      return { steps: sim.step, now: sim.now, stopped: 'horizon' as const }
    })

    if (summary.stopped === 'horizon') errors.push(`run: still running at ${horizon} virtual ms`)
  } finally {
    browsers.uninstall()
    await observer?.close()
    await storage.close()

    for (const proc of procs?.all ?? []) await proc.storage.close()
  }

  let violations: Violation[] = []
  let checked: CheckInput | undefined
  const outcomes: Record<string, number> = {}
  let retired = 0

  try {
    const ledger = await readLedger(cluster, database, { chainId: p.chainId, token: demousd })

    for (const o of ledger.operations) outcomes[o.state] = (outcomes[o.state] ?? 0) + 1

    retired = ledger.issuerAttempts.filter((a) => a.proven).length

    const world = (n?: bigint) => chain.inspect.world(n)
    const view: ChainView = {
      latest: () => chain.inspect.latest(),
      hash: (n) => chain.inspect.block(n)?.hash,
      supply: (n) => world(n).totalSupply(demousd),
      balance: (who, n) => world(n).balance(demousd, who),
      balances(n) {
        const out = new Map<string, bigint>()
        const prefix = `${demousd.toLowerCase()}:`

        for (const [k, units] of world(n).balances)
          if (k.startsWith(prefix)) out.set(k.slice(prefix.length), units)

        return out
      },
    }
    checked = {
      history,
      ledger,
      chain: view,
      deployment: { sponsor: p.sponsor, treasury },
      boundMs: knobs.boundMs,
      system: [Addresses.feeManager as Address],
    }
    violations = check(checked)
  } finally {
    if (!options.database) await cluster.drop(database)
  }

  // The verdict joins the event log, so a replay reproduces the failure, not only the schedule.
  for (const v of violations)
    sim.log.record(sim.step, sim.now, 'violation', {
      checker: v.checker,
      property: v.property,
      detail: digest(v.detail),
    })

  return {
    seed,
    hash: sim.log.hash,
    historyDigest: history.digest(),
    steps: summary.steps,
    events: sim.log.count,
    statements: (procs?.all ?? []).reduce((n, proc) => n + proc.storage.statements, storage.statements),
    rpcs,
    requests,
    virtualMs: summary.now,
    ...(healAt !== undefined && { healMs: healAt }),
    plan,
    dbFaultsFired: dbFaults ? Object.values(dbFaults.fired).reduce((n, k) => n + k, 0) : 0,
    crashes: procs?.crashes.length ?? 0,
    crashesFired: Object.fromEntries(
      Object.entries(crashes?.fired ?? {}).filter(([, n]) => n > 0),
    ) as WorkloadRun['crashesFired'],
    counts: {
      instructions: history.instructions.length,
      operations: new Set(history.exchanges.flatMap((e) => e.ops.map((o) => o.id))).size,
      exchanges: history.exchanges.length,
      lost: history.exchanges.filter((e) => e.outcome === 'lost').length,
      chainEvents: history.chain.length,
      bankMovements: history.bank.length,
      reports: history.exchanges.filter((e) => e.report).length,
      notes: history.notes.length,
    },
    exercise: { ...exercise(history, outcomes, healAt), retired },
    ...(checked && { checked }),
    history,
    violations,
    ...(mutant && { mutantApplied: mutant.applied }),
    trips: trips().slice(tripsBefore),
    errors,
  }
}

function exercise(
  history: History,
  outcomes: Record<string, number>,
  healAt: number | undefined,
): Omit<WorkloadRun['exercise'], 'retired'> {
  const sends = new Map<string, number>()
  const withdrawn = new Set<string>()
  const terminalAt = new Map<string, number>()
  let concurrent = 0

  for (const e of history.exchanges) {
    const processed = e.status !== undefined && e.status < 300

    if (e.path === '/api/deposits' && e.key && processed)
      sends.set(`${e.actor}|${e.key}`, (sends.get(`${e.actor}|${e.key}`) ?? 0) + 1)

    if (e.path === '/api/wallet') concurrent = Math.max(concurrent, e.ops.length)

    if (e.opId && e.path.endsWith('/cancel') && e.outcome === 'response' && processed)
      withdrawn.add(e.opId)

    for (const o of e.outcome === 'response' ? e.ops : [])
      if (['finalized', 'failed', 'expired'].includes(o.state) && !terminalAt.has(o.id))
        terminalAt.set(o.id, e.received!.t)
  }

  return {
    sameKeyDeposits: [...sends.values()].filter((n) => n > 1).length,
    newKey: history.instructions.filter((i) => i.origin === 'new-key').length,
    concurrentOnWallet: concurrent,
    outcomes,
    withdrawn: withdrawn.size,
    settleMs: Math.max(0, ...[...terminalAt.values()].map((t) => t - (healAt ?? t))),
  }
}

/** Whether every checker held, with no guard trip and no error. */
export function passed(run: WorkloadRun) {
  return !run.violations.length && !run.trips.length && !run.errors.length
}
