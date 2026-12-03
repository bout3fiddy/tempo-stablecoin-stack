// Sponsored signing on the simulator (S8): the world of the targeted sponsored
// scenarios (admission.ts, retirement.ts). The service code runs unmodified: the real HTTP app
// (server/main/app.ts) with sponsoredService (server/main/sponsored.ts), real wallet sessions, the
// real outbox (server/storage/outbox.ts) with its stalled poll and retirement, broadcastDue, the
// scanner and checkWorkers. Everything reaches the world through its ports:
//   - the runtime: virtual time and the seed's entropy (runtime.ts); the service host's wall clock
//     is the virtual clock plus `skew`, while SQL now() and clock_timestamp() keep virtual time;
//   - the database: SimulatedStorage on real PostgreSQL, one scheduled statement at a time, so a
//     lock wait is read from pg_locks and two contenders interleave as the seed chooses; its fault
//     hooks see every statement (`trace`) and can lose a commit acknowledgement (`loseAck`);
//   - the chain: a scripted Tempo history (`ScriptedChain`), the receipt, log, block, count and
//     nonce answers of server/chain/live.ts, which the scenario edits between worker passes;
//   - the relay checks: the quote and preflight ports of sponsoredService, answering from the
//     scripted chain and from `capacity`, which the scenario sets per bind;
//   - the broadcast network: lookups answer absent and every send is recorded, never mined.
// A process restart (`crashDuring`) kills the storage instance at a seeded statement, so
// PostgreSQL rolls back what was open, and boots a fresh app, outbox and scanner on the same
// database: nothing but SQL survives it.
import { Address as Ox, P256, PublicKey, WebAuthnP256 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  concat,
  encodeEventTopics,
  keccak256,
  sha256,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import type { Database, Sql } from '../../db/index.ts'
import { issueSession } from '../../server/identity/http.ts'
import { application } from '../../server/main/app.ts'
import type { Deployment, Receipt } from '../../server/main/ports.ts'
import { checkWorkers } from '../../server/main/protected.ts'
import { sponsoredService } from '../../server/main/sponsored.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import type { Policy, Review } from '../../server/relay/prepare.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastDue } from '../../server/submission/broadcast.ts'
import { scanner, type LogSource } from '../../server/workers/reconcile.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { EventLog } from '../log.ts'
import { defaultEpoch, virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import { SimulatedStorage, type Cluster, type StatementInfo } from '../storage.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'

// The relay policy and fixture values of server/relay/fixture.test-support.ts, copied so the
// simulation does not depend on a test-support module.
export const policy: Policy = {
  chainId: 42431,
  token: '0x20c0000000000000000000000000000000000001',
  controller: '0x0000000000000000000000000000000000000123',
  nonceKey: 1n,
  minSigningSeconds: 10,
  quoteSeconds: 60,
  gasLimit: 100_000n,
  feePerGasLimit: 20_000_001n,
  priorityLimit: 100n,
  perOperation: feeUnits(3n),
  perWalletDay: feeUnits(3n),
  rpId: 'example.test',
  origin: 'https://example.test',
}
export const recipient: Address = '0x0000000000000000000000000000000000000456'

/** Every sponsored operation moves one token (10^6 units) and reserves a 3-unit fee ceiling. */
export const units = 1_000_000n
export const ceiling = policy.perOperation
export const hashAt = (n: bigint) => toHex(n, { size: 32 })
const zeroHash = hashAt(0n)
export const sponsorKey = hashAt(201n)
export const deployment: Deployment = {
  ...policy,
  issuer: recipient,
  sponsor: privateKeyToAccount(sponsorKey).address,
  startBlock: 1n,
  feeToken: toHex(44, { size: 20 }),
  feeSymbol: 'vUSD',
  maxFeeUnits: policy.perOperation,
}

/** P-256 group order: a valid private scalar is in [1, n). */
const p256Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

/** The wallet's unsigned handoff of a review. */
export function unsigned(r: Review): TxEnvelopeTempo.TxEnvelopeTempo {
  return {
    ...r.transaction,
    nonce: BigInt(r.transaction.nonce),
    feePayerSignature: null,
    feeToken: undefined,
  }
}

/** The passkey assertion of `tx` by `key`, as the wallet's authenticator signs it. */
export function assertion(tx: TxEnvelopeTempo.TxEnvelopeTempo, key: Hex, origin = policy.origin) {
  const { metadata } = WebAuthnP256.getSignPayload({
    challenge: TxEnvelopeTempo.getSignPayload(tx),
    rpId: new URL(origin).hostname,
    origin,
    flag: 5,
  })
  const payload = concat([metadata.authenticatorData, sha256(stringToHex(metadata.clientDataJSON))])
  return {
    type: 'webAuthn' as const,
    publicKey: P256.getPublicKey({ privateKey: key }),
    metadata,
    signature: P256.sign({ privateKey: key, payload, hash: true }),
  }
}

/** A TIP-20 Transfer log of `receipt`. */
function transferLog(at: Locator, from: Address, to: Address, amount: bigint, logIndex: number) {
  return {
    ...at,
    logIndex,
    removed: false,
    address: deployment.token,
    data: hashAt(amount),
    topics: encodeEventTopics({ abi: Abis.tip20, eventName: 'Transfer', args: { from, to } }),
  }
}

interface Locator {
  blockNumber: bigint
  blockHash: Hex
  transactionHash: Hex
  transactionIndex: number
}

/** A transient fault of the history the retirement walk reads (server/chain/absence.ts). */
export type HistoryFault =

  /** The sender's nonce at the quote height has moved. */
  | { kind: 'quote-nonce' }
  /** Every block's transaction count exceeds its listed transactions. */
  | { kind: 'truncated' }
  /** A block cannot be read. */
  | { kind: 'missing'; at: bigint }
  /** A block no longer links to the hash of its parent. */
  | { kind: 'changed'; at: bigint }

/**
 * The scripted Tempo history. The route block, at which every quote is observed, has timestamp
 * `start`; blocks from `sameFrom` up to it share that second, and later blocks follow `interval`
 * seconds apart. `height` is the finalized head. A receipt is visible to `receipt` wherever it is,
 * but canonical only at or below the head; `extra` lists transactions without a visible receipt.
 */
export class ScriptedChain implements LogSource {
  start: number
  route = 4n
  sameFrom = 4n
  interval = 3n
  height = 4n

  /** The block the next quote and preflight observe. */
  quoteBlock = 4n
  readonly receipts = new Map<Hex, Receipt>()
  readonly extra = new Map<bigint, Hex[]>()

  /** Per sender: the nonce before any move, and the heights at which a transaction consumed one. */
  readonly nonces = new Map<string, { base: bigint; moves: bigint[] }>()
  fault: HistoryFault | undefined
  readonly history: NonNullable<LogSource['history']>

  constructor(start: number) {
    this.start = start
    this.history = {
      block: async (n) => this.block(n),
      count: async (hash) => this.transactions(this.number(hash)).length + this.truncation(),
      nonce: async (sender, _key, height) => this.nonce(sender, height),
    }
  }

  hash(n: bigint): Hex {
    return toHex((0xb1n << 248n) | n, { size: 32 })
  }

  number(hash: Hex) {
    return BigInt(hash) & ((1n << 64n) - 1n)
  }

  time(n: bigint) {
    const same = n >= this.sameFrom && n <= this.route
    return BigInt(this.start) + (same ? 0n : (n - this.route) * this.interval)
  }

  /** The first block whose timestamp reaches the quote's validity, `start` + 60 s. */
  get validity() {
    const span = BigInt(policy.quoteSeconds)
    return this.route + (span + this.interval - 1n) / this.interval
  }

  transactions(n: bigint): Hex[] {
    const mined = [...this.receipts.values()]
      .filter((r) => r.blockNumber === n)
      .sort((a, b) => a.transactionIndex - b.transactionIndex)
      .map((r) => r.transactionHash)
    return [...(this.extra.get(n) ?? []), ...mined]
  }

  truncation() {
    return this.fault?.kind === 'truncated' ? 1 : 0
  }

  block(n: bigint) {
    if (this.fault?.kind === 'missing' && this.fault.at === n) throw new Error('missing block')

    const changed = this.fault?.kind === 'changed' && this.fault.at === n
    return {
      number: n,
      hash: this.hash(n),
      parentHash: changed || n === 0n ? zeroHash : this.hash(n - 1n),
      timestamp: this.time(n),
      transactions: this.transactions(n),
    }
  }

  nonce(sender: Address, height: bigint) {
    const lane = this.nonces.get(sender.toLowerCase()) ?? { base: 0n, moves: [] }
    const moved = BigInt(lane.moves.filter((at) => at <= height).length)
    const fault = this.fault?.kind === 'quote-nonce' && height <= this.route ? 1n : 0n
    return lane.base + moved + fault
  }

  lane(sender: Address) {
    const key = sender.toLowerCase()
    const lane = this.nonces.get(key) ?? { base: 0n, moves: [] }
    this.nonces.set(key, lane)
    return lane
  }

  /** Lists `hash` in block `n` without a receipt. */
  include(hash: Hex, n: bigint) {
    this.extra.set(n, [...(this.extra.get(n) ?? []), hash])
  }

  exclude(hash: Hex) {
    for (const [n, hashes] of this.extra)
      this.extra.set(
        n,
        hashes.filter((h) => h !== hash),
      )
  }

  #locator(hash: Hex, n: bigint): Locator {
    const index = this.transactions(n).filter((h) => h !== hash).length
    const blockHash = this.hash(n)
    return { blockNumber: n, blockHash, transactionHash: hash, transactionIndex: index }
  }

  /** A transfer mined in block `n`: the principal and the fee payer's debit (the sponsor's, or
   * the owner's own on a wallet-paid transfer). */
  delivered(
    hash: Hex,
    n: bigint,
    owner: Address,
    receiver: Address,
    fee = 1n,
    payer: Address = deployment.sponsor,
  ) {
    const at = this.#locator(hash, n)
    const r = {
      ...at,
      from: owner,
      feeToken: deployment.token,
      feePayer: payer,
      status: 'success',
      logs: [
        transferLog(at, owner, receiver, units, 0),
        transferLog(at, payer, Addresses.feeManager, fee, 1),
      ],
    } as unknown as Receipt
    this.receipts.set(hash, r)
    return r
  }

  /** A redemption mined in block `n`: the owner's pull to the controller, the controller's Burn
   * and its Redeemed event for `reference`, then the fee payer's debit. */
  redeemed(hash: Hex, n: bigint, owner: Address, reference: Hex, fee: bigint, payer: Address) {
    const at = this.#locator(hash, n)
    const event = (address: Address, topics: Hex[], logIndex: number) => ({
      ...at,
      logIndex,
      removed: false,
      address,
      data: hashAt(units),
      topics,
    })
    const burn = encodeEventTopics({
      abi: Abis.tip20,
      eventName: 'Burn',
      args: { from: deployment.controller },
    })
    const redeem = encodeEventTopics({
      abi: controllerAbi,
      eventName: 'Redeemed',
      args: { ref: reference, account: owner },
    })
    const r = {
      ...at,
      from: owner,
      feeToken: deployment.token,
      feePayer: payer,
      status: 'success',
      logs: [
        transferLog(at, owner, deployment.controller, units, 0),
        event(deployment.token, burn as Hex[], 1),
        event(deployment.controller, redeem as Hex[], 2),
        transferLog(at, payer, Addresses.feeManager, fee, 3),
      ],
    } as unknown as Receipt
    this.receipts.set(hash, r)
    return r
  }

  /** A sponsored transaction that reverted in block `n`: only the fee debit survives. */
  reverted(hash: Hex, n: bigint, owner: Address, fee = 1n) {
    const at = this.#locator(hash, n)
    const r = {
      ...at,
      from: owner,
      feeToken: deployment.token,
      feePayer: deployment.sponsor,
      status: 'reverted',
      logs: [transferLog(at, deployment.sponsor, Addresses.feeManager, fee, 0)],
    } as unknown as Receipt
    this.receipts.set(hash, r)
    return r
  }

  /** An unrelated transaction in block `n` that moves the operation's principal from `owner`. */
  principal(hash: Hex, n: bigint, owner: Address, receiver: Address) {
    const at = this.#locator(hash, n)
    const r = {
      ...at,
      from: owner,
      status: 'success',
      logs: [transferLog(at, owner, receiver, units, 0)],
    } as unknown as Receipt
    this.receipts.set(hash, r)
    return r
  }

  /** The attempt's own receipt, visible in a block above the finalized head. */
  unfinal(hash: Hex, owner: Address) {
    const n = this.height + 1n
    const at = this.#locator(hash, n)
    this.receipts.set(hash, {
      ...at,
      from: owner,
      status: 'success',
      logs: [],
    } as unknown as Receipt)
  }

  // LogSource: the reads of server/chain/live.ts.
  chainId = async () => deployment.chainId
  head = async () => this.height
  blockHash = async (n: bigint) => this.hash(n)
  receipt = async (hash: Hex) => this.receipts.get(hash) ?? null
  logs = async (first: bigint, last: bigint) =>
    [...this.receipts.values()]
      .filter((r) => r.blockNumber >= first && r.blockNumber <= last)
      .filter((r) => r.blockNumber <= this.height)
      .sort((a, b) =>
        a.blockNumber === b.blockNumber
          ? a.transactionIndex - b.transactionIndex
          : a.blockNumber < b.blockNumber
            ? -1
            : 1,
      )
      .flatMap((r) => r.logs)
  count = async () => 0
  transaction = async (): Promise<Hex> => {
    throw new Error('unexpected dense scan')
  }
}

