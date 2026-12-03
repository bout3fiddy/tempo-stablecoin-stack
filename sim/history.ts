// The client-visible history of one simulated run (S6). Everything a party
// outside the service can observe is recorded here, each entry stamped with a global sequence
// number, the scheduler step and virtual milliseconds:
//   - every HTTP exchange between a browser and the service: method, path, idempotency key, the
//     operation the path names, the status, and every operation state, wallet balance, payout or
//     backing report the body carries (or that the response was lost, or the service refused);
//   - every client instruction (a create with its key and terms, first or re-keyed) and every
//     client-side note (a wallet check that rejected a response, a skipped step);
//   - chain events as blocks are produced: TIP-20 Transfer, Mint, Burn and the controller's
//     Minted and Redeemed, by transaction hash;
//   - bank movements as the bank's auditor sees them appear;
//   - phase marks (ready, heal, settled).
// Checkers (checkers.ts) read only this, the final ledger and the chain.
import { decodeEventLog, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { controllerAbi } from '../chain/protocol.ts'
import { canonical, digest } from './log.ts'

export interface Stamp {
  /** Global order of recording. */
  seq: number
  step: number
  /** Virtual milliseconds. */
  t: number
}

/** One operation state carried by a response body. */
export interface Observation {
  id: string
  state: string
  kind?: string
  /** The ledger state behind a review-evidence `unknown` (`recordedState`). */
  recorded?: string
}

export interface ReportSource {
  id: string
  kind: string
  owner: string
  cents: string
  bankId: string | null
  deltaCents: string | null
  funded: boolean
  mintBlock: string | null
  mintHash: string | null
  burnBlock: string | null
  burnHash: string | null
  acknowledged: boolean
  discrepancy: boolean
}

/** The totals of one backing report (GET /api/admin/backing). */
export interface Report {
  state: string
  pin: { number: string; hash: string } | null
  head: string | null
  cashCents: string
  postPinDebitCents: string
  fundedCents: string
  unpaidCents: string
  /** Of unpaidCents, controller burns no app request matched (owed to their holders). */
  unclaimedCents: string
  supplyUnits: string
  liabilityUnits: string
  differenceUnits: string
  externalLiabilityUnits: string
  unattributedUnits: string
  holdings: { wallet: string; role: string; units: string }[]
  sources: ReportSource[]
  sourceCount: string
  discrepancies: string
  truncated: { sources: boolean; observations: boolean; holdings: boolean }
}

export type Outcome = 'response' | 'lost' | 'refused' | 'failed'

export interface Exchange {
  n: number
  /** The browser (actor) that sent it. */
  actor: string
  method: string
  path: string
  key: string | null
  /** The operation the path names (/api/operations/:id, /api/redemptions/:id). */
  opId: string | null
  sent: Stamp
  received?: Stamp
  outcome?: Outcome
  /** The response status; for a lost response the client never saw it (diagnostics only). */
  status?: number
  /** Operation states in the body: the operation itself or a wallet's pending list. */
  ops: Observation[]
  /** A wallet snapshot's finalized balance (GET /api/wallet). */
  wallet?: { block: string; units: string } | null
  /** GET /api/redemptions/:id. */
  payout?: { id: string; payout: string; state: string }
  report?: Report
}

export type Kind = 'deposit' | 'transfer' | 'redemption'

export interface Instruction {
  /** `${actor}:${n}`. */
  id: string
  actor: string
  kind: Kind
  key: string
  terms: { amount: string; alias?: string; recipient?: string }
  /** `first`: a new instruction; `new-key`: the same intent re-sent under a fresh key. */
  origin: 'first' | 'new-key'
  /** The instruction a `new-key` instruction re-sends. */
  of?: string
  at: Stamp
}

export interface ChainEvent extends Stamp {
  block: string
  blockHash: Hex
  tx: Hex
  logIndex: number
  status: 'success' | 'reverted'
  emitter: 'token' | 'controller'
  type: 'Transfer' | 'Mint' | 'Burn' | 'TransferWithMemo' | 'Minted' | 'Redeemed'
  from?: Address
  to?: Address
  units: string
  ref?: Hex
}

export interface BankEvent extends Stamp {
  id: string
  operation: string
  kind: string
  cents: number
  delta: number
}

export interface Note extends Stamp {
  actor: string
  op?: string
  what: string
}

export interface Mark extends Stamp {
  name: string
}

export interface Chronicle {
  exchanges: readonly Exchange[]
  instructions: readonly Instruction[]
  chain: readonly ChainEvent[]
  bank: readonly BankEvent[]
  notes: readonly Note[]
  marks: readonly Mark[]
  /** Each browser's wallet address, once registered. */
  wallets: Readonly<Record<string, Address>>
}

const text = (v: unknown) => (typeof v === 'string' ? v : v == null ? null : String(v))

function observation(o: Record<string, unknown>): Observation | undefined {
  if (typeof o.id !== 'string' || typeof o.state !== 'string') return undefined

  const terms = o.terms as Record<string, unknown> | undefined
  const kind = text(o.kind ?? terms?.kind)
  return {
    id: o.id,
    state: o.state,
    ...(kind && { kind }),
    ...(typeof o.recordedState === 'string' && { recorded: o.recordedState }),
  }
}

function report(o: Record<string, unknown>): Report {
  const pin = o.pin as { number?: unknown; hash?: unknown } | undefined
  const counts = (o.sourceCounts ?? {}) as Record<string, unknown>
  const truncated = (o.truncated ?? {}) as Record<string, unknown>
  const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : [])
  return {
    state: String(o.state),
    pin: pin ? { number: String(pin.number), hash: String(pin.hash) } : null,
    head: text(o.head),
    cashCents: String(o.cashCents ?? ''),
    postPinDebitCents: String(o.postPinDebitCents ?? ''),
    fundedCents: String(o.fundedCents ?? ''),
    unpaidCents: String(o.unpaidCents ?? ''),
    unclaimedCents: String(o.unclaimedCents ?? '0'),
    supplyUnits: String(o.supplyUnits ?? ''),
    liabilityUnits: String(o.liabilityUnits ?? ''),
    differenceUnits: String(o.differenceUnits ?? ''),
    externalLiabilityUnits: String(o.externalLiabilityUnits ?? ''),
    unattributedUnits: String(o.unattributedUnits ?? ''),
    holdings: list<Record<string, unknown>>(o.holdings).map((h) => ({
      wallet: String(h.wallet).toLowerCase(),
      role: String(h.role),
      units: String(h.units),
    })),
    sources: list<Record<string, unknown>>(o.sources).map((s) => ({
      id: String(s.id),
      kind: String(s.kind),
      owner: String(s.owner).toLowerCase(),
      cents: String(s.cents),
      bankId: text(s.bankId),
      deltaCents: text(s.deltaCents),
      funded: s.funded === true,
      mintBlock: text(s.mintBlock),
      mintHash: text(s.mintHash),
      burnBlock: text(s.burnBlock),
      burnHash: text(s.burnHash),
      acknowledged: s.acknowledged === true,
      discrepancy: s.discrepancy === true,
    })),
    sourceCount: String(counts.total ?? ''),
    discrepancies: String(counts.discrepancies ?? ''),
    truncated: {
      sources: truncated.sources === true,
      observations: truncated.observations === true,
      holdings: truncated.holdings === true,
    },
  }
}

