// Deterministic simulated Tempo chain behind a viem `custom` transport
// (decision 2 and S4). Nothing happens on its own: blocks, mempool inclusion, finality and every
// RPC answer happen only inside `tick()`, at the virtual times the supplied clock reaches. All
// choices (latency, faults, reordering) come from the supplied uint32 random source, so the same
// clock steps, seed and requests give the same history and the same answers.
import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  bytesToHex,
  concat,
  createPublicClient,
  custom,
  decodeAbiParameters,
  decodeFunctionData,
  deploylessCallViaBytecodeBytecode,
  encodeFunctionResult,
  hexToBytes,
  keccak256,
  multicall3Abi,
  stringToHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import type { Clock } from '../../shared/runtime/index.ts'
import {
  Revert,
  World,
  codeAt,
  encodeEvent,
  execute,
  feeUnits,
  gasUsed,
  key,
  same,
  type Draft,
  type Frame,
  type Network,
  type Pool,
} from './model.ts'

export interface Faults {
  /** Probability that a request fails: half never reach the node, half lose the answer. */
  rpcError: number
  /** Probability that an answer is slowed by up to `slowMs` of virtual time. */
  slow: number
  slowMs: number
  /** Probability that an admitted transaction is silently dropped from the mempool. */
  drop: number
  /** Probability that an admitted transaction is dropped before any block can include it. */
  lose: number
  /** Probability that a submission reaches the mempool a second time later (gossip). */
  duplicate: number
  /** Probability that a block takes eligible mempool transactions in shuffled order. */
  reorder: number
  /** Probability that eth_sendRawTransactionSync times out whether or not the tx is included. */
  ambiguousSync: number
  /** Probability that a Sync resubmission of an included tx re-delivers its stored receipt. */
  redeliver: number
  /** Probability that finality does not advance at a block. */
  finalityStall: number
  /** The node does not implement eth_sendRawTransactionSync (method not found). */
  syncUnsupported: boolean
  /** Probability per block of reorganizing unfinalized blocks above `finalized`. */
  reorg: number
  /** Probability per block of spiking `baseFeePerGas` (2x-5x normal). */
  baseFeeSpike: number
  /** Probability that a read RPC is served by a lagging secondary node. */
  staleRead: number
  /** Maximum block lag of a stale secondary RPC read (when `staleRead > 0`). */
  staleLag: number
}

export const noFaults: Faults = {
  rpcError: 0,
  slow: 0,
  slowMs: 0,
  drop: 0,
  lose: 0,
  duplicate: 0,
  reorder: 0,
  ambiguousSync: 0,
  redeliver: 0,
  finalityStall: 0,
  syncUnsupported: false,
  reorg: 0,
  baseFeeSpike: 0,
  staleRead: 0,
  staleLag: 2,
}

export interface Timing {
  /** Virtual milliseconds between blocks; Moderato produces one about every 550 ms. */
  blockMs: number
  blockJitterMs: number
  /** Blocks between latest and finalized. Moderato reports finalized = latest. */
  finalityLag: number
  /** Minimum time a transaction waits in the mempool before a block may include it. */
  inclusionDelayMs: number
  /** One-way request and answer latency, drawn uniformly per direction. */
  latencyMs: readonly [number, number]
  baseFeePerGas: bigint
  priorityFeePerGas: bigint
  maxTransactionsPerBlock: number
  /** Maximum inclusive eth_getLogs block span (Moderato: 100000). */
  logRange: bigint
  /** eth_sendRawTransactionSync wait when the request omits one. */
  syncTimeoutMs: number
}

export const moderatoTiming: Timing = {
  blockMs: 550,
  blockJitterMs: 0,
  finalityLag: 0,
  inclusionDelayMs: 0,
  latencyMs: [0, 0],
  baseFeePerGas: 600_000_000n,
  priorityFeePerGas: 1n,
  maxTransactionsPerBlock: 64,
  logRange: 100_000n,
  syncTimeoutMs: 2_000,
}

/** Deliberately broken chains, used only to show that each property can fail. */
export type Mutant =
  | 'duplicate-reexecutes'
  | 'mint-skips-supply'
  | 'revert-keeps-nonce'
  | 'early-receipt'
  | 'finality-rollback'
  | 'logs-drop-last-block'
  | 'ambient-state'

export interface ChainConfig {
  network: Network
  clock: Clock
  /** Uniform uint32 source; the only source of choices in the chain. */
  random: () => number
  /** First simulated height. Lower heights are an empty, final prehistory. */
  genesis: bigint
  alloc?: readonly { token: Address; owner: Address; units: bigint }[]
  nonces?: readonly { account: Address; nonceKey: bigint; nonce: bigint }[]
  pools?: readonly Pool[]
  minted?: readonly Hex[]
  timing?: Partial<Timing> | undefined
  faults?: Partial<Faults> | undefined
  mutant?: Mutant | undefined
}

/** JSON-RPC failure as an EIP-1193 provider reports it (viem maps the code). */
export class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Hex,
  ) {
    super(message)
  }
}

export interface Envelope {
  raw: Hex
  hash: Hex
  tx: TxEnvelopeTempo.TxEnvelopeTempo
  from: Address
  payer: Address
  feeToken: Address
  sponsored: boolean
  signature: string
  nonceKey: bigint
  nonce: bigint
  gas: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  validBefore?: number | undefined
  validAfter?: number | undefined
  calls: readonly {
    to?: Address | null | undefined
    data?: Hex | null | undefined
    value?: bigint | null | undefined
  }[]
}

export interface Log extends Draft {
  logIndex: number
}

export interface Included {
  env: Envelope
  block: Block
  index: number
  status: 'success' | 'reverted'
  gasUsed: bigint
  cumulativeGasUsed: bigint
  effectiveGasPrice: bigint
  fee: bigint
  logs: Log[]
  bloom: Hex
}

export interface Block {
  number: bigint
  hash: Hex
  parentHash: Hex
  timestampMs: number
  miner: Address
  baseFee: bigint
  gasUsed: bigint
  txs: Included[]
  world: World
  bloom: Hex
  stateRoot: Hex
}

