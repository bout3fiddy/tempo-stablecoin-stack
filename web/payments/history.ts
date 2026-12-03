import { zeroAddress, type Address, type Hex } from 'viem'
import {
  address,
  choice,
  fields,
  hex,
  list,
  record,
  requireThat,
  text,
  uint,
  uuid,
} from '../values'
import { tokenUnits, wholeCents, type TokenUnits } from '../../shared/units'

/**
 * The wallet's single activity feed, paged by the server (`server/payments/history.ts`).
 * A request and a chain movement arrive as one item only when the server proved that the
 * request's verified delivery is that log. This module never merges, splits or reorders items.
 */
export const historyPageSize = 25

/**
 * Rolling cursor window: the cursors of the newest-side pages beyond this many are forgotten,
 * so memory stays bounded while Older still reaches every entry. Newest always works; Newer
 * stops at the oldest page still remembered.
 */
export const maxHistoryCursors = 64

/** Shown when the server refuses a cursor (409) because an entry changed status mid-walk. */
export const historyChanged =
  'Entries changed status since these pages opened. Open the newest page to page again.'

const states = [
  'prepared',
  'funded',
  'queued',
  'submitted',
  'unknown',
  'burned',
  'finalized',
  'failed',
  'expired',
] as const
const uint64 = '(0|[1-9]\\d{0,18})'
const uuidText = '[\\da-f]{8}(-[\\da-f]{4}){3}-[\\da-f]{12}'

/** `tier.anchorBlock.anchorLog.rank.createdMicros.uuid.head.order`, as the server issues. */
const cursorPattern = new RegExp(
  `^[01]\\.${uint64}\\.(0|[1-9]\\d{0,9})\\.[01]\\.${uint64}\\.${uuidText}` +
    `\\.(n|${uint64})\\.[\\da-f]{16}$`,
)
const maxCursorLength = 160

export type HistoryRequest = {
  id: string
  kind: 'deposit' | 'transfer' | 'redemption'
  units: TokenUnits
  state: (typeof states)[number]
  createdAt: string
}
export type HistoryMovement = {
  hash: Hex
  logIndex: bigint
  block: bigint
  direction: 'incoming' | 'outgoing'
  units: TokenUnits
  counterparty: Address
}
export type HistoryItem = {
  key: string
  request: HistoryRequest | null
  movement: HistoryMovement | null
}
export type HistoryPage = { block: bigint | null; items: HistoryItem[]; next: string | null }

/** An opaque server cursor. Checked for shape only; the server decides its meaning. */
export function historyCursor(value: unknown) {
  const s = text(value, maxCursorLength)
  requireThat(cursorPattern.test(s), 'Invalid history cursor.')
  return s
}

function request(raw: unknown): HistoryRequest {
  const r = fields(raw, 'id kind units state createdAt')
  const createdAt = text(r.createdAt, 32)
  requireThat(
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(createdAt),
    'Invalid request time.',
  )
  requireThat(Number.isFinite(Date.parse(createdAt)), 'Invalid request time.')
  const id = uuid(r.id)
  const kind = choice(r.kind, ['deposit', 'transfer', 'redemption'])
  const units = tokenUnits(uint(r.units))

  // A bank amount is shown in whole cents (unitsToCents); one that is not is malformed.
  requireThat(kind === 'transfer' || wholeCents(units), 'Bank amount is not whole cents.')
  return { id, kind, units, state: choice(r.state, states), createdAt }
}

function movement(raw: unknown, head: bigint): HistoryMovement {
  const m = fields(raw, 'hash logIndex block direction units counterparty')
  const block = uint(m.block)
  requireThat(block <= head, 'History exceeds finalized head.')
  return {
    hash: hex(m.hash, 32),
    logIndex: uint(m.logIndex, 2n ** 31n - 1n),
    block,
    direction: choice(m.direction, ['incoming', 'outgoing']),
    units: tokenUnits(uint(m.units)),
    counterparty: m.counterparty === zeroAddress ? zeroAddress : address(m.counterparty),
  }
}