const opPath = /^\/api\/(?:operations|redemptions)\/([0-9a-f-]{36})(?:\/|$)/

export class History implements Chronicle {
  readonly exchanges: Exchange[] = []
  readonly instructions: Instruction[] = []
  readonly chain: ChainEvent[] = []
  readonly bank: BankEvent[] = []
  readonly notes: Note[] = []
  readonly marks: Mark[] = []
  readonly wallets: Record<string, Address> = {}
  readonly #clock: () => { step: number; t: number }
  readonly #bankSeen = new Set<string>()
  #seq = 0
  #blocks = 0

  constructor(clock: () => { step: number; t: number }) {
    this.#clock = clock
  }

  stamp(): Stamp {
    return { seq: ++this.#seq, ...this.#clock() }
  }

  /** A request leaves a browser. */
  request(n: number, actor: string, req: Request): Exchange {
    const url = new URL(req.url)
    const exchange: Exchange = {
      n,
      actor,
      method: req.method,
      path: url.pathname,
      key: req.headers.get('idempotency-key'),
      opId: opPath.exec(url.pathname)?.[1] ?? null,
      sent: this.stamp(),
      ops: [],
    }
    this.exchanges.push(exchange)
    return exchange
  }

  /** The browser sees the outcome: a response (body parsed here), a loss or a refusal. */
  outcome(exchange: Exchange, outcome: Outcome, status?: number, body?: Uint8Array) {
    exchange.received = this.stamp()
    exchange.outcome = outcome

    if (status !== undefined) exchange.status = status

    if (outcome !== 'response' || !body?.length) return

    let value: unknown

    try {
      value = JSON.parse(Buffer.from(body).toString('utf8'))
    } catch {
      return
    }

    if (typeof value !== 'object' || value === null || Array.isArray(value)) return

    const o = value as Record<string, unknown>

    if (exchange.path === '/api/admin/backing') {
      exchange.report = report(o)
      return
    }

    if (exchange.path === '/api/wallet') {
      const f = o.finalized as Record<string, unknown> | null | undefined
      exchange.wallet = f ? { block: String(f.block), units: String(f.balanceUnits) } : null

      for (const p of Array.isArray(o.pending) ? (o.pending as Record<string, unknown>[]) : []) {
        const seen = observation(p)

        if (seen) exchange.ops.push(seen)
      }

      return
    }

    if (exchange.path.startsWith('/api/redemptions/')) {
      if (typeof o.id === 'string')
        exchange.payout = {
          id: o.id,
          payout: String(o.payout),
          state: String(o.operationState),
        }

      return
    }

    const seen = observation(o)

    if (seen) exchange.ops.push(seen)
  }

  instruction(i: Omit<Instruction, 'at' | 'id'>): Instruction {
    const id = `${i.actor}:${this.instructions.filter((x) => x.actor === i.actor).length + 1}`
    const recorded = { ...i, id, at: this.stamp() }
    this.instructions.push(recorded)
    return recorded
  }

  note(actor: string, what: string, op?: string) {
    this.notes.push({ ...this.stamp(), actor, what, ...(op && { op }) })
  }

  mark(name: string) {
    this.marks.push({ ...this.stamp(), name })
  }

  at(name: string): Mark | undefined {
    return this.marks.find((m) => m.name === name)
  }

  /** New bank movements, as the auditor reads them (append-only rows, first sighting stamped). */
  bankRows(rows: readonly Omit<BankEvent, keyof Stamp>[]) {
    for (const row of rows) {
      if (this.#bankSeen.has(row.id)) continue

      this.#bankSeen.add(row.id)
      this.bank.push({ ...this.stamp(), ...row })
    }
  }

  /**
   * Token and controller events of every block produced since the last call. `blocks` is the
   * simulated chain's block list (inspection only).
   */
  blocks(
    blocks: readonly {
      number: bigint
      hash: Hex
      txs: readonly {
        env: { hash: Hex }
        status: 'success' | 'reverted'
        logs: readonly { address: Address; topics: Hex[]; data: Hex; logIndex: number }[]
      }[]
    }[],
    token: Address,
    controller: Address,
  ) {
    for (; this.#blocks < blocks.length; this.#blocks++) {
      const block = blocks[this.#blocks]!

      for (const tx of block.txs) {
        for (const log of tx.logs) {
          const emitter =
            log.address.toLowerCase() === token.toLowerCase()
              ? 'token'
              : log.address.toLowerCase() === controller.toLowerCase()
                ? 'controller'
                : undefined

          if (!emitter) continue

          const event = decoded(emitter, log)

          if (!event) continue

          this.chain.push({
            ...this.stamp(),
            block: String(block.number),
            blockHash: block.hash,
            tx: tx.env.hash,
            logIndex: log.logIndex,
            status: tx.status,
            emitter,
            ...event,
          })
        }
      }
    }
  }

  /** Digest of the whole history, for replay comparison. */
  digest(): string {
    return digest(
      canonical({
        exchanges: this.exchanges,
        instructions: this.instructions,
        chain: this.chain,
        bank: this.bank,
        notes: this.notes,
        marks: this.marks,
        wallets: this.wallets,
      }),
    )
  }
}

type Decoded = Pick<ChainEvent, 'type' | 'from' | 'to' | 'units' | 'ref'>

function decoded(
  emitter: 'token' | 'controller',
  log: { topics: Hex[]; data: Hex },
): Decoded | undefined {
  const topics = log.topics as [Hex, ...Hex[]]

  try {
    if (emitter === 'controller') {
      const e = decodeEventLog({ abi: controllerAbi, topics, data: log.data })

      if (e.eventName === 'Minted' || e.eventName === 'Redeemed') {
        const args = e.args as { ref: Hex; account: Address; units: bigint }
        return {
          type: e.eventName,
          ref: args.ref,
          ...(e.eventName === 'Minted'
            ? { to: lower(args.account) }
            : { from: lower(args.account) }),
          units: String(args.units),
        }
      }

      return undefined
    }

    const e = decodeEventLog({ abi: Abis.tip20, topics, data: log.data })
    const args = e.args as Record<string, unknown>

    switch (e.eventName) {
      case 'Transfer':
      case 'TransferWithMemo':
        return {
          type: e.eventName,
          from: lower(args.from as Address),
          to: lower(args.to as Address),
          units: String(args.amount),
        }
      case 'Mint':
        return { type: 'Mint', to: lower(args.to as Address), units: String(args.amount) }
      case 'Burn':
        return { type: 'Burn', from: lower(args.from as Address), units: String(args.amount) }
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

const lower = (a: Address) => a.toLowerCase() as Address