interface Request {
  id: number
  method: string
  params: readonly unknown[]
  sentAt: number
  down: number
  resolve(value: unknown): void
  reject(error: unknown): void
}

interface Waiter {
  req: Request
  lost: boolean
  ambiguous: boolean
  done: boolean
}

export interface Entry {
  seq: number
  env: Envelope
  arrivedAt: number
  eligibleAt: number
  dropAt?: number
  replay: boolean
  waiters: Waiter[]
}

type Outcome = { result: unknown } | { error: RpcFailure }

type Event = { at: number; seq: number } & (
  | { kind: 'block' }
  | { kind: 'arrive'; req: Request; lost: boolean }
  | { kind: 'deliver'; req: Request; outcome: Outcome }
  | { kind: 'sync-timeout'; waiter: Waiter; hash: Hex; timeoutMs: number }
  | { kind: 'gossip'; raw: Hex }
)

type Unsequenced<E = Event> = E extends unknown ? Omit<E, 'seq'> : never

export interface Transcript {
  id: number
  method: string
  sentAt: number
  at: number
  outcome: unknown
}

const q = (n: bigint | number) => toHex(n)
const lower = (a: string) => a.toLowerCase() as Hex
const emptyTrie = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421'
const emptyUncles = '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347'
const emptyRequests = '0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const lostAnswer = () => new RpcFailure(-32603, 'upstream connection closed before a response')
let ambient = 0 // Shared across instances: read only by the `ambient-state` mutant.

export function bloom(logs: readonly Draft[]): Hex {
  const bits = new Uint8Array(256)
  const add = (value: Hex) => {
    const h = hexToBytes(keccak256(value))

    for (const i of [0, 2, 4]) {
      const bit = ((h[i]! << 8) | h[i + 1]!) & 2047
      bits[255 - (bit >> 3)]! |= 1 << (bit & 7)
    }
  }

  for (const l of logs) {
    add(l.address)

    for (const t of l.topics) add(t)
  }

  return bytesToHex(bits)
}

function orBloom(blooms: readonly Hex[]): Hex {
  const bits = new Uint8Array(256)

  for (const b of blooms) hexToBytes(b).forEach((v, i) => (bits[i]! |= v))

  return bytesToHex(bits)
}

export function decodeEnvelope(raw: Hex, chainId: number): Envelope {
  let tx: TxEnvelopeTempo.TxEnvelopeTempo

  try {
    if (!/^0x76(?:[\da-f]{2})+$/i.test(raw)) throw new Error('prefix')

    tx = TxEnvelopeTempo.deserialize(raw as TxEnvelopeTempo.Serialized)
  } catch {
    throw new RpcFailure(-32602, 'failed to decode signed transaction')
  }

  if (!tx.signature || !tx.from) throw new RpcFailure(-32000, 'invalid sender signature')

  if (tx.keyAuthorization || tx.authorizationList?.length)
    throw new RpcFailure(-32000, 'authorizations are not modelled')

  if (tx.chainId !== chainId) throw new RpcFailure(-32000, 'invalid chain id')

  const from = tx.from

  if (
    !SignatureEnvelope.verify(tx.signature, {
      payload: TxEnvelopeTempo.getSignPayload(tx),
      address: from,
    })
  )
    throw new RpcFailure(-32000, 'invalid sender signature')

  let payer = from

  if (tx.feePayerSignature) {
    try {
      payer = Secp256k1.recoverAddress({
        payload: TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: from }),
        signature: tx.feePayerSignature,
      })
    } catch {
      throw new RpcFailure(-32000, 'invalid fee payer signature')
    }
  }

  return {
    raw: lower(raw),
    hash: keccak256(raw),
    tx,
    from: lower(from),
    payer: lower(payer),
    feeToken: lower(tx.feeToken ?? Addresses.pathUsd),
    sponsored: !!tx.feePayerSignature,
    signature: tx.signature.type,
    nonceKey: tx.nonceKey ?? 0n,
    nonce: BigInt(tx.nonce ?? 0n),
    gas: tx.gas ?? 0n,
    maxFeePerGas: tx.maxFeePerGas ?? 0n,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n,
    validBefore: tx.validBefore === undefined ? undefined : Number(tx.validBefore),
    validAfter: tx.validAfter === undefined ? undefined : Number(tx.validAfter),
    calls: tx.calls,
  }
}

function signatureJson(sig: NonNullable<TxEnvelopeTempo.TxEnvelopeTempo['signature']>) {
  const rpc = SignatureEnvelope.toRpc(sig) as Record<string, unknown>
  return sig.type === 'secp256k1' ? { type: 'secp256k1', ...rpc, v: rpc.yParity } : rpc
}

