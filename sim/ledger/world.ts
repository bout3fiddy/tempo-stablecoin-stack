// The world of the ledger scenarios (S8a-1: the HTTP, issuer-lane and cutover behaviours of
// integration/finality.database.test.ts and integration/quarantine.database.test.ts). Production
// code runs unmodified on SimulatedStorage: real PostgreSQL, one scheduled statement at a time,
// lock waits from pg_locks, virtual SQL time. The payments service (createOperations), the HTTP app
// (application) with real wallet sessions, the issuer (issuance), the outbox and its stalled poll
// (outbox), and the broadcaster (broadcastOne) run against seeded ports: the issuer's signer, the
// broadcast network and a receipt source answering as scheduler completions (sim/scanner/world.ts
// ScanChain). Mutants switch on only through the simulated storage: a SQL rewrite and DDL on the
// seed's database before the run, as sim/workload/mutants.ts does.
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import pg from 'pg'
import { encodeFunctionData, type Address, type Hex } from 'viem'
import { controllerAbi } from '../../chain/protocol.ts'
import type { Database } from '../../db/index.ts'
import { issueSession } from '../../server/identity/http.ts'
import { application } from '../../server/main/app.ts'
import type { Deployment } from '../../server/main/ports.ts'
import type { BalanceAt } from '../../server/main/projections.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { createOperations } from '../../server/payments/operations.ts'
import type { MintPricing } from '../../server/workers/issuance.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { accounts, keys } from '../chain/workload.ts'
import { trips } from '../guard.ts'
import { digest, EventLog } from '../log.ts'
import { virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import { blockHash, migrationFiles, message, p as scanned } from '../scanner/world.ts'
import { SimulatedStorage, type Cluster } from '../storage.ts'

/** The scanner world's deployment (ScanChain answers for it), with an issuer that can sign. */
export const p: Deployment = { ...scanned, issuer: accounts.issuer }
export const origin = 'https://wallet.test'
export const operatorCredential = 'simulation-only-operator-credential-0002'

/** A deliberately broken ledger, switched on only through the simulated storage. */
export interface Mutant {
  /** DDL run on the seed's database before the run. */
  schema?: string
  /** Rewrites one statement; returns it unchanged when the mutant does not apply. */
  rewrite(sql: string): string
  /** Statements rewritten so far (0: not exercised). */
  readonly applied: number
}

/** A mutant replacing `from` by `to` wherever a statement contains it. */
export function replacing(pairs: [string, string][], schema?: string): Mutant {
  let applied = 0
  return {
    ...(schema && { schema }),
    get applied() {
      return applied
    },
    rewrite(sql: string) {
      let out = sql

      for (const [from, to] of pairs) out = out.replaceAll(from, to)

      if (out !== sql) applied++

      return out
    },
  }
}

export interface World {
  sim: Simulator
  runtime: Runtime
  storage: SimulatedStorage
  db: Database
  /** Records a broken property with what was seen. */
  violate(property: string, detail: string): void
  /** Runs `body` as an actor; its failure is recorded under `property`. */
  actor(name: string, property: string, body: () => Promise<void>): Promise<void>
  notes: Record<string, number | string | boolean>
}

export interface Outcome {
  seed: bigint
  hash: string
  steps: number
  statements: number
  virtualMs: number
  violations: string[]
  /** The properties broken, sorted. */
  broken: string[]
  applied: number
  notes: World['notes']
}

export interface WorldOptions {
  mutant?: Mutant | undefined
  log?: EventLog | undefined
  /** Start from an empty database (no schema): the scenario migrates it itself. */
  empty?: boolean
}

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
  const { mutant } = options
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

    for (const trip of trips().slice(tripped)) violate('the C2 guard never trips', trip.what)

    return {
      seed,
      hash: sim.log.hash,
      steps: summary.steps,
      statements: storage.statements,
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

/** The payments service on the world's ledger, as the composition builds it. */
export function payments(w: World) {
  return createOperations({
    runtime: w.runtime,
    db: w.db,
    ...p,
    sponsorWallet: p.sponsor,
    reviewRoute: async (terms) => ({
      requestedAddress: terms.requestedAddress,
      resolvedReceiver: terms.requestedAddress,
      expectedDisposition: 'delivered',
      blockHash: blockHash(6n),
    }),
    relay: {
      async prepare() {
        throw new Error('unexpected relay')
      },
    },
  })
}

export type Payments = ReturnType<typeof payments>

/** A wallet with a registered credential and a live session cookie. */
export interface Wallet {
  address: Address
  cookie: string
}

export async function register(w: World, address: Address): Promise<Wallet> {
  const cookie = await w.db.transaction(async (tx) => {
    await tx.query('INSERT INTO credentials VALUES($1,$2,$3,$4,0)', [
      address,
      '0x' + 'aa'.repeat(64),
      new URL(origin).hostname,
      address,
    ])
    return (await issueSession(tx, w.runtime.entropy, new Date(w.runtime.clock.now()), address))
      .value
  })
  return { address, cookie }
}

export interface Answer {
  status: number
  body: Record<string, any>
}

/**
 * The HTTP app of the composition on the world's ledger, without sponsored signing. `request`
 * sends what a browser would: the session cookie and expected wallet of `as` (none: anonymous),
 * an Idempotency-Key and a body, or `raw` text in place of JSON.
 */
export function served(w: World, ops: Payments, balanceAt: BalanceAt = async () => 0n) {
  const app = application(
    w.db,
    p,
    ops,
    balanceAt,
    {
      origin,
      rpId: new URL(origin).hostname,
      credential: operatorCredential,
      runtime: w.runtime,
    },
    undefined,
    undefined,
    undefined,
    new Diagnostics(() => {}, w.runtime),
  )
  return async function request(
    path: string,
    as?: Wallet,
    send: {
      body?: unknown
      raw?: string | undefined
      key?: string
      type?: string | undefined
      cookie?: string
    } = {},
  ): Promise<Answer> {
    const post = 'body' in send || send.raw !== undefined
    const headers: Record<string, string> = { Origin: origin }

    if (post) headers['Content-Type'] = send.type ?? 'application/json'

    if (send.key !== undefined) headers['Idempotency-Key'] = send.key

    if (as) headers['X-Expected-Wallet'] = as.address

    const cookie = send.cookie ?? as?.cookie

    if (cookie) headers.Cookie = `__Host-demousd-wallet=${cookie}`

    const res = await app.request(path, {
      method: post ? 'POST' : 'GET',
      headers,
      ...(post && { body: send.raw ?? JSON.stringify(send.body) }),
    })
    const text = await res.text()
    let body: Record<string, any> = {}

    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = { text }
    }

    return { status: res.status, body }
  }
}

/** Rows of one query in its own transaction. */
export const rows = (db: Database, sql: string, args: unknown[] = []) =>
  db.transaction(async (tx) => (await tx.query(sql, args)).rows as Record<string, any>[])

export const count = async (db: Database, sql: string, args: unknown[] = []) =>
  (await rows(db, `SELECT count(*)::int AS n FROM (${sql}) q`, args))[0]!.n as number

/**
 * The issuer's signer: each quote signs the funded mint with the issuer key, valid for 240 s from
 * `signedAt()` (a lagging host clock signs an attempt already past validity on the database's).
 */
export function signer(signedAt: () => number) {
  let signs = 0
  const price: MintPricing = async () => ({
    nonce: signs,
    async sign(work) {
      signs++
      const tx = TxEnvelopeTempo.from({
        chainId: p.chainId,
        nonce: BigInt(work.nonce),
        nonceKey: p.nonceKey,
        validBefore: signedAt() + 240,
        feeToken: p.feeToken,
        gas: 100_000n,
        maxFeePerGas: 1_000_000_000n,
        calls: [
          {
            to: p.controller,
            data: encodeFunctionData({
              abi: controllerAbi,
              functionName: 'mint',
              args: [work.ref, work.recipient, work.units],
            }),
          },
        ],
      })
      return TxEnvelopeTempo.serialize(tx, {
        signature: {
          type: 'secp256k1',
          signature: Secp256k1.sign({
            privateKey: keys.issuer,
            payload: TxEnvelopeTempo.getSignPayload(tx),
          }),
        },
      })
    },
  })
  return { price, signs: () => signs }
}

export const hexOf = (n: number | bigint, bytes: number) =>
  `0x${BigInt(n).toString(16).padStart(bytes * 2, '0')}` as Hex