/** What the preflight check answers at a bind (sponsor float, route and simulation). */
export interface Capacity {
  sponsorUnits: FeeUnits
  routeCapacityUnits: FeeUnits
  issuerGasReady: boolean
  simulationPassed: boolean

  /** Seconds the observation is behind the host clock. */
  age: number

  /** The observed block; the quote block when absent. */
  blockNumber?: bigint
}

export const healthy = (): Capacity => ({
  sponsorUnits: feeUnits(1_000n),
  routeCapacityUnits: feeUnits(1_000n),
  issuerGasReady: true,
  simulationPassed: true,
  age: 0,
})

/** An HTTP answer: status and JSON body. */
export interface Answer {
  status: number
  body: Record<string, any>
}

export interface Prepared {
  id: string
  kind: 'transfer' | 'redemption'
  quoteId: string
  review: Review

  /** The wallet's signed handoff of the review. */
  raw: Hex
  sign(tx?: TxEnvelopeTempo.TxEnvelopeTempo, key?: Hex): Hex
  bind(raw?: Hex, quoteId?: string): Promise<Answer>
}

export interface WorldOptions {

  /** Rewrites every statement as it is sent: the SQL mutants. */
  rewrite?: ((sql: string) => string) | undefined
  perWalletDay?: bigint | undefined
}

