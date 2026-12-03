// The world of the scanner simulations (S8a-1). The finalized scanner
// (server/workers/reconcile.ts, scan-plan.ts), the outbox (server/storage/outbox.ts), the wallet
// projection and the backing report run unmodified on SimulatedStorage: real PostgreSQL, one
// statement at a time, lock waits from pg_locks, virtual SQL time. The chain is a seeded model
// of finalized receipts (ScanChain) whose every RPC answer is a scheduler completion, so the seed
// orders answers, statements and timers of every actor. Scenarios (pages.ts, settle.ts,
// upgrade.ts) draw their histories, faults, restarts and actors from the seed and record each
// property they see broken; mutants (mutants.ts) switch on only through the simulated storage or
// the scanner's database port.
import { fileURLToPath } from 'node:url'
import {
  encodeAbiParameters,
  encodeEventTopics,
  isAddressEqual,
  toHex,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { Abis } from 'viem/tempo'
import pg from 'pg'
import { controllerAbi } from '../../chain/protocol.ts'
import { baseMigrations, type Database, type Sql } from '../../db/index.ts'
import type { Deployment, Receipt } from '../../server/main/ports.ts'
import type { LogSource } from '../../server/workers/reconcile.ts'
import { system, type Runtime } from '../../shared/runtime/index.ts'
import { trips } from '../guard.ts'
import { digest, EventLog } from '../log.ts'
import type { Random } from '../random.ts'
import { virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import { SimulatedStorage, type Cluster } from '../storage.ts'
import { scannerMutants, type ScannerMutant, type ScannerMutantName } from './mutants.ts'
import { feeUnits } from '../../shared/units.ts'

const address = (n: number) => toHex(n, { size: 20 })

export const p: Deployment = {
  chainId: 42431,
  token: address(1),
  controller: address(2),
  issuer: address(3),
  sponsor: address(4),
  feeToken: address(5),
  feeSymbol: 'test',
  maxFeeUnits: feeUnits(100_000n),
  nonceKey: 2n,
  startBlock: 7n,
}
export const treasury = address(9)

/** 32-byte words in disjoint spaces: block hashes, transaction hashes and forks never collide. */
export const word = (space: number, n: number | bigint) =>
  toHex((BigInt(space) << 128n) + BigInt(n), { size: 32 })
export const blockHash = (n: bigint) => word(1, n)
export const txHash = (n: number | bigint) => word(2, n)

export interface Entry {
  address: Address
  topics: Log['topics']
  data: Hex
}

const amount = (units: bigint) => encodeAbiParameters([{ type: 'uint256' }], [units])
const topics = (t: unknown) => t as Log['topics']

/** Log entries of the token, the controller and the fee token. */
export const events = {
  transfer: (from: Address, to: Address, units: bigint, token: Address = p.token): Entry => ({
    address: token,
    topics: topics(
      encodeEventTopics({ abi: Abis.tip20, eventName: 'Transfer', args: { from, to } }),
    ),
    data: amount(units),
  }),
  approval: (owner: Address, spender: Address): Entry => ({
    address: p.token,
    topics: topics(
      encodeEventTopics({ abi: Abis.tip20, eventName: 'Approval', args: { owner, spender } }),
    ),
    data: amount(1n),
  }),
  burn: (from: Address, units: bigint): Entry => ({
    address: p.token,
    topics: topics(encodeEventTopics({ abi: Abis.tip20, eventName: 'Burn', args: { from } })),
    data: amount(units),
  }),
  mint: (to: Address, units: bigint): Entry => ({
    address: p.token,
    topics: topics(encodeEventTopics({ abi: Abis.tip20, eventName: 'Mint', args: { to } })),
    data: amount(units),
  }),
  memo: (to: Address, ref: Hex, units: bigint): Entry => ({
    address: p.token,
    topics: topics(
      encodeEventTopics({
        abi: Abis.tip20,
        eventName: 'TransferWithMemo',
        args: { from: '0x0000000000000000000000000000000000000000', to, memo: ref },
      }),
    ),
    data: amount(units),
  }),
  minted: (ref: Hex, account: Address, units: bigint): Entry => ({
    address: p.controller,
    topics: topics(
      encodeEventTopics({ abi: controllerAbi, eventName: 'Minted', args: { ref, account } }),
    ),
    data: amount(units),
  }),
}

/** A successful receipt from the issuer in `block` at `index`, its logs numbered from `base`. */
export function receipt(
  block: bigint,
  index: number,
  hash: Hex,
  entries: readonly Entry[],
  base = 0,
  fields: Record<string, unknown> = {},
): Receipt {
  const at = {
    blockNumber: block,
    blockHash: blockHash(block),
    transactionHash: hash,
    transactionIndex: index,
  }
  const logs = entries.map((e, i) => ({ ...at, ...e, logIndex: base + i, removed: false }))
  return { ...at, status: 'success', from: p.issuer, logs, ...fields } as unknown as Receipt
}

/** What eth_getLogs answers for the scanner's filter: token and controller logs. */
const scanned = (l: Log) =>
  isAddressEqual(l.address, p.token) || isAddressEqual(l.address, p.controller)

/**
 * A finalized chain of receipts. Every RPC answer is a scheduler completion, computed when the
 * scheduler delivers it. Knobs model a provider: duplicated and reversed getLogs answers, a log
 * order for receipt answers, receipts it omits, and blocks whose canonical hash changed.
 */
export class ScanChain {
  head: bigint

  /** Blocks whose canonical hash changed since a checkpoint was taken. */
  readonly forks = new Map<bigint, Hex>()

  /** Receipts the provider omits from every answer. */
  readonly hidden = new Set<Hex>()
  copies = 1
  reverse = false
  order: (logs: Receipt['logs']) => Receipt['logs'] = (logs) => logs
  receiptReads = 0
  readonly #receipts = new Map<Hex, Receipt>()
  readonly #sim: Simulator

  constructor(sim: Simulator, head: bigint) {
    this.#sim = sim
    this.head = head
  }

  /** Adds or replaces receipts, keyed by transaction hash. */
  put(...receipts: Receipt[]) {
    for (const r of receipts) this.#receipts.set(r.transactionHash, r)
  }

  get(hash: Hex): Receipt {
    const r = this.#receipts.get(hash)

    if (!r) throw new Error(`no receipt ${hash}`)

    return r
  }

  hashOf(n: bigint): Hex {
    return this.forks.get(n) ?? blockHash(n)
  }

  get visible(): Receipt[] {
    return [...this.#receipts.values()]
      .filter((r) => !this.hidden.has(r.transactionHash))
      .sort((a, b) =>
        a.blockNumber === b.blockNumber
          ? a.transactionIndex - b.transactionIndex
          : a.blockNumber < b.blockNumber
            ? -1
            : 1,
      )
  }

  #answer<T>(label: string, value: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#sim.ready({
        label: `rpc ${label}`,
        run: () => {
          try {
            resolve(value())
          } catch (error) {
            reject(error)
          }
        },
      })
    })
  }

  source(): LogSource {
    const inBlock = (hash: Hex) => this.visible.filter((r) => r.blockHash === hash)
    return {
      chainId: () => this.#answer('chainId', () => p.chainId),
      head: () => this.#answer('head', () => this.head),
      blockHash: (n) => this.#answer('blockHash', () => this.hashOf(n)),
      count: (hash) => this.#answer('count', () => inBlock(hash).length),
      transaction: (hash, i) =>
        this.#answer('transaction', () => {
          const r = inBlock(hash)[i]

          if (!r) throw new Error(`no transaction ${i} in ${hash}`)

          return r.transactionHash
        }),
      receipt: (hash) =>
        this.#answer('receipt', () => {
          this.receiptReads++
          const r = this.#receipts.get(hash)
          return r && !this.hidden.has(hash) ? { ...r, logs: this.order([...r.logs]) } : null
        }),
      logs: (first, last) =>
        this.#answer('logs', () => {
          const logs = this.visible
            .filter((r) => r.blockNumber >= first && r.blockNumber <= last)
            .flatMap((r) => r.logs.filter(scanned))
            .flatMap((l) => Array<Log>(this.copies).fill(l))
          return this.reverse ? logs.reverse() : logs
        }),
    }
  }
}

