// Chain invariants checked through the RPC surface (fault-free `answer`), so they hold for what a
// client can observe, not just for internal state. Each property can be checked on its own; the
// mutation checks enable one at a time to show it catches its mutant.
import {
  decodeFunctionResult,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import type { SimulatedChain } from './chain.ts'

export type Property = 'conservation' | 'nonces' | 'receipts' | 'finality' | 'logs' | 'exactly-once'
export const properties: readonly Property[] = [
  'conservation',
  'nonces',
  'receipts',
  'finality',
  'logs',
  'exactly-once',
]

interface RpcLog {
  address: Address
  topics: Hex[]
  data: Hex
  blockHash: Hex
  blockNumber: Hex
  transactionHash: Hex
  transactionIndex: Hex
  logIndex: Hex
  removed: boolean
}
interface RpcReceipt {
  transactionHash: Hex
  blockHash: Hex
  blockNumber: Hex
  transactionIndex: Hex
  status: Hex
  from: Address
  logs: RpcLog[]
}
interface RpcBlock {
  number: Hex
  hash: Hex
  parentHash: Hex
  transactions: Hex[]
}
interface RpcTransaction {
  hash: Hex
  from: Address
  nonceKey: Hex
  nonce: Hex
  blockHash: Hex | null
}

const lower = (a: string) => a.toLowerCase()
const topic = (abi: Abi, eventName: string) => encodeEventTopics({ abi, eventName } as never)[0]!
const tokenTopics = ['Transfer', 'TransferWithMemo', 'Mint', 'Burn'].map((n) =>
  topic(Abis.tip20, n),
)
const controllerTopics = ['Minted', 'Redeemed'].map((n) => topic(controllerAbi, n))

export class Oracle {
  private finals = new Map<bigint, Hex>()
  private lastFinal = -1n
  private nonceSeen = new Map<string, bigint>()

  constructor(
    readonly chain: SimulatedChain,
    readonly checks: ReadonlySet<Property>,
    readonly lanes: readonly { account: Address; nonceKey: bigint }[],
    readonly alloc: readonly { token: Address; owner: Address; units: bigint }[],
  ) {}

  private rpc<T>(method: string, params: readonly unknown[]) {
    return this.chain.answer(method, params) as T
  }

  private check(property: Property, ok: unknown, message: string) {
    if (this.checks.has(property) && !ok) throw new Error(`${property}: ${message}`)
  }

  private read(
    to: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[],
    block: string,
  ) {
    const data = encodeFunctionData({ abi, functionName, args } as never)
    const out = this.rpc<Hex>('eth_call', [{ to, data }, block])
    return decodeFunctionResult({ abi, functionName, data: out } as never) as unknown
  }

  private nonce(lane: { account: Address; nonceKey: bigint }, block: string) {
    return this.read(
      Addresses.nonceManager,
      Abis.nonce,
      'getNonce',
      [lane.account, lane.nonceKey],
      block,
    ) as bigint
  }

  /** Checks that must hold at every instant a client could look. */
  observe(sent: readonly Hex[]) {
    const head = BigInt(this.rpc<RpcBlock>('eth_getBlockByNumber', ['latest', false]).number)

    if (this.checks.has('finality')) {
      const fin = this.rpc<RpcBlock>('eth_getBlockByNumber', ['finalized', false])
      const n = BigInt(fin.number)
      this.check('finality', n <= head, `finalized ${n} is above latest ${head}`)
      this.check(
        'finality',
        n >= this.lastFinal,
        `finalized went back from ${this.lastFinal} to ${n}`,
      )

      for (const [h, hash] of this.finals)
        this.check(
          'finality',
          this.rpc<RpcBlock | null>('eth_getBlockByNumber', [toHex(h), false])?.hash === hash,
          `finalized block ${h} was replaced`,
        )

      this.finals.set(n, fin.hash)
      this.lastFinal = n
    }

    if (this.checks.has('nonces'))
      for (const lane of this.lanes) {
        const k = `${lane.account}:${lane.nonceKey}`
        const n = this.nonce(lane, 'latest')
        this.check('nonces', n >= (this.nonceSeen.get(k) ?? 0n), `lane ${k} went back to ${n}`)
        this.nonceSeen.set(k, n)
      }

    if (this.checks.has('receipts'))
      for (const hash of new Set(sent.map((raw) => keccak256(raw)))) {
        const r = this.rpc<RpcReceipt | null>('eth_getTransactionReceipt', [hash])
        const tx = this.rpc<RpcTransaction | null>('eth_getTransactionByHash', [hash])

        if (!r) {
          this.check('receipts', !tx?.blockHash, `${hash} is in a block but has no receipt`)
          continue
        }

        const b = this.rpc<RpcBlock | null>('eth_getBlockByNumber', [r.blockNumber, false])
        this.check(
          'receipts',
          BigInt(r.blockNumber) <= head &&
            b?.hash === r.blockHash &&
            b.transactions[Number(r.transactionIndex)] === hash,
          `receipt for ${hash} is not backed by an included transaction`,
        )
      }
  }

  /** Checks over the whole history once the run has drained. */
  final(sent: readonly Hex[]) {
    this.observe(sent)
    const genesis = this.chain.inspect.genesis
    const head = BigInt(this.rpc<RpcBlock>('eth_getBlockByNumber', ['latest', false]).number)
    const blocks: { block: RpcBlock; receipts: RpcReceipt[]; txs: RpcTransaction[] }[] = []

    for (let n = genesis; n <= head; n++) {
      const block = this.rpc<RpcBlock>('eth_getBlockByNumber', [toHex(n), false])
      const receipts = block.transactions.map((h) =>
        this.rpc<RpcReceipt | null>('eth_getTransactionReceipt', [h]),
      )
      const txs = block.transactions.map((h) =>
        this.rpc<RpcTransaction | null>('eth_getTransactionByHash', [h]),
      )
      block.transactions.forEach((h, i) => {
        const r = receipts[i]
        this.check(
          'receipts',
          r && r.blockHash === block.hash && Number(r.transactionIndex) === i,
          `included ${h} has no receipt at its position`,
        )
      })
      blocks.push({
        block,
        receipts: receipts.filter((r): r is RpcReceipt => !!r),
        txs: txs.filter((t): t is RpcTransaction => !!t),
      })
    }

    const logs = blocks.flatMap((b) => b.receipts.flatMap((r) => r.logs))
    this.exactlyOnce(blocks.map((b) => b.block), logs)
    this.nonces(blocks.flatMap((b) => b.txs.filter((t) => t.blockHash === b.block.hash)), head)
    this.conservation(logs)
    this.logs(blocks, head)
  }

  private exactlyOnce(blocks: RpcBlock[], logs: RpcLog[]) {
    if (!this.checks.has('exactly-once')) return

    const hashes = blocks.flatMap((b) => b.transactions)
    this.check(
      'exactly-once',
      new Set(hashes).size === hashes.length,
      'a transaction was included twice',
    )
    const c = this.chain.network.controller
    const minted = parseEventLogs({
      abi: controllerAbi,
      eventName: 'Minted',
      logs: logs.filter((l) => lower(l.address) === lower(c.address)) as unknown as Log[],
    })
    const refs = minted.map((l) => l.args.ref)
    this.check('exactly-once', new Set(refs).size === refs.length, 'a reference was minted twice')
    const credits = parseEventLogs({
      abi: Abis.tip20,
      eventName: 'Mint',
      logs: logs.filter((l) => lower(l.address) === lower(c.token)) as unknown as Log[],
    })
    this.check(
      'exactly-once',
      credits.length === minted.length,
      'token mints without a controller mint',
    )

    for (const ref of refs)
      this.check(
        'exactly-once',
        this.read(c.address, controllerAbi, 'minted', [ref], 'latest') === true,
        `minted ${ref} is not recorded by the controller`,
      )
  }

  private nonces(txs: RpcTransaction[], head: bigint) {
    if (!this.checks.has('nonces')) return

    for (const lane of this.lanes) {
      const used = txs
        .filter(
          (t) => lower(t.from) === lower(lane.account) && BigInt(t.nonceKey) === lane.nonceKey,
        )
        .map((t) => BigInt(t.nonce))
      const first = this.nonce(lane, toHex(this.chain.inspect.genesis))
      used.forEach((n, i) =>
        this.check(
          'nonces',
          n === first + BigInt(i),
          `lane ${lane.account}:${lane.nonceKey} included nonce ${n} at position ${i}`,
        ),
      )
      this.check(
        'nonces',
        this.nonce(lane, toHex(head)) === first + BigInt(used.length),
        `lane ${lane.account}:${lane.nonceKey} does not count its included transactions`,
      )
    }
  }

  private conservation(logs: RpcLog[]) {
    if (!this.checks.has('conservation')) return

    for (const token of this.chain.network.tokens.map((t) => t.address)) {
      const own = logs.filter((l) => lower(l.address) === lower(token)) as unknown as Log[]
      const sum = (eventName: 'Mint' | 'Burn') =>
        parseEventLogs({ abi: Abis.tip20, eventName, logs: own }).reduce(
          (n, l) => n + l.args.amount,
          0n,
        )
      const genesis = this.alloc
        .filter((a) => lower(a.token) === lower(token))
        .reduce((n, a) => n + a.units, 0n)
      const supply = this.read(token, Abis.tip20, 'totalSupply', [], 'latest') as bigint
      this.check(
        'conservation',
        supply === genesis + sum('Mint') - sum('Burn'),
        `${token} supply ${supply} is not genesis + mints - burns`,
      )
      const flows = new Map<string, bigint>()
      const add = (owner: string, units: bigint) =>
        flows.set(lower(owner), (flows.get(lower(owner)) ?? 0n) + units)

      for (const a of this.alloc) if (lower(a.token) === lower(token)) add(a.owner, a.units)

      for (const t of parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs: own })) {
        add(t.args.from, -t.args.amount)
        add(t.args.to, t.args.amount)
      }

      flows.delete(zeroAddress)
      let total = 0n

      for (const [owner, expected] of flows) {
        const balance = this.read(token, Abis.tip20, 'balanceOf', [owner], 'latest') as bigint
        total += balance
        this.check(
          'conservation',
          balance === expected,
          `${token} balance of ${owner} is ${balance}, its transfers give ${expected}`,
        )
      }

      this.check(
        'conservation',
        total === supply,
        `${token} balances sum to ${total}, not ${supply}`,
      )
    }
  }

  private logs(blocks: { block: RpcBlock; receipts: RpcReceipt[] }[], head: bigint) {
    if (!this.checks.has('logs')) return

    const genesis = this.chain.inspect.genesis
    let all: RpcLog[] = []

    for (const { block, receipts } of blocks) {
      const own = receipts.flatMap((r) => {
        for (const l of r.logs)
          this.check(
            'logs',
            l.blockHash === r.blockHash &&
              l.blockNumber === r.blockNumber &&
              l.transactionHash === r.transactionHash &&
              l.transactionIndex === r.transactionIndex &&
              !l.removed,
            `log in ${r.transactionHash} disagrees with its receipt`,
          )

        return r.logs
      })
      own.forEach((l, i) =>
        this.check(
          'logs',
          Number(l.logIndex) === i,
          `block ${block.number} log ${i} has index ${l.logIndex}`,
        ),
      )

      if (own.length) {
        const n = block.number
        const ranged = this.rpc<RpcLog[]>('eth_getLogs', [{ fromBlock: n, toBlock: n }])
        const hashed = this.rpc<RpcLog[]>('eth_getLogs', [{ blockHash: block.hash }])
        this.check('logs', same(ranged, own), `eth_getLogs over block ${n} differs from receipts`)
        this.check('logs', same(hashed, own), `eth_getLogs by hash ${block.hash} differs`)
      }

      all = all.concat(own)
    }

    const range = { fromBlock: toHex(genesis), toBlock: toHex(head) }
    this.check(
      'logs',
      same(this.rpc<RpcLog[]>('eth_getLogs', [range]), all),
      'eth_getLogs over the history differs from receipts',
    )
    // The scanner's three queries (server/chain/live.ts).
    const token = this.chain.network.controller.token
    const c = this.chain.network.controller.address
    const filtered = (address: string, topics: Hex[]) =>
      all.filter((l) => lower(l.address) === lower(address) && topics.includes(l.topics[0]!))
    this.check(
      'logs',
      same(
        this.rpc<RpcLog[]>('eth_getLogs', [{ ...range, address: token, topics: [tokenTopics] }]),
        filtered(token, tokenTopics),
      ),
      'token event query differs from receipts',
    )
    this.check(
      'logs',
      same(
        this.rpc<RpcLog[]>('eth_getLogs', [{ ...range, address: c, topics: [controllerTopics] }]),
        filtered(c, controllerTopics),
      ),
      'controller event query differs from receipts',
    )
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