/** One statement as it was sent (its text before any rewrite). */
export interface Sent {
  tx: string
  actor: string
  sql: string
}

export class World {
  readonly sim: Simulator
  readonly runtime: Runtime
  readonly cluster: Cluster
  readonly database: string
  readonly chain: ScriptedChain
  readonly d = deployment

  /** The service host's wall clock runs this many milliseconds ahead of virtual time. */
  skew = 0
  capacity: Capacity = healthy()

  /** Awaited by every bind's preflight (not a prepare's): a barrier between contenders. */
  gate: (() => Promise<void>) | undefined

  /** Awaited after every statement the service sends through `db`: a scheduled hold. */
  hold: ((sql: string) => Promise<void>) | undefined

  /** Loses the commit acknowledgement of the next transaction that records an absence proof. */
  loseAck = false

  /** Statements in send order, across every process. */
  readonly trace: Sent[] = []

  /** Every broadcast send: the hash, its actor and the virtual time. */
  readonly sends: { hash: Hex; actor: string; at: number }[] = []
  readonly reviews = new Map<string, Review>()
  readonly host: Runtime
  readonly options: WorldOptions

  /** Processes booted so far. */
  incarnation = 0
  storage!: SimulatedStorage

  /** Statements sent by processes that died. */
  #past = 0
  app!: ReturnType<typeof application>
  writer!: ReturnType<typeof outbox>
  scanPage!: ReturnType<typeof scanner>
  readonly #lose = new Set<string>()
  #onSend: ((info: StatementInfo) => void) | undefined
  #kill = false
  #died: (() => void) | undefined

