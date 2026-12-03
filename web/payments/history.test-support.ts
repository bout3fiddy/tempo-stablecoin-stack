// A deterministic in-memory model of the server feed (server/payments/history.ts): the same
// sort key, cursor format, pinned head, order fingerprint and page bound, over a realistic
// mixed wallet. Test-only.
import { zeroAddress, type Address } from 'viem'
import { HttpError } from '../http'
import { historyPageSize } from './history'
import { cents, centsToUnits } from '../../shared/units'

const zero = '00000000-0000-0000-0000-000000000000'
const max = 9223372036854775807n

type SortKey = [tier: number, block: bigint, log: number, rank: number, micros: bigint, tie: string]
export type WireItem = {
  key: string
  request: { id: string; kind: string; units: string; state: string; createdAt: string } | null
  movement: {
    hash: string
    logIndex: string
    block: string
    direction: 'incoming' | 'outgoing'
    units: string
    counterparty: Address
  } | null
}
type Entry = { sort: SortKey; item: WireItem }

const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const time = (micros: bigint) => new Date(Number(micros / 1000n)).toISOString()

/** Ascending in this tuple order is newest first, exactly as the server's ORDER BY. */
function compare(a: SortKey, b: SortKey) {
  const parts: [bigint, bigint][] = [
    [BigInt(a[0]), BigInt(b[0])],
    [-a[1], -b[1]],
    [BigInt(-a[2]), BigInt(-b[2])],
    [BigInt(a[3]), BigInt(b[3])],
    [-a[4], -b[4]],
  ]

  for (const [x, y] of parts) if (x !== y) return x < y ? -1 : 1

  return a[5] < b[5] ? -1 : a[5] > b[5] ? 1 : 0
}

type Cursor = { sort: SortKey; head: bigint; order: string }

const cursor = (c: Cursor) => [...c.sort, c.head, c.order].join('.')

function parse(text: string): Cursor {
  const [tier, block, log, rank, micros, tie, head, order] = text.split('.')
  return {
    sort: [Number(tier), BigInt(block!), Number(log), Number(rank), BigInt(micros!), tie!],
    head: BigInt(head!),
    order: order!,
  }
}

export class Feed {
  private entries: Entry[] = []
  private serial = 0
  private changes = 0
  head = 0n

  /** Like the server's fingerprint: changes whenever an existing entry may move. */
  get order() {
    return this.changes.toString(16).padStart(16, '0')
  }

  /** A status change of an existing request (open to terminal or linked): refuses cursors. */
  change() {
    this.changes++
  }

  constructor(
    readonly owner: Address,
    readonly other: Address,
  ) {}

  /** A finalized movement; `request` links it to one of this wallet's own requests. */
  movement(
    block: number,
    log: number,
    direction: 'incoming' | 'outgoing',
    units: bigint,
    options: { hash?: number; request?: { kind: string; micros: bigint }; from?: Address } = {},
  ) {
    const id = options.request ? uuid(++this.serial) : null
    const movement = {
      hash: hex(options.hash ?? block * 1000 + log),
      logIndex: String(log),
      block: String(block),
      direction,
      units: String(units),
      counterparty: options.from ?? this.other,
    }
    const request =
      id && options.request
        ? {
            id,
            kind: options.request.kind,
            units: String(units),
            state: 'finalized',
            createdAt: time(options.request.micros),
          }
        : null
    this.head = this.head > BigInt(block) ? this.head : BigInt(block)
    return this.add([1, BigInt(block), log, 0, 0n, zero], {
      key: id ? `op:${id}` : `log:${movement.hash}:${log}`,
      request,
      movement,
    })
  }

  /** A request without a movement: open (tier 0) or resolved and anchored below a block/log. */
  request(kind: string, state: string, units: bigint, micros: bigint, anchor?: [number, number]) {
    const id = uuid(++this.serial)
    const open = !['finalized', 'failed', 'expired'].includes(state)
    const sort: SortKey = open
      ? [0, 0n, 0, 1, micros, id]
      : [1, anchor ? BigInt(anchor[0]) : max, anchor ? anchor[1] : 2147483647, 1, micros, id]
    return this.add(sort, {
      key: `op:${id}`,
      request: { id, kind, units: String(units), state, createdAt: time(micros) },
      movement: null,
    })
  }

  private add(sort: SortKey, item: WireItem) {
    this.entries.push({ sort, item })
    this.entries.sort((a, b) => compare(a.sort, b.sort))
    return item
  }

  get items() {
    return this.entries.map((e) => e.item)
  }

  /** One wire page, as GET /api/wallet/history would return it (409 for a stale walk). */
  page(before: string | null = null) {
    const from = before === null ? null : parse(before)

    if (from && from.order !== this.order) throw new HttpError(409)

    const head = from ? from.head : this.head
    const rest = this.entries.filter(
      (e) =>
        (!e.item.movement || BigInt(e.item.movement.block) <= head) &&
        (!from || compare(e.sort, from.sort) > 0),
    )
    const shown = rest.slice(0, historyPageSize)
    return {
      block: String(head),
      items: shown.map((e) => e.item),
      next:
        rest.length > historyPageSize
          ? cursor({ sort: shown.at(-1)!.sort, head, order: this.order })
          : null,
    }
  }
}

/**
 * A realistic mixed wallet of `credits` external credits plus own deposits, sends, same-hash
 * logs, failed and expired requests and open work. Micro timestamps grow with block numbers.
 */
export function mixedWallet(owner: Address, other: Address, credits = 120) {
  const f = new Feed(owner, other)
  const at = (block: number) => 1_767_225_600_000_000n + BigInt(block) * 60_000_000n

  for (let b = 1; b <= credits; b++)
    f.movement(b * 10, 0, 'incoming', centsToUnits(cents(BigInt(b))))

  f.movement(55, 0, 'incoming', 10_000_000n, {
    request: { kind: 'deposit', micros: at(54) },
    from: zeroAddress,
  })
  f.movement(75, 1, 'outgoing', 1_000_000n, { request: { kind: 'transfer', micros: at(74) } })
  f.movement(75, 2, 'outgoing', 1_000_000n, { hash: 75_001 })
  f.request('transfer', 'failed', 2_000_000n, at(60), [55, 0])
  f.request('redemption', 'expired', 3_000_000n, at(900))
  f.request('deposit', 'funded', 4_000_000n, at(901))
  return f
}
