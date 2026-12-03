// The first-run and protected-startup world (S8): the operator-invoked first
// run (deploy/runtime/first-run-lane.ts, server/main/first-run.ts) and the protected startup
// (server/main/protected.ts) under the simulator, on ledgers that start as init.sql leaves them.
//   - Ledgers: real PostgreSQL 18.7, one statement at a time (storage.ts). Each ledger is a clone
//     of an init.sql template: an empty `ledger` schema owned by `migrator`, USAGE for `service`,
//     nothing in `public`. The simulated storage connects as the test login; every transaction
//     takes the production role with SET LOCAL ROLE (migrator or service), so the real grants of
//     deploy/runtime/grants.sql, the append-only triggers and inspectServiceRole all apply. SQL
//     time is virtual: now() and clock_timestamp() of `information_schema`, the one schema the
//     first run's classification never inspects, come before pg_catalog on the search path.
//   - Processes: each entry invocation (prepare, issue, complete) or service lifetime is a process
//     of its own, as in production, with its own pool, runtime and chain client (process.ts
//     Proc). A death withdraws everything it waits for, and a kill step terminates its backends.
//   - Chain: the simulated Tempo chain (chain/chain.ts), the issuer's seed lane at a seeded
//     checkpoint nonce, no demoUSD supply. Every client is the real viem client over it, so the
//     real issuer view, pricing, broadcast, receipt source, scanner and sheet run unmodified.
//   - Handoff: the pre-seed configuration and preflight readback of the chain bootstrap runbook,
//     authenticated by digest exactly as deploy/runtime/first-run.ts reads them.
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Client as Pg } from 'pg'
import {
  createPublicClient,
  custom,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import type { Client } from '../../chain/deploy/network.ts'
import { chainId as moderato } from '../../chain/protocol.ts'
import { baseMigrations, type Database, type Sql } from '../../db/index.ts'
import { release } from '../../deploy/runtime/config.ts'
import type { FirstRunPorts, Ledger } from '../../deploy/runtime/first-run-lane.ts'
import { liveSheetChain } from '../../deploy/runtime/sheet.ts'
import type { Deployment } from '../../server/main/ports.ts'
import {
  liveIssuerView,
  readHandoff,
  seedUnits,
  type Claim,
  type Handoff,
  type IssuerState,
  type IssuerView,
  type SeedProof,
} from '../../server/main/first-run.ts'
import { publicPin } from '../../server/main/pin.ts'
import { system, type Runtime } from '../../shared/runtime/index.ts'
import { simulatedChain, type SimulatedChain } from '../chain/chain.ts'
import {
  accounts,
  demousd,
  alloc,
  controller,
  genesis,
  keys,
  pathUsd,
  pools,
} from '../chain/workload.ts'
import { internally, internallyAsync } from '../guard.ts'
import { digest } from '../log.ts'
import { HostClock, Proc } from '../process.ts'
import { virtualRuntime } from '../runtime.ts'
import type { Simulator } from '../scheduler.ts'
import { driveChain, p as servedP, servedNetwork } from '../service.ts'
import { SimulatedStorage, type Cluster, type StorageOptions } from '../storage.ts'

export const rp = 'bank.example.test'
export const site = { RP_ID: rp, ORIGIN: `https://${rp}` }
export const preSeedReasons = ['insufficient demousd sponsor float']
const checksummed = (a: string) => getAddress(a)

/** The simulated deployment as the verified live readback names it (checksummed addresses). */
export const p: Deployment = {
  ...servedP,
  token: checksummed(servedP.token),
  controller: checksummed(servedP.controller),
  issuer: checksummed(servedP.issuer),
  sponsor: checksummed(servedP.sponsor),
  feeToken: checksummed(servedP.feeToken),
}

/** The five distinct actors of the pre-seed configuration (chain/deploy/plans.ts readConfig). */
export const actors = {
  deployer: '0x00000000000000000000000000000000000d3910' as Address,
  treasury: getAddress(accounts.admin),
  admin: '0x000000000000000000000000000000000000ad31' as Address,
}
export type Role = 'migrator' | 'service'

// ------------------------------------------------------------ init.sql ledgers

const searchPath = 'ledger, information_schema, pg_catalog'

/** Every transaction of a role: the production login's authority and search path. */
export const asRole = (db: Database, role: Role): Database => ({
  transaction: (work) =>
    db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${role}; SET LOCAL search_path TO ${searchPath}`)
      return work(tx)
    }),
})

// Cluster-global roles, created once and shared by every simulation process (NOLOGIN: the
// simulated storage connects as the test login and sets the role). Serialized by an advisory
// lock, so concurrent test files never race on CREATE ROLE.
const roles = `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='migrator') THEN
    CREATE ROLE migrator NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service') THEN
    CREATE ROLE service NOLOGIN; END IF;
END $$`

// init.sql's database-local statements, and the virtual clock in `information_schema`.
const initSql = `REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA ledger AUTHORIZATION migrator;
GRANT USAGE ON SCHEMA ledger TO service;
CREATE FUNCTION information_schema.now() RETURNS timestamptz LANGUAGE sql STABLE
  PARALLEL SAFE RETURN 'epoch'::timestamptz +
  current_setting('sim.now')::bigint * interval '1 millisecond';
CREATE FUNCTION information_schema.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
  PARALLEL SAFE RETURN 'epoch'::timestamptz +
  current_setting('sim.clock')::bigint * interval '1 millisecond'`

/** init.sql ledgers on the cluster's server: one template per process, a clone per ledger. */
export class Ledgers {
  readonly cluster: Cluster
  readonly #admin: Pg
  readonly #template: string

  private constructor(cluster: Cluster, admin: Pg, template: string) {
    this.cluster = cluster
    this.#admin = admin
    this.#template = template
  }

  static async open(cluster: Cluster): Promise<Ledgers> {
    const admin = new Pg({ connectionString: cluster.url })
    await admin.connect()
    const template = `sim_fr_${process.pid}_${randomBytes(4).toString('hex')}`

    try {
      await admin.query("SELECT pg_advisory_lock(hashtextextended('sim:startup:roles',0))")
      await admin.query(roles)
      await admin.query("SELECT pg_advisory_unlock(hashtextextended('sim:startup:roles',0))")
      await admin.query(`CREATE DATABASE ${template}`)
      const setup = new Pg({ connectionString: cluster.connectionString(template) })
      await setup.connect()

      try {
        await setup.query(initSql)
      } finally {
        await setup.end()
      }

      return new Ledgers(cluster, admin, template)
    } catch (error) {
      await admin.query(`DROP DATABASE IF EXISTS ${template}`).catch(() => {})
      await admin.end().catch(() => {})
      throw error
    }
  }

  /**
   * A fresh init.sql ledger with init.sql's database privileges. The service reads its own
   * database name (nativeServer), so the name is part of the event log: it is derived from
   * `label` (scenario, seed, options and ledger), never from this process, and a seed replays in
   * any process. A leftover of an interrupted run under the same label is dropped first.
   */
  async create(label: string): Promise<string> {
    const name = `sim_fr_${digest(label).slice(0, 24)}`
    await this.#admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    await this.#admin.query(`CREATE DATABASE ${name} TEMPLATE ${this.#template} STRATEGY FILE_COPY`)
    await this.#admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${name} TO migrator, service;
      GRANT CREATE ON DATABASE ${name} TO migrator`)

    if (this.cluster.vacuum) await this.cluster.churn(name)

    return name
  }

  drop(name: string) {
    return this.cluster.drop(name)
  }

  /** Reads a ledger outside any simulated run (checkers), as the test login. */
  async read<T>(name: string, work: (pg: Pg) => Promise<T>): Promise<T> {
    const pg = new Pg({ connectionString: this.cluster.connectionString(name) })
    await internallyAsync(() => pg.connect())

    try {
      await pg.query(`SET search_path TO ${searchPath}`)
      return await work(pg)
    } finally {
      await pg.end()
    }
  }

  async close() {
    try {
      await this.#admin.query(`DROP DATABASE IF EXISTS ${this.#template} WITH (FORCE)`)
    } finally {
      await this.#admin.end().catch(() => {})
    }
  }
}

/**
 * Everything a refusal must leave as it was: the schemas, relations, functions, types, their
 * owners and privileges, the database privileges, and the rows of every table. Ordered, so two
 * reads of an unchanged ledger give the same digest.
 */
export async function ledgerDigest(pg: Pick<Sql, 'query'>): Promise<string> {
  const catalog = await pg.query(`SELECT
    (SELECT datacl::text FROM pg_database WHERE datname=current_database()) AS db,
    (SELECT string_agg(concat_ws(':',nspname,nspowner::regrole,nspacl),',' ORDER BY nspname)
      FROM pg_namespace) AS schemas,
    (SELECT string_agg(concat_ws(':',n.nspname,c.relname,c.relkind,c.relowner::regrole,c.relacl),
      ',' ORDER BY n.nspname,c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')) AS relations,
    (SELECT string_agg(concat_ws(':',n.nspname,f.proname,f.proowner::regrole,f.proacl),','
      ORDER BY n.nspname,f.proname) FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog')) AS functions,
    (SELECT string_agg(concat_ws(':',n.nspname,t.typname),',' ORDER BY n.nspname,t.typname)
      FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')) AS types,
    (SELECT string_agg(extname,',' ORDER BY extname) FROM pg_extension) AS extensions`)
  const tables = await pg.query(`SELECT format('%I.%I',n.nspname,c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
    ORDER BY 1`)
  const rows: string[] = []

  for (const { name } of tables.rows) {
    const { rows: data } = await pg.query(
      `SELECT md5(coalesce(string_agg(t::text,'|' ORDER BY t::text),'')) AS d FROM ${name} t`,
    )
    rows.push(`${name}=${data[0]!.d}`)
  }

  return digest({ catalog: catalog.rows[0], rows })
}

// ------------------------------------------------------------ files

/** The files the first run and the service read: migrations (both paths), grants, web marker. */
export function startupFiles() {
  const files: Record<string, string | Uint8Array> = { 'web/dist/index.html': '<!doctype html>' }

  for (const name of baseMigrations) {
    const path = fileURLToPath(new URL(`../../db/migrations/${name}`, import.meta.url))
    const body = system.files.read(path, 524288)
    files[path] = body
    files[`db/migrations/${name}`] = body
  }

  files['deploy/runtime/grants.sql'] = system.files.read('deploy/runtime/grants.sql', 8192)
  return files
}

let files: Record<string, string | Uint8Array> | undefined

// ------------------------------------------------------------ the handoff

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const word = (n: bigint) => toHex(n, { size: 32 })

/** The pre-seed configuration and preflight readback of the simulated deployment. */
export function handoffFiles(anchor: bigint) {
  const setup = {
    chainId: moderato,
    issuer: p.issuer,
    sponsor: p.sponsor,
    ...actors,
    validatorToken: p.feeToken,
    salt: word(2n),
    minGas: '1',
    minReserve: '1',
    minSponsor: '1',
  }
  const preflight = {
    chainId: moderato,
    ready: false,
    reasons: preSeedReasons,
    lpPlannerId: 'moderato:42431:tip-1035:fee-manager-mint-only:v1',
    state: { supply: '0', issuer: p.issuer, decimals: 6 },
    feeRoute: { validatorToken: p.feeToken, validator: servedNetwork.validators[0]!.address },
    token: p.token,
    controller: p.controller,
    blockNumber: String(anchor),
    blockHash: word(anchor),
    startBlock: String(p.startBlock),
    factoryHash: word(4n),
    controllerHash: word(3n),
    liquidityHash: word(5n),
    liquidityAtReceipt: { blockNumber: String(p.startBlock), blockHash: word(p.startBlock) },
  }
  const config = Buffer.from(JSON.stringify(setup))
  const pre = Buffer.from(JSON.stringify(preflight))
  const handoff = readHandoff(config, pre, { config: sha(config), preflight: sha(pre) })
  return { setup, preflight, pre, handoff }
}

/** The published release (deploy/runtime/config.ts `release`) a completion proof yields. */
export function releaseOf(proof: SeedProof, h: ReturnType<typeof handoffFiles>) {
  const pin = publicPin(p)
  const manifest = Buffer.from(
    JSON.stringify({
      ...pin,
      pins: { viem: '2.58.0', vyper: '0.4.3' },
      explorerBase: pin.explorer,
      schemaVersion: 1,
      ready: true,
      startBlock: h.preflight.startBlock,
      blockNumber: h.preflight.blockNumber,
      blockHash: h.preflight.blockHash,
      liquidityHash: h.preflight.liquidityHash,
      liquidityAtReceipt: h.preflight.liquidityAtReceipt,
      controllerHash: h.preflight.controllerHash,
      factoryHash: h.preflight.factoryHash,
      deployer: h.setup.deployer,
      treasury: h.setup.treasury,
      state: { issuer: p.issuer, admin: h.setup.admin },
      feeRoute: { validatorToken: p.feeToken },
      sponsorSeed: {
        depositId: proof.depositId,
        ref: proof.ref,
        units: proof.seedUnits,
        mintHash: proof.sponsorMintHash,
      },
    }),
  )
  return release(manifest, sha(manifest), pin, h.setup)
}

// ------------------------------------------------------------ the world of one seed

/** One issuer-state read that reached the chain (the guard and the entry checks). */
export interface IssuerRead {
  process: string
  block: bigint | 'latest'

  /** Steps at the call and the answer, and the answer. */
  called: number
  answered?: number
  state?: IssuerState
}

/** A statement a process sent, as the simulated storage sent it (after any rewrite). */
export interface Sent {
  ledger: string
  process: string
  step: number
  sql: string
}

/** A raw transaction a process broadcast, and whether the reply reached it. */
export interface Broadcast {
  process: string
  raw: Hex
  step: number
}

export interface WorldOptions {

  /** Issuer lane nonce at the handoff anchor (the claim's checkpoint). */
  checkpoint?: bigint | undefined

  /** Per-process storage options (faults); the label and rewrite are the world's. */
  storage?: Omit<StorageOptions, 'label' | 'rewrite'> | undefined

  /** Rewrites every statement as sent (an SQL mutant). */
  rewrite?: ((sql: string) => string) | undefined

  /** Wraps the real issuer view a process receives (a port mutant). */
  view?: ((view: IssuerView) => IssuerView) | undefined

  /** A raw issuer broadcast reaches the node but its reply is lost (seeded per send). */
  loseReply?: ((raw: Hex) => boolean) | undefined
}

/** A process of the world: an entry invocation or a service lifetime on one ledger. */
export interface Process {
  proc: Proc

  /** `ledger:pN`, as reads, statements, broadcasts and fences name it. */
  id: string
  ledger: string
  database: string
  client: Client

  /** The production fence port of this process's pool. */
  fence: Ledger['fence']
  owner: Database
  service: Database
}

/**
 * A span during which a process held a ledger's lifetime fence (`session`: inside the fenced
 * work) or the owner upgrade fence (`upgrade`: from pg_try_advisory_xact_lock granted to the end
 * of its transaction). Steps; `to` is unset while held (a dead process holds until its kill).
 */
export interface Held {
  ledger: string
  process: string
  kind: 'session' | 'upgrade'
  from: number
  to?: number
}

export class World {
  readonly sim: Simulator
  readonly ledgers: Ledgers
  readonly runtime: Runtime
  readonly host: HostClock
  readonly chain: SimulatedChain
  readonly driver: ReturnType<typeof driveChain>
  readonly checkpoint: bigint
  readonly handoff: ReturnType<typeof handoffFiles>
  readonly claim: Claim
  readonly reads: IssuerRead[] = []
  readonly sent: Sent[] = []
  readonly broadcasts: Broadcast[] = []
  readonly processes: Process[] = []
  readonly held: Held[] = []

  /** Set by a scenario: the reply to this raw issuer broadcast is lost (over `loseReply`). */
  lose: ((raw: Hex) => boolean) | undefined

  /** Set by a scenario: the node fails these requests of a process (`ledger:pN`). */
  refuse: ((method: string, process: string) => boolean) | undefined

  /** Set by a scenario: a transaction that reaches the node just before this broadcast. */
  frontRun: ((raw: Hex) => Hex | undefined) | undefined
  readonly #o: WorldOptions
  readonly #dies = new Map<Process, (p: Process) => void>()
  #rpcs = 0

  constructor(sim: Simulator, ledgers: Ledgers, options: WorldOptions = {}) {
    files ??= startupFiles()
    this.sim = sim
    this.ledgers = ledgers
    this.#o = options
    this.runtime = virtualRuntime(sim, { files })
    this.host = new HostClock(sim)
    this.checkpoint = options.checkpoint ?? 0n
    const chainRandom = sim.random.faults.fork('chain')
    this.chain = simulatedChain({
      network: servedNetwork,
      clock: this.runtime.clock,
      random: () => chainRandom.next(),
      genesis,
      alloc: alloc.filter((a) => a.token === pathUsd),
      nonces: [{ account: accounts.issuer, nonceKey: 2n, nonce: this.checkpoint }],
      pools,
    })
    this.driver = driveChain(sim, this.chain, () => this.runtime.clock.now())
    this.handoff = handoffFiles(genesis)
    this.claim = { rp, handoff: this.handoff.handoff, nonce: this.checkpoint }
  }

  get handoffValue(): Handoff {
    return this.handoff.handoff
  }

  /**
   * Boots a process on `database` (ledger `ledger`). `die` is called when it dies (a halt or
   * `kill`); its code then never resumes.
   */
  process(ledger: string, database: string, name: string, die: (p: Process) => void): Process {
    const n = this.processes.length + 1
    const id = `${ledger}:p${n}`
    const rewrite = this.#o.rewrite
    const storage = new SimulatedStorage(this.sim, this.ledgers.cluster, database, {
      ...this.#o.storage,
      label: `${ledger}${n}.`,
      rewrite: (sql) => {
        const out = rewrite ? rewrite(sql) : sql
        this.sent.push({ ledger, process: id, step: this.sim.step, sql: out })
        return out
      },
    })
    let self!: Process
    const proc = new Proc(
      n,
      'serve',
      this.sim,
      storage,
      this.runtime,
      this.host,
      () => this.kill(self),
      false,
    )
    const hold = (kind: Held['kind']) => {
      const span: Held = { ledger, process: id, kind, from: this.sim.step }
      this.held.push(span)
      return () => (span.to ??= this.sim.step)
    }
    const fence = storage.fence((code, reason) => proc.runtime.halt(code, reason))
    const owner = asRole(storage.db, 'migrator')
    self = {
      proc,
      id,
      ledger,
      database,
      client: this.#client(proc, id),
      fence: async (work) =>
        fence(async () => {
          const release = hold('session')

          try {
            return await work()
          } finally {
            release()
          }
        }),

      // The owner upgrade fence is held from its grant to the end of the transaction.
      owner: {
        transaction: async (work) => {
          let release: (() => void) | undefined

          try {
            return await owner.transaction((tx) =>
              work({
                exec: (sql) => tx.exec(sql),
                query: async (sql, args) => {
                  const result = await tx.query(sql, args)

                  if (sql.includes('pg_try_advisory_xact_lock') && result.rows[0]?.ok === true)
                    release ??= hold('upgrade')

                  return result
                },
              } as Sql),
            )
          } finally {
            release?.()
          }
        },
      },
      service: asRole(storage.db, 'service'),
    }
    this.processes.push(self)
    this.#dies.set(self, die)
    return self
  }

  /** The process dies now; a kill step terminates its backends. */
  kill(proc: Process) {
    const p = proc.proc

    if (!p.alive) return

    p.alive = false
    p.endedAt = this.sim.now
    p.death.abort()
    p.cancelTimers()
    p.storage.freeze()
    this.sim.record('die', { process: proc.id })
    this.sim.ready({
      label: `kill ${proc.id}`,
      run: async () => {
        await p.storage.kill()

        // Its backends are gone: PostgreSQL released every lock it held.
        for (const span of this.held) if (span.process === proc.id) span.to ??= this.sim.step
      },
    })
    this.#dies.get(proc)?.(proc)
  }

  /** A process that finished: it does nothing more; its idle pool closes after the run. */
  exit(proc: Process) {
    proc.proc.alive = false
    proc.proc.endedAt = this.sim.now
  }

  /** Closes every process's pool (after the run). */
  async close() {
    this.driver.stop()
    await Promise.all(this.processes.map((proc) => proc.proc.storage.close()))
  }

  /** The real viem client of one process over the simulated chain, cut off when it dies. */
  #client(proc: Proc, id: string): Client {
    const chain = this.chain
    const provider = {
      request: async (args: { method: string; params?: unknown }) => {
        if (!proc.alive) return new Promise(() => {})

        const n = ++this.#rpcs
        const send = args.method.startsWith('eth_sendRawTransaction')
        const raw = send ? ((args.params as Hex[])[0] as Hex) : undefined
        this.sim.record('rpc', { n, process: id, method: args.method })

        if (raw) this.broadcasts.push({ process: id, raw, step: this.sim.step })

        if (this.refuse?.(args.method, id)) {
          this.sim.record('rpc-refused', { n })
          throw Object.assign(new Error('internal error'), { code: -32603 })
        }

        // Another transaction reaches the node first, and is included before this one is sent.
        const first = raw && this.frontRun?.(raw)

        if (first) {
          const sent = chain.provider.request({ method: 'eth_sendRawTransaction', params: [first] })
          this.driver.arm()
          await sent.catch(() => {})

          for (let i = 0; i < 40 && !chain.inspect.included(keccak256(first)); i++)
            await this.runtime.scheduler.sleep(250)
        }

        const answer = chain.provider.request(args)
        this.driver.arm()
        const lost = raw !== undefined && (this.lose ?? this.#o.loseReply)?.(raw) === true
        const result = await proc.gate(answer)

        if (lost) {
          this.sim.record('rpc-lost', { n })
          throw Object.assign(new Error('upstream connection closed before a response'), {
            code: -32603,
          })
        }

        this.sim.record('rpc-done', { n, result: digest(result) })
        return result
      },
    }
    return internally(() =>
      createPublicClient({
        chain: tempoModerato,
        transport: custom(provider, { retryCount: 0 }),
        cacheTime: 0,
      }),
    ) as unknown as Client
  }

  /** The real issuer view of a process, recording each read that reaches the chain. */
  view(proc: Process): IssuerView {
    const real = liveIssuerView(proc.client, this.handoffValue)
    const recorded: IssuerView = {
      read: async (block) => {
        const read: IssuerRead = {
          process: proc.id,
          block,
          called: this.sim.step,
        }
        this.reads.push(read)
        const state = await real.read(block)
        read.answered = this.sim.step
        read.state = state
        return state
      },
    }
    return this.#o.view ? this.#o.view(recorded) : recorded
  }

  /** The chain check port: the live supply, as the bootstrap's chain check reports it. */
  chainCheck(proc: Process): FirstRunPorts['chain'] {
    return async (_, accept) => {
      const state = {
        ready: false,
        reasons: preSeedReasons,
        supply: await proc.client.readContract({
          address: demousd,
          abi: erc20,
          functionName: 'totalSupply',
        }),
      }

      if (!accept(state)) throw new Error('chain state not accepted')

      return state
    }
  }

  /** The entry's ports for one invocation in `process` (as deploy/runtime/first-run.ts). */
  ports(proc: Process, mode: string, extra: Partial<FirstRunPorts> = {}): FirstRunPorts {
    return {
      runtime: proc.proc.runtime,
      database: proc.database,
      uid: () => (mode === 'issue' ? 1000 : 0),
      access: () => {
        throw Object.assign(new Error('hidden'), { code: 'ENOENT' })
      },
      inputs: () => ({ preflight: this.handoff.pre, handoff: this.handoffValue }),
      chain: this.chainCheck(proc),
      deployment: async () => ({ client: proc.client, p }),
      view: () => this.view(proc),
      issuerKey: () => keys.issuer,
      ledger: async (role, work) =>
        work({ db: role === 'migrator' ? proc.owner : proc.service, fence: proc.fence }),
      sheet: () => liveSheetChain(proc.client, proc.proc.runtime.clock),
      ...extra,
    }
  }

  /** Issuer lane nonce and demoUSD supply on the chain's latest block (inspection, no RPC). */
  issuerState(): IssuerState {
    const world = this.chain.inspect.world()
    return { supply: world.totalSupply(demousd), nonce: world.nonce(accounts.issuer, 2n) }
  }

  /** Included issuer transactions, oldest first. */
  issuerTransactions() {
    return this.chain.inspect
      .blocks()
      .flatMap((b) => b.txs.filter((t) => t.env.from === accounts.issuer))
  }
}

const erc20 = [
  {
    type: 'function',
    name: 'totalSupply',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
] as const

export { demousd, controller, seedUnits }
export type { Sql }