  /** The database: the current process's storage, with `hold` after each statement. */
  readonly db: Database = {
    transaction: (work) =>
      this.storage.db.transaction((tx) =>
        work({
          exec: (sql) => tx.exec(sql),
          query: async (sql, args) => {
            const result = await tx.query(sql, args)
            await this.hold?.(sql)
            return result
          },
        } as Sql),
      ),
  }

  constructor(sim: Simulator, cluster: Cluster, database: string, options: WorldOptions = {}) {
    this.sim = sim
    this.cluster = cluster
    this.database = database
    this.options = options
    this.runtime = virtualRuntime(sim)
    const clock = {
      now: () => this.runtime.clock.now() + this.skew,
      monotonic: () => this.runtime.clock.monotonic(),
    }
    this.host = { ...this.runtime, clock }
    this.chain = new ScriptedChain(this.seconds())
    sim.inject = () =>
      this.#kill
        ? {
            label: `crash p${this.incarnation}`,
            run: async () => {
              this.#kill = false
              await this.storage.kill()
              this.#died?.()
            },
          }
        : undefined
    this.#boot()
  }

  /** The host clock, in Unix seconds. */
  seconds() {
    return Math.floor(this.host.clock.now() / 1000)
  }

  /** The UTC day of the database clock (virtual time). */
  get day() {
    return Math.floor((defaultEpoch + this.sim.now) / 86_400_000)
  }

