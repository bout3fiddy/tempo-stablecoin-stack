import { isHash, type Hex } from 'viem'
import { requireThat } from '../../chain/deploy/network.ts'
import type { HistorySource, ReceiptSource } from '../main/ports.ts'
import type { Attempt } from '../submission/outbox.ts'

// SQL input is one indexed cut and (optionally) one committed page of this attempt's history.
export interface Anchor {
  start: number
  route_height: string
  route_hash: Hex
  pin: string
  pin_hash: Hex
  first_block: string | null
  next_block: string | null
  parent_hash: Hex | null
}
type Page = { first: bigint; next: bigint; hash: Hex } & (
  | { state: 'conflict'; reason: 'included' | 'nonce' }
  | { state: 'more' }
  | { state: 'absent'; timestamp: number; nonce: bigint }
)

// Include earlier blocks sharing the quote timestamp. Binary search is bounded by height bits.
async function firstBlock(history: HistorySource, height: bigint, start: number) {
  let low = 0n,
    high = height
  requireThat(high >= 0n && high < 1n << 63n, 'Invalid quote height')

  if (high > 0n) {
    const prev = await history.block(high - 1n)
    requireThat(prev.number === high - 1n, 'Invalid historical predecessor')

    if (prev.timestamp < start) return high
  }

  while (low < high) {
    const mid = (low + high) / 2n
    const b = await history.block(mid)
    requireThat(b.number === mid && b.timestamp >= 0n, 'Missing historical header')

    if (b.timestamp < start) low = mid + 1n
    else high = mid
  }

  return low
}

async function walk(history: HistorySource, a: Attempt, at: Anchor): Promise<Page> {
  const first =
    at.first_block == null
      ? await firstBlock(history, BigInt(at.route_height), at.start)
      : BigInt(at.first_block)
  let next = BigInt(at.next_block ?? first),
    parent = at.parent_hash

  if (!parent && first > 0n) {
    const before = await history.block(first - 1n)
    requireThat(
      before.number === first - 1n && before.timestamp < at.start,
      'Incomplete history boundary',
    )
    parent = before.hash
  }

  for (let i = 0; i < 16 && next <= BigInt(at.pin); i++) {
    const block = await history.block(next)
    requireThat(
      block.number === next &&
        isHash(block.hash) &&
        (!parent || block.parentHash === parent) &&
        block.timestamp >= at.start &&
        block.transactions.length <= 32768 &&
        block.transactions.length === (await history.count(block.hash)) &&
        block.transactions.every((hash) => isHash(hash)) &&
        new Set(block.transactions).size === block.transactions.length,
      'Incomplete canonical history',
    )
    const cursor = { first, next: ++next, hash: block.hash }

    if (block.transactions.some((hash) => hash.toLowerCase() === a.hash))
      return { ...cursor, state: 'conflict', reason: 'included' }

    parent = block.hash

    if (block.timestamp < a.validBefore) continue

    const nonce = await history.nonce(a.sender, a.nonceKey, block.number)

    if (nonce !== BigInt(a.nonce)) return { ...cursor, state: 'conflict', reason: 'nonce' }

    return { ...cursor, state: 'absent', nonce, timestamp: Number(block.timestamp) }
  }

  requireThat(parent && next > BigInt(at.next_block ?? first), 'Empty history page')
  return { first, next, hash: parent, state: 'more' }
}

/** Read-only hash history. Absence of operation effects needs a separate indexed check. */
export async function absencePage(
  source: ReceiptSource,
  history: HistorySource,
  a: Attempt,
  at: Anchor,
) {
  const pin = BigInt(at.pin)
  requireThat(
    (await source.chainId()) === a.chainId &&
      pin <= (await source.head()) &&
      (await source.blockHash(pin)) === at.pin_hash,
    'Unverified event checkpoint',
  )
  const quote = await history.block(BigInt(at.route_height))
  requireThat(
    quote.number === BigInt(at.route_height) &&
      quote.hash === at.route_hash &&
      Number.isSafeInteger(at.start) &&
      quote.timestamp === BigInt(at.start) &&
      a.validBefore > at.start &&
      a.validBefore - at.start <= 300,
    'Invalid validity anchor',
  )

  if (pin < quote.number || (await history.block(pin)).timestamp < a.validBefore) return null

  requireThat(
    (await history.nonce(a.sender, a.nonceKey, quote.number)) === BigInt(a.nonce),
    'Historical quote nonce changed',
  )
  const page = await walk(history, a, at)

  if (page.state === 'absent' && (await source.receipt(a.hash))) return null

  requireThat(
    (await source.blockHash(page.next - 1n)) === page.hash &&
      (await source.blockHash(pin)) === at.pin_hash,
    'Historical block changed',
  )
  return page
}
