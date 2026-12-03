import { Addresses } from 'viem/tempo'
import { isAddressEqual, isHash, type Hex, type Log } from 'viem'
import { requireThat } from '../../chain/deploy/network.ts'
import { canonicalHeader, validateLogs } from '../chain/finality.ts'
import type { Deployment, Receipt, ReceiptSource } from '../main/ports.ts'

export interface ScanSource {
  logs(first: bigint, last: bigint): Promise<readonly Log[]>
  count(blockHash: Hex): Promise<number>
  transaction(blockHash: Hex, index: number): Promise<Hex>
}
export interface DensePosition {
  block: bigint
  hash: Hex
  transaction: number
  offset: number
  large?: { hash: Hex; length: number; base: number; events: boolean }
}
export interface Window {
  receipt: Receipt
  logs: Log[]
  phase: 'whole' | 'transfers' | 'events'
  settle: boolean
  finished: boolean
}
export interface ScanPage {
  last: bigint
  hash: Hex
  next?: DensePosition
  work: Window[]
}
type Page = ScanPage
const maxTransactions = 20
const maxLogs = 256
type Source = ReceiptSource & ScanSource

// Receipt RPC has no offset. Work in canonical log-index order, including when the transport
// returns the array in reverse. Check contiguity across windows without sorting/copying the body.
// First index actual transfers; only then interpret mints (which may duplicate a later transfer),
// settle or invoke a full-receipt burn consumer. Neither pass publishes a partial block.
function window(r: Receipt, at: DensePosition, budget: number) {
  const length = r.logs.length
  const reverse = r.logs[0]!.logIndex > r.logs[length - 1]!.logIndex
  const get = (i: number) => r.logs[reverse ? length - 1 - i : i]!
  const base = get(0).logIndex
  const large = at.large ?? { hash: r.transactionHash, length, base, events: false }
  requireThat(
    large.hash === r.transactionHash &&
      large.length === length &&
      large.base === base &&
      at.offset < length,
    'Receipt checkpoint changed',
  )
  const end = Math.min(at.offset + budget, length)
  const logs: Receipt['logs'] = []

  for (let i = at.offset; i < end; i++) {
    const l = get(i)
    requireThat(l.logIndex === base + i, 'Invalid receipt log sequence')
    logs.push(l)
  }

  validateLogs(r, logs)
  const finished = end === length && large.events
  const work: Window = {
    receipt: r,
    logs,
    phase: large.events ? 'events' : 'transfers',
    settle: large.events && !at.offset,
    finished,
  }
  const next = finished
    ? undefined
    : {
        ...at,
        offset: end === length ? 0 : end,
        large: { ...large, events: large.events || end === length },
      }
  return { work, next }
}

async function dense(
  source: Source,
  p: Deployment,
  at: DensePosition,
  cached?: Receipt,
): Promise<Page> {
  const { block, hash } = at
  const count = await source.count(hash)
  requireThat(
    Number.isSafeInteger(count) &&
      (count > at.transaction || (!at.large && !at.transaction && count === 0)),
    'Bad transaction count',
  )
  const page: Page = { last: block, hash, work: [] }
  let i = at.transaction,
    remaining = maxLogs

  for (let n = 0; n < maxTransactions && remaining && i < count; n++) {
    const txHash = await source.transaction(hash, i)
    const r = await canonicalHeader(source, p.chainId, txHash, cached)
    requireThat(
      r && r.blockHash === hash && r.blockNumber === block && r.transactionIndex === i,
      'Dense transaction changed',
    )
    const position = i === at.transaction ? at : { block, hash, transaction: i, offset: 0 }

    if (position.large || r.logs.length > maxLogs) {
      const { work, next } = window(r, position, remaining)
      page.work.push(work)
      remaining -= work.logs.length

      if (next) return { ...page, next }
    } else {
      if (r.logs.length > remaining) break

      validateLogs(r)
      page.work.push({ receipt: r, logs: r.logs, phase: 'whole', settle: true, finished: true })
      remaining -= r.logs.length
    }

    i++
  }

  if (i < count) page.next = { block, hash, transaction: i, offset: 0 }

  return page
}

function matches(l: Log, other: Log) {
  return (
    l.logIndex === other.logIndex &&
    l.blockHash === other.blockHash &&
    l.blockNumber === other.blockNumber &&
    isAddressEqual(l.address, other.address) &&
    l.data === other.data &&
    l.topics.length === other.topics.length &&
    l.topics.every((topic, i) => topic === other.topics[i])
  )
}

export async function scanPlan(
  source: Source,
  p: Deployment,
  first: bigint,
  head: bigint,
  partial?: DensePosition,
  cached?: Receipt,
): Promise<Page> {
  if (partial) return dense(source, p, partial, cached)

  let last = head < first + 127n ? head : first + 127n

  for (let probe = 0; probe < 8; probe++) {
    const hash = await source.blockHash(last)
    requireThat(isHash(hash), 'Invalid block hash')
    let logs: readonly Log[] | undefined

    try {
      logs = await source.logs(first, last)
    } catch {
      // Even a one-block getLogs may exceed the provider's result limit.
    }

    if (logs && logs.length <= maxLogs) {
      requireThat(
        logs.every(
          (l) =>
            !l.removed &&
            l.transactionHash &&
            l.blockNumber !== null &&
            l.blockNumber >= first &&
            l.blockNumber <= last &&
            (isAddressEqual(l.address, p.token) ||
              isAddressEqual(l.address, p.controller) ||
              (isAddressEqual(l.address, Addresses.receivePolicyGuard) &&
                l.topics[1]?.toLowerCase() ===
                  '0x' + p.token.slice(2).toLowerCase().padStart(64, '0'))),
        ),
        'Invalid scan range',
      )
      const hashes = [...new Set(logs.map((l) => l.transactionHash!))]

      if (hashes.length <= maxTransactions) {
        const page: Page = { last, hash, work: [] }
        let size = 0

        for (const txHash of hashes) {
          const r = await canonicalHeader(source, p.chainId, txHash)
          requireThat(
            r && r.blockNumber >= first && r.blockNumber <= last,
            'Missing scanned receipt',
          )
          size += r.logs.length

          if (size > maxLogs) break

          validateLogs(r)
          requireThat(
            logs
              .filter((l) => l.transactionHash === txHash)
              .every((l) => r.logs.some((other) => matches(l, other))),
            'Scanned log missing from receipt',
          )
          page.work.push({ receipt: r, logs: r.logs, phase: 'whole', settle: true, finished: true })
        }

        if (size <= maxLogs) return page
      }
    }

    if (last === first) return dense(source, p, { block: first, hash, transaction: 0, offset: 0 })

    last = (first + last) / 2n
  }

  throw new Error('Scan range did not converge')
}