  /** Statements sent by every process so far. */
  get statements() {
    return this.#past + this.storage.statements
  }

  #boot() {
    if (this.storage) this.#past += this.storage.statements

    this.incarnation++
    this.storage = new SimulatedStorage(this.sim, this.cluster, this.database, {
      label: `p${this.incarnation}.`,
      ...(this.options.rewrite && { rewrite: this.options.rewrite }),
      faults: {
        send: (info) => {
          this.trace.push({ tx: info.tx, actor: info.actor, sql: info.sql })

          if (this.loseAck && info.sql.includes('INSERT INTO absent_attempts')) {
            this.loseAck = false
            this.#lose.add(info.tx)
          }

          this.#onSend?.(info)
          return undefined
        },
        commitAck: (info) => this.#lose.delete(info.tx),
      },
    })
    const chain = this.chain
    const host = this.host
    const { ops, sponsored } = sponsoredService(
      this.db,
      this.d,
      { ...policy, perWalletDay: feeUnits(this.options.perWalletDay ?? policy.perWalletDay) },
      sponsorKey,
      {
        quote: async (op) => ({
          gas: policy.gasLimit,
          maxFeePerGas: policy.feePerGasLimit,
          maxPriorityFeePerGas: 1n,
          nonce: Number(chain.nonce(op.owner, chain.quoteBlock)),
          observedAt: this.seconds(),
          routing: {
            blockNumber: chain.quoteBlock,
            blockHash: chain.hash(chain.quoteBlock),
            receiver: op.kind === 'transfer' ? op.recipient : this.d.controller,
            authorized: true,
            blockedReason: 0,
          },
        }),
        preflight: async (r, _payer, pin) => {
          this.reviews.set(r.id, r)

          // A prepare pins the quote's block: the snapshot must agree with it exactly.
          if (pin)
            return {
              ...healthy(),
              blockNumber: pin.blockNumber,
              blockHash: pin.blockHash,
              observedAt: this.seconds(),
            }

          await this.gate?.()
          const c = this.capacity
          const blockNumber = c.blockNumber ?? chain.quoteBlock
          return {
            ...c,
            blockNumber,
            blockHash: chain.hash(blockNumber),
            observedAt: this.seconds() - c.age,
          }
        },
      },
      async () => {
        throw new Error('unexpected deposit')
      },
      host,
      () => new Date(host.clock.now()),
    )
    this.app = application(
      this.db,
      this.d,
      ops,
      async () => 0n,
      { ...policy, credential: 'x'.repeat(32), runtime: host },
      sponsored,
      undefined,
      undefined,
      new Diagnostics(() => {}, host),
    )
    this.writer = outbox(this.db, this.d, chain, {}, () => this.runtime.entropy.uuid())
    this.scanPage = scanner(this.db, this.d, chain, this.writer.reconcile)
  }

  /**
   * Runs `work` as the actor `name` in the current process, which dies just after sending that
   * actor's `at`-th statement (at the next scheduler step) if it gets that far; a fresh process
   * then boots on the same database. Resolves with the outcome, or `crashed`.
   */
  async crashDuring<T>(
    name: string,
    at: number | undefined,
    work: () => Promise<T>,
  ): Promise<{ crashed: true } | { crashed: false; value?: T; error?: unknown }> {
    let sent = 0
    const died = new Promise<void>((resolve) => (this.#died = resolve))
    this.#onSend = (info) => {
      if (at !== undefined && info.actor === name && ++sent === at) this.#kill = true
    }

    try {
      const done = this.sim.spawn(name, work).then(
        (value) => ({ crashed: false as const, value }),
        (error: unknown) => ({ crashed: false as const, error }),
      )
      const outcome = await Promise.race([done, died.then(() => ({ crashed: true as const }))])

      if (outcome.crashed) this.#boot()

      return outcome
    } finally {
      this.#onSend = undefined
      this.#died = undefined
    }
  }

  /** One SQL read or write of the scenario itself (setup and inspection). */
  async query<R = Record<string, any>>(sql: string, args: unknown[] = []): Promise<R[]> {
    return (await this.storage.db.transaction((tx) => tx.query(sql, args))).rows as R[]
  }

  /** Several statements of the scenario in one transaction; the last one's rows. */
  async batch<R = Record<string, any>>(statements: [string, unknown[]?][]): Promise<R[]> {
    return this.storage.db.transaction(async (tx) => {
      let rows: R[] = []

      for (const [sql, args] of statements) rows = (await tx.query(sql, args)).rows as R[]

      return rows
    })
  }

  /** One pass of the broadcast worker, whose network records every send and mines nothing. */
  broadcast() {
    return broadcastDue({
      ...this.writer,
      network: {
        chainId: this.d.chainId,
        lookup: async () => 'absent',
        send: async (bytes) => {
          this.sends.push({ hash: keccak256(bytes), actor: this.sim.actor(), at: this.sim.now })
          return null
        },
      },
    })
  }

  /** Scanner pages until the cursor reaches the head. */
  async scan() {
    while (await this.scanPage());
  }

  poll() {
    return this.writer.pollStalled()
  }

  /** The admission and readiness checks of a restart (server/main/protected.ts). */
  async health() {
    const block = this.chain.history.block
    const pin = { block, head: async () => block(this.chain.height) }
    await checkWorkers(this.db, this.d, pin, 'admission')
    await checkWorkers(this.db, this.d, pin, 'readiness')
  }

  /** A wallet with a registered passkey and a session on the host clock. */
  async wallet(name: string): Promise<SimWallet> {
    const bytes = this.runtime.entropy.bytes(32)
    const scalar = (BigInt(toHex(bytes)) % (p256Order - 1n)) + 1n
    const key = hashAt(scalar)
    const pub = P256.getPublicKey({ privateKey: key })
    const owner = Ox.fromPublicKey(pub).toLowerCase() as Address
    await this.query('INSERT INTO credentials VALUES($1,$2,$3,$4,0)', [
      owner,
      PublicKey.toHex(pub, { includePrefix: false }),
      policy.rpId,
      owner,
    ])
    const w = new SimWallet(this, name, owner, key)
    await w.login()
    return w
  }
}