/** The reviewed migrations the service reads, loaded once outside any run. */
let migrations: Record<string, string> | undefined

export function migrationFiles(): Record<string, string> {
  if (migrations) return migrations

  migrations = {}

  for (const name of baseMigrations) {
    const path = fileURLToPath(new URL(`../../db/migrations/${name}`, import.meta.url))
    migrations[path] = system.files.read(path, 524288).toString('utf8')
  }

  return migrations
}

/** One seed's world: the simulator, its runtime and the simulated storage. */
export interface World {
  sim: Simulator
  runtime: Runtime
  storage: SimulatedStorage
  db: Database
  mutant: ScannerMutant | undefined

  /** Records a broken property with what was seen. */
  violate(property: string, detail: string): void

  /** Runs `body` as an actor; its failure is recorded under `property`. */
  actor(name: string, property: string, body: () => Promise<void>): Promise<void>

  /** What the seed drew and what happened, for reports and coverage assertions. */
  notes: Record<string, number | string | boolean>
}

export interface WorldOptions {
  mutant?: ScannerMutantName | undefined
  log?: EventLog | undefined

  /** Start from an empty database (no schema): the scenario migrates it itself. */
  empty?: boolean | undefined
}

export interface Outcome {
  seed: bigint
  hash: string
  steps: number
  statements: number
  waits: number
  virtualMs: number