export function keyOf(r: HistoryRequest | null, m: HistoryMovement | null) {
  return r ? `op:${r.id}` : `log:${m!.hash}:${m!.logIndex}`
}

function item(raw: unknown, head: bigint | null): HistoryItem {
  const o = fields(raw, 'key request movement')
  const r = o.request === null ? null : request(o.request)
  requireThat(o.movement === null || head !== null, 'Movement without a finalized block.')
  const m = o.movement === null ? null : movement(o.movement, head!)
  requireThat(r || m, 'Empty history entry.')
  requireThat(!r || !m || r.units === m.units, 'Linked request and movement differ.')

  // The key is derived here, never trusted: it decides what the list treats as one entry.
  requireThat(o.key === keyOf(r, m), 'History key does not match its entry.')
  return { key: keyOf(r, m), request: r, movement: m }
}

function strictlyDescending(prev: HistoryMovement, next: HistoryMovement) {
  if (prev.block > next.block) return true

  return prev.block === next.block && prev.logIndex > next.logIndex
}

/** Validate one page. Movements must be in chain order; every key appears once. */
export function historyPage(raw: unknown, block: bigint | null): HistoryPage {
  const o = record(raw)
  requireThat(
    (o.block === null ? null : uint(o.block)) === block,
    'History is pinned to a different block.',
  )
  const items = list(o.items, historyPageSize).map((i) => item(i, block))
  const keys = new Set(items.map((i) => i.key))
  requireThat(keys.size === items.length, 'Duplicate history entry.')
  const order = items.flatMap((i) => (i.movement ? [i.movement] : []))
  requireThat(
    order.every((m, n) => n === 0 || strictlyDescending(order[n - 1]!, m)),
    'History movements are out of order.',
  )
  const next = o.next === null ? null : historyCursor(o.next)
  requireThat(next === null || items.length === historyPageSize, 'Short page with a cursor.')
  return { block, items, next }
}

/**
 * Paging state. Page 0 is the live first page from the wallet snapshot; page n ≥ 1 is the page
 * opened with `cursors[n - 1 - dropped]` and stays fixed (older keys only, pinned block) while
 * new records arrive. `dropped` counts forgotten newest-side cursors, so
 * `page === dropped + cursors.length`. `baseline` holds the first-page keys the user has seen;
 * newer keys are announced, not hidden.
 */
export type HistoryView = {
  page: number
  cursors: string[]
  dropped: number
  older: HistoryPage | null
  loading: boolean
  error: string
  baseline: string[] | null
}

export const initialHistory: HistoryView = {
  page: 0,
  cursors: [],
  dropped: 0,
  older: null,
  loading: false,
  error: '',
  baseline: null,
}

/** The view after opening the page that `cursor` leads to; the window forgets its newest end. */
export function openedOlder(view: HistoryView, cursor: string, page: HistoryPage) {
  requireThat(view.page === view.dropped + view.cursors.length, 'History window drifted.')
  const cursors = [...view.cursors, cursor]
  const forget = Math.max(0, cursors.length - maxHistoryCursors)
  return {
    page: view.page + 1,
    cursors: cursors.slice(forget),
    dropped: view.dropped + forget,
    older: page,
  }
}

/** The cursor that reopens the next newer page, or null when that cursor was forgotten. */
export function newerCursor(view: HistoryView) {
  return view.page > 1 && view.cursors.length >= 2 ? view.cursors.at(-2)! : null
}

/** First-page keys the user has not seen yet (bounded by the page size). */
export function arrivals(view: HistoryView, first: HistoryPage | null) {
  if (!first || !view.baseline) return []

  const seen = new Set(view.baseline)
  return first.items.filter((i) => !seen.has(i.key)).map((i) => i.key)
}

/** The cursor that opens the next older page, or null at the end of the history. */
export function olderCursor(view: HistoryView, first: HistoryPage | null) {
  const shown = view.page === 0 ? first : view.older
  return shown?.next ?? null
}