export class SimWallet {
  readonly world: World
  readonly name: string
  readonly owner: Address
  readonly key: Hex
  cookie = ''

  constructor(world: World, name: string, owner: Address, key: Hex) {
    this.world = world
    this.name = name
    this.owner = owner
    this.key = key
  }

  /** A fresh session issued on the host clock (sessions last eight hours). */
  async login() {
    const w = this.world
    this.cookie = await w.storage.db.transaction(
      async (tx) =>
        (await issueSession(tx, w.runtime.entropy, new Date(w.host.clock.now()), this.owner)).value,
    )
  }

  #headers(): Record<string, string> {
    return {
      Origin: policy.origin,
      Cookie: '__Host-demousd-wallet=' + this.cookie,
      'X-Expected-Wallet': this.owner,
    }
  }

  async #answer(res: Response): Promise<Answer> {
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : {} }
  }

  async post(path: string, body: object): Promise<Answer> {
    const res = await this.world.app.request(path, {
      method: 'POST',
      headers: {
        ...this.#headers(),
        'Content-Type': 'application/json',
        'Idempotency-Key': this.world.runtime.entropy.uuid(),
      },
      body: JSON.stringify(body),
    })
    return this.#answer(res)
  }

  async get(path: string): Promise<Answer> {
    return this.#answer(await this.world.app.request(path, { headers: this.#headers() }))
  }

  /** Requests a payment; the review is open for signing for 60 s of the host clock. */
  request(kind: 'transfer' | 'redemption') {
    return kind === 'transfer'
      ? this.post('/api/transfers', { amount: '1', recipient })
      : this.post('/api/redemptions', { amount: '1', alias: 'fake:checking' })
  }

  /** Requests a payment that must be prepared, and signs its review. */
  async prepare(kind: 'transfer' | 'redemption' = 'transfer'): Promise<Prepared> {
    const res = await this.request(kind)

    if (res.status !== 200)
      throw new Error(`${this.name}: prepare answered ${res.status} ${JSON.stringify(res.body)}`)

    const { id, quote } = res.body
    const review = this.world.reviews.get(id)

    if (!review) throw new Error(`${this.name}: no review for ${id}`)

    const tx = unsigned(review)
    const sign = (input = tx, signer = this.key) =>
      TxEnvelopeTempo.serialize(input, {
        format: 'feePayer',
        sender: this.owner,
        signature: assertion(input, signer),
      })
    const raw = sign()
    const bind = (signed: Hex = raw, quoteId: string = quote.quoteId) =>
      this.post(`/api/operations/${id}/signature`, { signedTransaction: signed, quoteId })
    return { id, kind, quoteId: quote.quoteId, review, raw, sign, bind }
  }
}

export interface Seeded {
  sim: Simulator
  world: World
  close(): Promise<void>
}

/** A simulator and a world on a fresh database cloned from the cluster's template. */
export async function seededWorld(
  cluster: Cluster,
  seed: bigint,
  options: WorldOptions & { log?: EventLog | undefined } = {},
): Promise<Seeded> {
  const database = await cluster.create()
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const world = new World(sim, cluster, database, options)
  return {
    sim,
    world,
    async close() {
      await world.storage.close()
      await cluster.drop(database)
    },
  }
}