  /** `property: what was seen`, in the order seen. */
  violations: string[]

  /** The properties broken, sorted. */
  broken: string[]

  /** Statements the mutant rewrote or answered (0: not exercised). */
  applied: number
  notes: World['notes']
}

/** DDL on the seed's database before the run (a mutant's schema change). */
async function alter(cluster: Cluster, database: string, ddl: string) {
  const client = new pg.Client({ connectionString: cluster.connectionString(database) })
  await client.connect()

  try {
    await client.query(ddl)
  } finally {
    await client.end()
  }
}

/** Runs one seed of a scenario; `body` is the main actor. */
export async function simulate(
  cluster: Cluster,
  seed: bigint,
  options: WorldOptions,
  body: (world: World) => Promise<void>,
): Promise<Outcome> {
  const mutant = options.mutant && scannerMutants[options.mutant]()
  const database = options.empty ? await cluster.createEmpty() : await cluster.create()
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const runtime = virtualRuntime(sim, { files: migrationFiles() })
  const violations: string[] = []
  let storage: SimulatedStorage | undefined

  try {
    if (mutant?.schema && !options.empty) await alter(cluster, database, mutant.schema)

    storage = new SimulatedStorage(sim, cluster, database, {
      ...(mutant?.rewrite && { rewrite: mutant.rewrite }),
    })
    const violate = (property: string, detail: string) => {
      violations.push(`${property}: ${detail}`)
      sim.record('violation', { property, detail: digest(detail) })
    }
    const world: World = {
      sim,
      runtime,
      storage,
      db: storage.db,
      mutant,
      violate,
      actor: (name, property, work) =>
        sim.spawn(name, work).catch((error: unknown) => violate(property, message(error))),
      notes: {},
    }
    let done = false
    const tripped = trips().length
    void world.actor('main', 'the scenario completes', async () => {
      await body(world)
      done = true
    })
    const summary = await sim.run()

    if (!done) violate('the scenario completes', `stuck at step ${summary.steps}`)

    // Service code may catch a guard trip; a run that tripped it failed whatever its outcome.
    for (const trip of trips().slice(tripped)) violate('the C2 guard never trips', trip.what)

    return {
      seed,
      hash: sim.log.hash,
      steps: summary.steps,
      statements: storage.statements,
      waits: storage.waits.length,
      virtualMs: summary.now,
      violations,
      broken: [...new Set(violations.map((v) => v.slice(0, v.indexOf(': '))))].sort(),
      applied: mutant?.applied ?? 0,
      notes: world.notes,
    }
  } finally {
    await storage?.close()
    await cluster.drop(database)
  }
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Runs `work`; returns its error message, or undefined if it succeeded. */
export async function refused(work: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await work()
    return undefined
  } catch (error) {
    return message(error)
  }
}

/**
 * One or two scanners, drawn from `rng`, race one page each from fresh instances (restarts);
 * each one's refusal, or undefined.
 */
export async function racing(w: World, rng: Random, page: () => () => Promise<unknown>) {
  const errors: (string | undefined)[] = []
  const names = Array.from({ length: 1 + rng.int(2) }, (_, i) => `scanner${i + 1}`)
  await Promise.all(
    names.map((name) => w.sim.spawn(name, async () => void errors.push(await refused(page())))),
  )
  return errors
}

/** Rows of one query in its own transaction. */
export const rows = (db: Database, sql: string, args: unknown[] = []) =>
  db.transaction(async (tx: Sql) => (await tx.query(sql, args)).rows as Record<string, any>[])

/**
 * Everything the scanner writes, as one canonical text: equal texts are the same state, row for
 * row. Event ids are kept: a rolled-back insert leaves no row, and a rescan may add none.
 */
export async function scannerState(db: Database): Promise<string> {
  const state = await db.transaction(async (tx) => {
    const all = async (sql: string) => (await tx.query(sql)).rows
    return {
      activity: await all('SELECT * FROM token_activity ORDER BY tx_hash,log_index'),
      events: await all('SELECT * FROM finalized_events ORDER BY id'),
      cursors: await all('SELECT * FROM scan_cursors ORDER BY emitter,stream'),
      partial: await all('SELECT * FROM scan_partial ORDER BY token'),
      exceptions: await all('SELECT * FROM scan_exceptions ORDER BY tx_hash'),
    }
  })
  return JSON.stringify(state, (_, v) => (typeof v === 'bigint' ? String(v) : v))
}