export function simulatedChain(config: ChainConfig) {
  const net = config.network
  const clock = config.clock
  const random = config.random
  const timing: Timing = { ...moderatoTiming, ...config.timing }
  let faults: Faults = { ...noFaults, ...config.faults }
  const mutant = config.mutant
  const chance = (p: number) => p > 0 && random() / 2 ** 32 < p
  const between = (lo: number, hi: number) => (hi > lo ? lo + (random() % (hi - lo + 1)) : lo)
  const salt = keccak256(
    concat([toHex(random(), { size: 4 }), toHex(mutant === 'ambient-state' ? ++ambient : 0)]),
  )

  // ------------------------------------------------------------ genesis
  const first = new World()

  for (const a of config.alloc ?? []) {
    first.setBalance(a.token, a.owner, first.balance(a.token, a.owner) + a.units)
    first.setSupply(a.token, first.totalSupply(a.token) + a.units)
  }

  for (const n of config.nonces ?? []) first.setNonce(n.account, n.nonceKey, n.nonce)

  for (const p of config.pools ?? []) first.pools.set(key(p.user, p.validator), { ...p })

  for (const ref of config.minted ?? []) first.markMinted(ref)

  first.admin = net.controller.admin
  first.issuer = net.controller.issuer
  const startMs = clock.now()
  const blocks: Block[] = []
  const byHash = new Map<string, Block>()
  const included = new Map<string, Included>()
  const mempool = new Map<string, Entry>()
  const transcript: Transcript[] = []
  const queue: Event[] = []
  const holds: { receiver: Address; held: boolean }[] = []
  const senders: { sender: Address; blocked: boolean }[] = []
  let seq = 0,
    requests = 0,
    outstanding = 0,
    finalized = config.genesis,
    forkEpoch = 0,
    pinnedBaseFee: bigint | null = null,
    currentBaseFee = timing.baseFeePerGas

  const minerAt = (n: bigint) =>
    net.validators.length
      ? net.validators[Number(n % BigInt(net.validators.length))]!.address
      : zeroAddress
  const prehash = (n: bigint) =>
    keccak256(concat([salt, stringToHex('pre'), toHex(n, { size: 32 })]))

  function prehistory(n: bigint): Block {
    const b: Block = {
      number: n,
      hash: prehash(n),
      parentHash: n > 0n ? prehash(n - 1n) : zeroHash,
      timestampMs: startMs - Number(config.genesis - n) * timing.blockMs,
      miner: minerAt(n),
      baseFee: timing.baseFeePerGas,
      gasUsed: 0n,
      txs: [],
      world: first,
      bloom: bloom([]),
      stateRoot: keccak256(concat([salt, toHex(0, { size: 32 })])),
    }
    byHash.set(b.hash, b)
    return b
  }

  function schedule(e: Unsequenced) {
    const event = { ...e, seq: seq++ } as Event
    let lo = 0,
      hi = queue.length

    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const m = queue[mid]!

      if (m.at < event.at || (m.at === event.at && m.seq < event.seq)) lo = mid + 1
      else hi = mid
    }

    queue.splice(lo, 0, event)
  }

  const latest = () => blocks.at(-1)!
  const sec = (b: Block) => BigInt(Math.floor(b.timestampMs / 1000))

  function blockAt(n: bigint): Block | undefined {
    if (n < 0n) return undefined

    if (n < config.genesis) return prehistory(n)

    return blocks[Number(n - config.genesis)]
  }

  function finalizedHeight(cap?: bigint) {
    if (mutant === 'finality-rollback') {
      const n = latest().number - BigInt(random() % 4)
      return n < config.genesis ? config.genesis : n
    }

    if (cap !== undefined && finalized > cap) return cap

    return finalized
  }

  function viewHead(cap?: bigint) {
    const head = latest().number
    return cap !== undefined && cap < head ? cap : head
  }

  function height(tag: unknown, fallback = 'latest', cap?: bigint): bigint {
    const t = (tag ?? fallback) as string

    if (t === 'latest' || t === 'pending') return viewHead(cap)

    if (t === 'finalized' || t === 'safe') return finalizedHeight(cap)

    if (t === 'earliest') return 0n

    if (typeof t === 'string' && /^0x[\da-f]+$/i.test(t)) return BigInt(t)

    if (typeof t === 'object' && t && 'blockHash' in t) {
      const b = byHash.get(String((t as { blockHash: string }).blockHash).toLowerCase())

      if (!b || (cap !== undefined && b.number > cap))
        throw new RpcFailure(-32001, 'block not found')

      return b.number
    }

    throw new RpcFailure(-32602, `invalid block tag ${String(t)}`)
  }

  function worldAt(tag: unknown, cap?: bigint) {
    const n = height(tag, 'latest', cap)

    if (n > viewHead(cap)) throw new RpcFailure(-32000, 'header not found')

    return blockAt(n)!.world
  }

  // ------------------------------------------------------------ execution

  function adopt(target: World, source: World) {
    target.balances = source.balances
    target.supply = source.supply
    target.allowances = source.allowances
    target.nonces = source.nonces
    target.minted = source.minted
    target.redeemed = source.redeemed
    target.pools = source.pools
    target.held = source.held
    target.blocked = source.blocked
    target.admin = source.admin
    target.issuer = source.issuer
  }

  function validatorToken(miner: Address) {
    return net.validators.find((v) => same(v.address, miner))?.token
  }

  type Head = { ts: bigint; baseFee: bigint; miner: Address }

  function includable(world: World, e: Entry, block: Head) {
    const env = e.env

    if (env.validBefore !== undefined && BigInt(env.validBefore) <= block.ts) return 'evict'

    if (env.validAfter !== undefined && BigInt(env.validAfter) > block.ts) return 'wait'

    const n = world.nonce(env.from, env.nonceKey)

    if (!e.replay && env.nonce < n) return 'evict'

    if (!e.replay && env.nonce > n) return 'wait'

    if (env.maxFeePerGas < block.baseFee) return 'wait'

    const ceiling = feeUnits(env.gas, env.maxFeePerGas)

    if (world.balance(env.feeToken, env.payer) < ceiling) return 'evict'

    const v = validatorToken(block.miner)
    const pool = v && !same(v, env.feeToken) ? world.pool(env.feeToken, v) : undefined

    if (v && !same(v, env.feeToken) && (!pool || pool.reserveValidator < ceiling)) return 'evict'

    return 'apply'
  }

  function apply(world: World, e: Entry, block: { baseFee: bigint; miner: Address }) {
    const env = e.env
    const price =
      env.maxFeePerGas < block.baseFee + env.maxPriorityFeePerGas
        ? env.maxFeePerGas
        : block.baseFee + env.maxPriorityFeePerGas
    const ceiling = feeUnits(env.gas, env.maxFeePerGas)
    // Tempo debits the maximum fee before execution and refunds the unused part after.
    world.setBalance(env.feeToken, env.payer, world.balance(env.feeToken, env.payer) - ceiling)
    world.track()
    const logs: Draft[] = []
    const n = world.nonce(env.from, env.nonceKey)

    if (!e.replay) world.setNonce(env.from, env.nonceKey, n + 1n)

    if (env.nonceKey !== 0n)
      logs.push({
        address: lower(Addresses.nonceManager),
        ...encodeEvent(Abis.nonce, 'NonceIncremented', {
          account: env.from,
          nonceKey: env.nonceKey,
          newNonce: n + 1n,
        }),
      })

    const exec = world.fork()
    // The duplicate mutant re-executes only replays; every other mutant applies throughout.
    const broken = mutant === 'duplicate-reexecutes' && !e.replay ? undefined : mutant
    const frame: Frame = { net, world: exec, logs: [], mutant: broken }
    let status: 'success' | 'reverted' = 'success'

    try {
      for (const c of env.calls) execute(frame, env.from, c.to, c.data ?? '0x')
    } catch (error) {
      if (!(error instanceof Revert)) throw error

      status = 'reverted'
    }

    let used = gasUsed(env.signature, env.calls, (status === 'success' ? exec : world).newSlots())

    if (used > env.gas) {
      status = 'reverted'
      used = env.gas
    }

    if (status === 'success') {
      adopt(world, exec)
      logs.push(...frame.logs)
    } else if (mutant === 'revert-keeps-nonce') world.setNonce(env.from, env.nonceKey, n)

    world.journal = null
    const fee = feeUnits(used, price)
    const refund = ceiling - fee
    world.setBalance(env.feeToken, env.payer, world.balance(env.feeToken, env.payer) + refund)
    const manager = lower(Addresses.feeManager)
    world.setBalance(env.feeToken, manager, world.balance(env.feeToken, manager) + fee)
    logs.push({
      address: env.feeToken,
      ...encodeEvent(Abis.tip20, 'Transfer', { from: env.payer, to: manager, amount: fee }),
    })
    // Fee AMM bookkeeping: reserves stay inside the fee manager's balances.
    const v = validatorToken(block.miner)
    const pool = v && !same(v, env.feeToken) ? world.pool(env.feeToken, v) : undefined

    if (pool) {
      pool.reserveUser += fee
      pool.reserveValidator -= (fee * 9970n) / 10000n
    }

    return { status, used, price, fee, logs }
  }

  // ------------------------------------------------------------ blocks

  /** Pops up to `depth` unfinalized blocks above `finalized` and re-queues their txs. */
  function reorganize(depth: number, at: number): number {
    const unfinalized = Number(latest().number - finalized)
    const count = Math.min(Math.max(0, depth), unfinalized, blocks.length - 1)

    if (count <= 0) return 0

    forkEpoch++
    const removed = blocks.splice(blocks.length - count, count)

    for (const old of removed) {
      byHash.delete(old.hash)

      for (const tx of old.txs) {
        included.delete(tx.env.hash)

        if (!mempool.has(tx.env.hash)) {
          mempool.set(tx.env.hash, {
            seq: seq++,
            env: tx.env,
            arrivedAt: at,
            eligibleAt: at,
            replay: false,
            waiters: [],
          })
        }
      }
    }

    return count
  }

  function nextBaseFee(): bigint {
    if (pinnedBaseFee !== null) return pinnedBaseFee

    if (chance(faults.baseFeeSpike)) return timing.baseFeePerGas * BigInt(2 + (random() % 4))

    return timing.baseFeePerGas
  }

  function produce(at: number) {
    if (blocks.length > 1 && latest().number > finalized && chance(faults.reorg)) {
      const lag = Math.max(1, timing.finalityLag)
      const maxDepth = Math.min(lag, Number(latest().number - finalized))
      reorganize(between(1, maxDepth), at)
    }

    const parent = blocks.at(-1)
    const number = parent ? parent.number + 1n : config.genesis
    const miner = minerAt(number)
    const ts = BigInt(Math.floor(at / 1000))
    currentBaseFee = nextBaseFee()
    const head = { ts, baseFee: currentBaseFee, miner }

    for (const e of mempool.values())
      if (e.dropAt !== undefined && e.dropAt <= at) mempool.delete(e.env.hash)

    const order = [...mempool.values()].filter((e) => e.eligibleAt <= at)

    if (chance(faults.reorder))
      for (let i = order.length - 1; i > 0; i--) {
        const j = random() % (i + 1)
        ;[order[i], order[j]] = [order[j]!, order[i]!]
      }

    let world = parent ? parent.world : first

    if (holds.length) {
      world = world.fork()

      for (const h of holds.splice(0))
        if (h.held) world.held.add(key(h.receiver))
        else world.held.delete(key(h.receiver))
    }

    if (senders.length) {
      world = world.fork()

      for (const s of senders.splice(0))
        if (s.blocked) world.blocked.add(key(s.sender))
        else world.blocked.delete(key(s.sender))
    }

    const applied: { e: Entry; r: ReturnType<typeof apply> }[] = []

    for (const e of order) {
      if (applied.length >= timing.maxTransactionsPerBlock) break

      const verdict = includable(world, e, head)

      if (verdict === 'wait') continue

      mempool.delete(e.env.hash)

      if (verdict === 'evict') continue

      if (world === parent?.world) world = world.fork()

      applied.push({ e, r: apply(world, e, head) })
    }

    const parentHash = parent ? parent.hash : prehash(number - 1n)
    const hashes = applied.map((a) => a.e.env.hash)
    const forkSalt = forkEpoch > 0 ? [toHex(forkEpoch, { size: 4 })] : []
    const hash = keccak256(
      concat([
        salt,
        toHex(number, { size: 32 }),
        parentHash,
        toHex(at, { size: 8 }),
        ...forkSalt,
        ...hashes,
      ]),
    )
    const block: Block = {
      number,
      hash,
      parentHash,
      timestampMs: at,
      miner,
      baseFee: currentBaseFee,
      gasUsed: 0n,
      txs: [],
      world,
      bloom: '0x',
      stateRoot: keccak256(
        concat([parent?.stateRoot ?? salt, hashes.length ? keccak256(concat(hashes)) : emptyTrie]),
      ),
    }
    let logIndex = 0,
      cumulative = 0n

    for (const [index, { e, r }] of applied.entries()) {
      cumulative += r.used
      const logs = r.logs.map((l) => ({ ...l, logIndex: logIndex++ }))
      const inc: Included = {
        env: e.env,
        block,
        index,
        status: r.status,
        gasUsed: r.used,
        cumulativeGasUsed: cumulative,
        effectiveGasPrice: r.price,
        fee: r.fee,
        logs,
        bloom: bloom(logs),
      }
      block.txs.push(inc)
      included.set(e.env.hash, inc)
    }

    block.gasUsed = cumulative
    block.bloom = orBloom(block.txs.map((t) => t.bloom))
    blocks.push(block)
    byHash.set(block.hash, block)

    if (!chance(faults.finalityStall)) {
      const target = number - BigInt(timing.finalityLag)
      finalized = target > finalized ? target : finalized
    }

    for (const { e } of applied)
      for (const w of e.waiters) {
        if (w.done || w.ambiguous) continue

        w.done = true
        const receipt = receiptJson(included.get(e.env.hash)!)
        respond(w.req, at, w.lost ? { error: lostAnswer() } : { result: receipt })
      }

    schedule({ kind: 'block', at: at + timing.blockMs + between(0, timing.blockJitterMs) })
  }

  // ------------------------------------------------------------ mempool

  function admit(raw: Hex, at: number, replayable: boolean) {
    const env = decodeEnvelope(raw, net.chainId)
    const known = included.get(env.hash)
    const pending = mempool.get(env.hash)

    if (pending) return { state: 'pending' as const, entry: pending, env }

    const replay = !!known && mutant === 'duplicate-reexecutes' && replayable

    if (known && !replay) return { state: 'included' as const, env }

    const head = latest()
    const world = head.world
    const next = world.nonce(env.from, env.nonceKey)

    if (!replay && env.nonce < next)
      throw new RpcFailure(-32000, `nonce too low: next nonce ${next}, tx nonce ${env.nonce}`)

    if (env.validBefore !== undefined && BigInt(env.validBefore) <= sec(head))
      throw new RpcFailure(-32000, 'transaction expired')

    if (env.maxFeePerGas < currentBaseFee)
      throw new RpcFailure(-32000, 'max fee per gas less than block base fee')

    if (world.balance(env.feeToken, env.payer) < feeUnits(env.gas, env.maxFeePerGas))
      throw new RpcFailure(-32003, 'insufficient funds for gas * price + value')

    for (const other of mempool.values())
      if (
        same(other.env.from, env.from) &&
        other.env.nonceKey === env.nonceKey &&
        other.env.nonce === env.nonce
      )
        throw new RpcFailure(-32000, 'replacement transaction underpriced')

    const entry: Entry = {
      seq: seq++,
      env,
      arrivedAt: at,
      eligibleAt: at + timing.inclusionDelayMs,
      replay,
      waiters: [],
    }

    if (chance(faults.drop))
      entry.dropAt = at + between(0, timing.inclusionDelayMs + timing.blockMs)

    if (chance(faults.lose)) entry.dropAt = at

    if (chance(faults.duplicate))
      schedule({ kind: 'gossip', at: at + between(0, 4 * timing.blockMs), raw: env.raw })

    mempool.set(env.hash, entry)
    return { state: 'admitted' as const, entry, env }
  }

  // ------------------------------------------------------------ JSON shapes (recorded Moderato)

  function logJson(l: Log, inc: Included) {
    return {
      address: lower(l.address),
      topics: [...l.topics],
      data: l.data,
      blockHash: inc.block.hash,
      blockNumber: q(inc.block.number),
      blockTimestamp: q(sec(inc.block)),
      transactionHash: inc.env.hash,
      transactionIndex: q(inc.index),
      logIndex: q(l.logIndex),
      removed: false,
    }
  }

  function receiptJson(inc: Included) {
    const to = inc.env.calls[0]?.to
    return {
      type: '0x76',
      status: inc.status === 'success' ? '0x1' : '0x0',
      cumulativeGasUsed: q(inc.cumulativeGasUsed),
      logs: inc.logs.map((l) => logJson(l, inc)),
      logsBloom: inc.bloom,
      transactionHash: inc.env.hash,
      transactionIndex: q(inc.index),
      blockHash: inc.block.hash,
      blockNumber: q(inc.block.number),
      gasUsed: q(inc.gasUsed),
      effectiveGasPrice: q(inc.effectiveGasPrice),
      from: inc.env.from,
      to: to ? lower(to) : null,
      contractAddress: null,
      feeToken: inc.env.feeToken,
      feePayer: inc.env.payer,
    }
  }

  function txJson(env: Envelope, inc?: Included) {
    const t = env.tx
    const fp = t.feePayerSignature
    return {
      type: '0x76',
      chainId: q(t.chainId),
      feeToken: t.feeToken ? lower(t.feeToken) : null,
      maxPriorityFeePerGas: q(env.maxPriorityFeePerGas),
      maxFeePerGas: q(env.maxFeePerGas),
      gas: q(env.gas),
      calls: t.calls.map((c) => ({
        to: c.to ? lower(c.to) : null,
        value: q(c.value ?? 0n),
        input: c.data ?? '0x',
        data: null,
      })),
      accessList: [],
      nonceKey: q(env.nonceKey),
      nonce: q(env.nonce),
      feePayerSignature: fp
        ? {
            r: q(BigInt(fp.r)),
            s: q(BigInt(fp.s)),
            yParity: q(fp.yParity),
            v: q(fp.yParity),
          }
        : null,
      validBefore: env.validBefore === undefined ? null : q(env.validBefore),
      validAfter: env.validAfter === undefined ? null : q(env.validAfter),
      keyAuthorization: null,
      aaAuthorizationList: [],
      signature: signatureJson(t.signature!),
      hash: env.hash,
      blockHash: inc ? inc.block.hash : null,
      blockNumber: inc ? q(inc.block.number) : null,
      transactionIndex: inc ? q(inc.index) : null,
      from: env.from,
      gasPrice: q(inc ? inc.effectiveGasPrice : env.maxFeePerGas),
      blockTimestamp: inc ? q(sec(inc.block)) : null,
    }
  }

  function blockJson(b: Block, full: boolean) {
    const hashes = b.txs.map((t) => t.env.hash)
    return {
      hash: b.hash,
      mainBlockGeneralGasLimit: '0x1c9c380',
      sharedGasLimit: '0x0',
      timestampMillisPart: q(b.timestampMs % 1000),
      parentHash: b.parentHash,
      sha3Uncles: emptyUncles,
      miner: lower(b.miner),
      stateRoot: b.stateRoot,
      transactionsRoot: hashes.length ? keccak256(concat(hashes)) : emptyTrie,
      receiptsRoot: hashes.length ? keccak256(concat(b.txs.map((t) => t.bloom))) : emptyTrie,
      logsBloom: b.bloom,
      difficulty: '0x0',
      number: q(b.number),
      gasLimit: '0x1dcd6500',
      gasUsed: q(b.gasUsed),
      timestamp: q(sec(b)),
      extraData: '0x',
      mixHash: zeroHash,
      nonce: '0x0000000000000000',
      baseFeePerGas: q(b.baseFee),
      withdrawalsRoot: emptyTrie,
      blobGasUsed: '0x0',
      excessBlobGas: '0x0',
      parentBeaconBlockRoot: zeroHash,
      requestsHash: emptyRequests,
      size: q(600 + b.txs.reduce((n, t) => n + (t.env.raw.length - 2) / 2, 0)),
      timestampMillis: q(b.timestampMs),
      uncles: [],
      transactions: full ? b.txs.map((t) => txJson(t.env, t)) : hashes,
      withdrawals: [],
    }
  }

  // ------------------------------------------------------------ calls

  type CallRequest = {
    from?: Address
    to?: Address | null
    data?: Hex
    input?: Hex
    calls?: { to?: Address | null; data?: Hex; input?: Hex }[]
    nonceKey?: Hex
    keyType?: string
  }

  function multicall(frame: Frame, data: Hex): Hex {
    const [, inner] = decodeAbiParameters(
      [{ type: 'bytes' }, { type: 'bytes' }],
      `0x${data.slice(deploylessCallViaBytecodeBytecode.length)}`,
    )
    const call = decodeFunctionData({ abi: multicall3Abi, data: inner })

    if (call.functionName !== 'aggregate3') throw new Revert('0x', 'unsupported multicall')

    const results = call.args[0].map((c) => {
      try {
        return { success: true, returnData: execute(frame, zeroAddress, c.target, c.callData) }
      } catch (error) {
        if (!(error instanceof Revert) || !c.allowFailure) throw error

        return { success: false, returnData: error.data }
      }
    })
    return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results })
  }

  function simulate(req: CallRequest, tag: unknown, estimate: boolean, cap?: bigint) {
    const world = worldAt(tag ?? 'latest', cap).fork()
    world.track()
    const from = req.from ?? zeroAddress
    const calls = (req.calls ?? [{ to: req.to, data: req.data, input: req.input }]).map((c) => ({
      to: c.to,
      data: (c.data ?? c.input ?? '0x') as Hex,
    }))
    const nonceKey = req.nonceKey ? BigInt(req.nonceKey) : 0n

    if (req.calls && world.nonce(from, nonceKey) === 0n) world.setNonce(from, nonceKey, 1n)

    const frame: Frame = { net, world, logs: [], mutant }
    let output: Hex = '0x'

    try {
      for (const c of calls)
        output =
          !c.to && c.data.startsWith(deploylessCallViaBytecodeBytecode)
            ? multicall(frame, c.data)
            : execute(frame, from, c.to, c.data)
    } catch (error) {
      if (error instanceof Revert) throw new RpcFailure(3, 'execution reverted', error.data)

      throw error
    }

    if (!estimate) return output

    return q(gasUsed(req.keyType ?? 'secp256k1', calls, world.newSlots()))
  }

  // ------------------------------------------------------------ logs

  type Filter = {
    fromBlock?: string
    toBlock?: string
    blockHash?: Hex
    address?: Address | Address[]
    topics?: (Hex | Hex[] | null)[]
  }

  function logs(filter: Filter = {}, cap?: bigint) {
    let from: bigint, to: bigint

    if (filter.blockHash) {
      const b = byHash.get(filter.blockHash.toLowerCase())

      if (!b || (cap !== undefined && b.number > cap))
        throw new RpcFailure(-32001, 'block not found')

      from = to = b.number
    } else {
      from = height(filter.fromBlock, 'latest', cap)
      to = height(filter.toBlock, 'latest', cap)
      const head = viewHead(cap)

      if (to > head)
        throw new RpcFailure(
          -32602,
          `block range extends beyond current head block: requested ${to}, head ${head}`,
        )

      if (from > to) throw new RpcFailure(-32602, 'invalid block range params')

      if (to - from >= timing.logRange)
        throw new RpcFailure(-32602, `query exceeds max block range ${timing.logRange}`)
    }

    const addresses = filter.address
      ? (Array.isArray(filter.address) ? filter.address : [filter.address]).map(lower)
      : null
    const topics = filter.topics ?? []
    const matches = (l: Log) =>
      (!addresses || addresses.includes(lower(l.address))) &&
      topics.every((t, i) => {
        if (t === null || t === undefined || (Array.isArray(t) && !t.length)) return true

        const actual = l.topics[i]?.toLowerCase()
        return actual !== undefined && (Array.isArray(t) ? t : [t]).some((x) => lower(x) === actual)
      })
    const out = []
    const start = from > config.genesis ? from : config.genesis
    const end = mutant === 'logs-drop-last-block' ? to - 1n : to

    for (let n = start; n <= end; n++)
      for (const inc of blockAt(n)?.txs ?? [])
        for (const l of inc.logs) if (matches(l)) out.push(logJson(l, inc))

    return out
  }

  // ------------------------------------------------------------ RPC

  const readMethods = new Set([
    'eth_blockNumber',
    'eth_getBlockByNumber',
    'eth_getBlockByHash',
    'eth_getBlockTransactionCountByHash',
    'eth_getBlockTransactionCountByNumber',
    'eth_getTransactionByBlockHashAndIndex',
    'eth_getTransactionByBlockNumberAndIndex',
    'eth_getTransactionByHash',
    'eth_getTransactionReceipt',
    'eth_getLogs',
    'eth_call',
    'eth_estimateGas',
    'eth_getCode',
    'eth_getTransactionCount',
  ])

  function staleCap(method: string): bigint | undefined {
    if (!readMethods.has(method) || !chance(faults.staleRead)) return undefined

    const lag = BigInt(between(1, Math.max(1, faults.staleLag)))
    const head = latest().number
    return head - lag < config.genesis ? config.genesis : head - lag
  }

  /** Answers one request against the current state (or a lagging secondary view if `cap`). */
  function answer(
    method: string,
    params: readonly unknown[],
    at = clock.now(),
    cap?: bigint,
  ): unknown {
    const p = params as unknown as [never, never]
    const head = viewHead(cap)

    switch (method) {
      case 'eth_chainId':
        return q(net.chainId)
      case 'eth_blockNumber':
        return q(head)
      case 'eth_getBlockByNumber': {
        const n = height(p[0], 'latest', cap)
        const b = n <= head ? blockAt(n) : undefined
        return b ? blockJson(b, !!p[1]) : null
      }
      case 'eth_getBlockByHash': {
        const b = byHash.get(String(p[0]).toLowerCase())
        return b && b.number <= head ? blockJson(b, !!p[1]) : null
      }
      case 'eth_getBlockTransactionCountByHash': {
        const b = byHash.get(String(p[0]).toLowerCase())
        return b && b.number <= head ? q(b.txs.length) : null
      }
      case 'eth_getBlockTransactionCountByNumber': {
        const n = height(p[0], 'latest', cap)
        return n <= head ? q(blockAt(n)!.txs.length) : null
      }
      case 'eth_getTransactionByBlockHashAndIndex': {
        const b = byHash.get(String(p[0]).toLowerCase())
        const t = b && b.number <= head ? b.txs[Number(p[1])] : undefined
        return t ? txJson(t.env, t) : null
      }
      case 'eth_getTransactionByBlockNumberAndIndex': {
        const n = height(p[0], 'latest', cap)
        const t = n <= head ? blockAt(n)?.txs[Number(p[1])] : undefined
        return t ? txJson(t.env, t) : null
      }
      case 'eth_getTransactionByHash': {
        const h = String(p[0]).toLowerCase()
        const t = included.get(h)

        if (t && t.block.number <= head) return txJson(t.env, t)

        const e = mempool.get(h)
        return e ? txJson(e.env) : null
      }
      case 'eth_getTransactionReceipt': {
        const h = String(p[0]).toLowerCase()
        const t = included.get(h)

        if (t && t.block.number <= head) return receiptJson(t)

        if (t) return null

        const e = mempool.get(h)

        if (e && mutant === 'early-receipt') {
          const tip = latest()
          const ghost: Block = {
            ...tip,
            number: tip.number + 1n,
            hash: keccak256(h as Hex),
            txs: [],
          }
          return receiptJson({
            env: e.env,
            block: ghost,
            index: 0,
            status: 'success',
            gasUsed: 0n,
            cumulativeGasUsed: 0n,
            effectiveGasPrice: 0n,
            fee: 0n,
            logs: [],
            bloom: bloom([]),
          })
        }

        return null
      }
      case 'eth_getLogs':
        return logs(p[0], cap)
      case 'eth_call':
        return simulate(p[0], p[1], false, cap)
      case 'eth_estimateGas':
        return simulate(p[0], p[1], true, cap)
      case 'eth_maxPriorityFeePerGas':
        return q(timing.priorityFeePerGas)
      case 'eth_gasPrice':
        return q(currentBaseFee + timing.priorityFeePerGas)
      case 'eth_getCode':
        worldAt(p[1] ?? 'latest', cap)
        return codeAt(net, p[0])
      case 'eth_getTransactionCount':
        return q(worldAt(p[1] ?? 'latest', cap).nonce(p[0], 0n))
      case 'eth_sendRawTransaction': {
        const r = admit(p[0], at, true)

        if (r.state === 'pending') throw new RpcFailure(-32000, 'already known')

        if (r.state === 'included') {
          const next = latest().world.nonce(r.env.from, r.env.nonceKey)
          throw new RpcFailure(-32000, `nonce too low: next nonce ${next}, tx nonce ${r.env.nonce}`)
        }

        return r.env.hash
      }
      default:
        throw new RpcFailure(-32601, `the method ${method} does not exist/is not available`)
    }
  }

  function respond(req: Request, at: number, outcome: Outcome) {
    schedule({ kind: 'deliver', at: at + req.down, req, outcome })
  }

  function arriveSync(req: Request, at: number, lost: boolean) {
    if (faults.syncUnsupported)
      return respond(req, at, {
        error: new RpcFailure(
          -32601,
          'the method eth_sendRawTransactionSync does not exist/is not available',
        ),
      })

    const [raw, timeout] = req.params as [Hex, number | undefined]
    const r = admit(raw, at, true)

    if (r.state === 'included') {
      const inc = included.get(r.env.hash)!

      if (chance(faults.redeliver))
        return respond(req, at, lost ? { error: lostAnswer() } : { result: receiptJson(inc) })

      const next = latest().world.nonce(r.env.from, r.env.nonceKey)
      throw new RpcFailure(-32000, `nonce too low: next nonce ${next}, tx nonce ${r.env.nonce}`)
    }

    const waiter: Waiter = { req, lost, ambiguous: chance(faults.ambiguousSync), done: false }

    // An ambiguous timeout hides the fate: sometimes the transaction is still included.
    if (waiter.ambiguous && r.state === 'admitted' && chance(0.5)) r.entry.dropAt = at

    r.entry.waiters.push(waiter)
    const timeoutMs = timeout ?? timing.syncTimeoutMs
    schedule({ kind: 'sync-timeout', at: at + timeoutMs, waiter, hash: r.env.hash, timeoutMs })
  }

  function handle(e: Event) {
    switch (e.kind) {
      case 'block':
        return produce(e.at)
      case 'gossip':
        try {
          admit(e.raw, e.at, true)
        } catch {
          // A copy the node no longer accepts is simply discarded.
        }

        return
      case 'sync-timeout':
        if (e.waiter.done) return

        e.waiter.done = true
        return respond(e.waiter.req, e.at, {
          error: e.waiter.lost
            ? lostAnswer()
            : new RpcFailure(
                4,
                `transaction ${e.hash} was added to the mempool but wasn't confirmed ` +
                  `within ${e.timeoutMs}ms`,
                e.hash,
              ),
        })
      case 'arrive': {
        const { req, lost } = e

        try {
          if (req.method === 'eth_sendRawTransactionSync') return arriveSync(req, e.at, lost)

          const result = answer(req.method, req.params, e.at, staleCap(req.method))
          return respond(req, e.at, lost ? { error: lostAnswer() } : { result })
        } catch (error) {
          if (!(error instanceof RpcFailure)) throw error

          return respond(req, e.at, { error: lost ? lostAnswer() : error })
        }
      }
      case 'deliver': {
        const { req, outcome } = e
        outstanding--
        transcript.push({
          id: req.id,
          method: req.method,
          sentAt: req.sentAt,
          at: e.at,
          outcome:
            'error' in outcome
              ? { code: outcome.error.code, message: outcome.error.message }
              : outcome.result,
        })

        if ('error' in outcome) req.reject(outcome.error)
        else req.resolve(structuredClone(outcome.result))
      }
    }
  }

  function enqueue(
    method: string,
    params: readonly unknown[],
    resolve: Request['resolve'],
    reject: Request['reject'],
  ) {
    const now = clock.now()
    const [lo, hi] = timing.latencyMs
    const up = between(lo, hi) + (chance(faults.slow) ? between(0, faults.slowMs) : 0)
    const down = between(lo, hi)
    const req: Request = { id: requests++, method, params, sentAt: now, down, resolve, reject }
    outstanding++

    if (chance(faults.rpcError)) {
      if (chance(0.5))
        return respond(req, now + up, { error: new RpcFailure(-32603, 'internal error') })

      return schedule({ kind: 'arrive', at: now + up, req, lost: true })
    }

    schedule({ kind: 'arrive', at: now + up, req, lost: false })
  }

  // ------------------------------------------------------------ public surface

  produce(startMs)

  const provider = {
    request({ method, params }: { method: string; params?: unknown }) {
      return new Promise((resolve, reject) =>
        enqueue(method, (params ?? []) as readonly unknown[], resolve, reject),
      )
    },
  }
  const transport = custom(provider, { retryCount: 0 })

  return {
    network: net,
    transport,
    provider,
    /** A public client like production's `connect()`, pinned to this transport. */
    client(chain = tempoModerato) {
      if (chain.id !== net.chainId) throw new Error('client chain does not match the network')

      return createPublicClient({ chain, transport, cacheTime: 0 })
    },
    /** Runs every block, arrival, answer and timeout due at or before the clock's time. */
    tick() {
      const now = clock.now()

      while (queue.length && queue[0]!.at <= now) handle(queue.shift()!)
    },
    /** Virtual time of the next scheduled step (there is always a next block). */
    nextDue: () => queue[0]!.at,
    /** Requests that have not been answered yet. */
    inFlight: () => outstanding,
    /** Synchronous, fault-free RPC against the current state, for oracles. */
    answer: (method: string, params: readonly unknown[] = []) => answer(method, params),
    /** Stops injecting faults (liveness after healing). */
    heal() {
      faults = { ...noFaults }
      pinnedBaseFee = null
      currentBaseFee = timing.baseFeePerGas
    },
    /**
     * Starts injecting `injected` from now on: adversity after a fault-free start, or one window
     * of a fault plan opening or closing (sim/issuance.ts).
     */
    harm(injected: Partial<Faults>) {
      faults = { ...noFaults, ...injected }
    },
    /** Reorganizes up to `depth` unfinalized blocks above `finalized`, re-queuing displaced txs. */
    reorg(depth = 1): number {
      return reorganize(depth, clock.now())
    },
    /** Pins or clears a dynamic baseFeePerGas override (null restores `timing.baseFeePerGas`). */
    setBaseFee(fee: bigint | null) {
      pinnedBaseFee = fee
      currentBaseFee = fee ?? timing.baseFeePerGas
    },
    /** Applies a receive-policy hold or release from the next block on. */
    hold(receiver: Address, held: boolean) {
      holds.push({ receiver, held })
    },
    /** Puts a sender on (or takes it off) the token's TIP-403 blocklist from the next block on. */
    block(sender: Address, blocked: boolean) {
      senders.push({ sender, blocked })
    },
    inspect: {
      genesis: config.genesis,
      latest: () => latest().number,
      finalized: () => finalized,
      block: (n: bigint) => (n <= latest().number ? blockAt(n) : undefined),
      blocks: () => blocks as readonly Block[],
      included: (hash: Hex) => included.get(hash.toLowerCase()),
      mempool: () => [...mempool.values()] as readonly Entry[],
      world: (n?: bigint) => (n === undefined ? latest() : blockAt(n)!).world,
      /** Every non-zero holder of `token` at block `n`, sorted by lowercased address. */
      balances(token: Address, n?: bigint): readonly (readonly [Address, bigint])[] {
        const w = (n === undefined ? latest() : blockAt(n)!).world
        const prefix = `${token.toLowerCase()}:`
        const out: [Address, bigint][] = []

        for (const [k, units] of w.balances) {
          if (k.startsWith(prefix) && units > 0n)
            out.push([k.slice(prefix.length) as Address, units])
        }

        out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        return out
      },
      transcript: () => transcript as readonly Transcript[],
    },
    /** Hash of the whole history and every delivered answer. Equal seeds give equal digests. */
    digest() {
      const history = blocks.map((b) => ({
        n: String(b.number),
        h: b.hash,
        p: b.parentHash,
        t: b.timestampMs,
        txs: b.txs.map((t) => [
          t.env.hash,
          t.status,
          String(t.gasUsed),
          t.logs.map((l) => [l.address, l.topics, l.data]),
        ]),
      }))
      const all = { history, transcript, finalized: String(finalized) }
      return keccak256(stringToHex(JSON.stringify(all)))
    },
  }
}

export type SimulatedChain = ReturnType<typeof simulatedChain>
