// An independent model of the unified wallet history (server/payments/history.ts), for the S8
// history properties. It reads the raw ledger tables (operations, delivery
// receipts, token activity, wallet pins), never the history SQL, and states the documented feed:
//
//   - a request and a movement are one item only when the request's verified delivery names that
//     exact log, or the one leg of this wallet in the delivery's transaction with the request's
//     amount and direction; a leg claimed by two requests links to neither;
//   - order: open requests newest first; then finalized movements by (block, log) descending, a
//     linked request on its movement; a resolved unlinked request directly below the next request
//     (by creation) that has a linked movement, or at the top of the movements when there is none;
//     ties by creation time, then ID;
//   - only this owner's requests (never a corporate deposit), only movements at or below the
//     wallet's pinned block (none before its first pinned read), a self transfer once;
//   - pages of 25, every page full but the last, each with the cursor of its last item;
//   - the order fingerprint: which requests are terminal and which request is linked to which log.
import { createHash } from 'node:crypto'
import { zeroAddress, type Address, type Hex } from 'viem'
import type { Sql } from '../../../db/index.ts'

export const pageSize = 25
const maxBlock = 9223372036854775807n
const maxLog = 2147483647
export const noRequest = '00000000-0000-0000-0000-000000000000'
const terminalStates = new Set(['failed', 'expired', 'finalized', 'settled'])

export interface Scope {
  chainId: number
  token: Address
}

export interface ModelOp {
  id: string
  kind: string
  units: string
  recipient: Address
  controller: Address
  /** Ledger state (signed, settled, ...). */
  state: string
  createdMicros: bigint
  /** As the service renders it: the driver's Date, in ISO form. */
  createdAt: string
  delivery: { tx: Hex; log: number; blockHash: Hex; credited: Address | null } | null
}

export interface ModelActivity {
  tx: Hex
  log: number
  block: bigint
  blockHash: Hex
  sender: Address
  recipient: Address
  units: string
}

/** One owner's slice of the ledger at a pinned block (null: before any pinned read). */
export interface Ledger {
  owner: Address
  head: bigint | null
  ops: ModelOp[]
  /** Every indexed movement of the token (any wallet, any block): the model filters. */
  activity: ModelActivity[]
}

export interface Item {
  key: string
  request: { id: string; kind: string; units: string; state: string; createdAt: string } | null
  movement: {
    hash: Hex
    logIndex: string
    block: string
    direction: 'incoming' | 'outgoing'
    units: string
    counterparty: Address
  } | null
}

export interface Page {
  block: string | null
  items: Item[]
  next: string | null
}

interface Keyed {
  tier: number
  ab: bigint
  al: number
  rank: number
  cm: bigint
  tie: string
  item: Item
}

const publicState = (s: string) => (s === 'signed' ? 'queued' : s === 'settled' ? 'finalized' : s)

/** The links: request id -> its movement (tx, log, block). */
export function links(l: Ledger): Map<string, ModelActivity> {
  if (l.head === null) return new Map()

  const head = l.head
  const chosen = new Map<string, ModelActivity>()

  for (const o of l.ops) {
    const d = o.delivery

    if (!d) continue

    const legs = l.activity.filter((t) => {
      if (t.tx !== d.tx || t.blockHash !== d.blockHash || t.block > head || t.units !== o.units)
        return false

      if (o.kind === 'deposit') return t.sender === zeroAddress && t.recipient === l.owner

      if (o.kind === 'redemption')
        return t.sender === l.owner && (t.recipient === o.controller || t.recipient === zeroAddress)

      return t.sender === l.owner && (t.recipient === o.recipient || t.recipient === d.credited)
    })
    const exact = legs.filter((t) => t.log === d.log)
    const pick = exact.length ? exact : legs.length === 1 ? legs : []

    if (pick.length === 1) chosen.set(o.id, pick[0]!)
  }

  const claims = new Map<string, number>()

  for (const t of chosen.values())
    claims.set(`${t.tx}:${t.log}`, (claims.get(`${t.tx}:${t.log}`) ?? 0) + 1)

  return new Map([...chosen].filter(([, t]) => claims.get(`${t.tx}:${t.log}`) === 1))
}

/** The order fingerprint the server puts in every cursor of a walk pinned at `l.head`. */
export function fingerprint(l: Ledger): string {
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const terminal = l.ops
    .filter((o) => terminalStates.has(o.state))
    .map((o) => o.id)
    .sort(byId)
  const linked = [...links(l)]
    .sort(([a], [b]) => byId(a, b))
    .map(([id, t]) => `${id}:${t.tx}:${t.log}`)
  return createHash('md5')
    .update(`${terminal.join(',')}|${linked.join(',')}`)
    .digest('hex')
    .slice(0, 16)
}

function request(o: ModelOp): NonNullable<Item['request']> {
  return {
    id: o.id,
    kind: o.kind,
    units: o.units,
    state: publicState(o.state),
    createdAt: o.createdAt,
  }
}

function compare(a: Keyed, b: Keyed) {
  const c =
    a.tier - b.tier ||
    (a.ab === b.ab ? 0 : a.ab > b.ab ? -1 : 1) ||
    b.al - a.al ||
    a.rank - b.rank ||
    (a.cm === b.cm ? 0 : a.cm > b.cm ? -1 : 1)

  return c || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0)
}

function keyed(l: Ledger): Keyed[] {
  const linked = links(l)
  const byOp = new Map(l.ops.map((o) => [o.id, o]))
  const linkOf = new Map<string, string>()

  for (const [id, t] of linked) linkOf.set(`${t.tx}:${t.log}`, id)

  const out: Keyed[] = []

  if (l.head !== null) {
    const head = l.head
    const seen = new Set<string>()

    for (const t of l.activity) {
      if (t.block > head || (t.sender !== l.owner && t.recipient !== l.owner)) continue

      if (seen.has(`${t.tx}:${t.log}`)) continue

      seen.add(`${t.tx}:${t.log}`)
      const incoming = t.recipient === l.owner
      const id = linkOf.get(`${t.tx}:${t.log}`)
      const op = id === undefined ? undefined : byOp.get(id)
      out.push({
        tier: 1,
        ab: t.block,
        al: t.log,
        rank: 0,
        cm: 0n,
        tie: noRequest,
        item: {
          key: op ? `op:${op.id}` : `log:${t.tx}:${t.log}`,
          request: op ? request(op) : null,
          movement: {
            hash: t.tx,
            logIndex: String(t.log),
            block: String(t.block),
            direction: incoming ? 'incoming' : 'outgoing',
            units: t.units,
            counterparty: incoming ? t.sender : t.recipient,
          },
        },
      })
    }
  }

  // Requests by creation, for the anchor of each resolved unlinked request.
  const created = [...l.ops].sort((a, b) =>
    a.createdMicros === b.createdMicros
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.createdMicros < b.createdMicros
        ? -1
        : 1,
  )

  for (const [i, o] of created.entries()) {
    if (linked.has(o.id)) continue

    const terminal = terminalStates.has(o.state)
    let ab = 0n
    let al = 0

    if (terminal) {
      const next = created.slice(i + 1).find((n) => linked.has(n.id))
      const t = next && linked.get(next.id)!
      ab = t ? t.block : maxBlock
      al = t ? t.log : maxLog
    }

    out.push({
      tier: terminal ? 1 : 0,
      ab,
      al,
      rank: 1,
      cm: o.createdMicros,
      tie: o.id,
      item: { key: `op:${o.id}`, request: request(o), movement: null },
    })
  }

  return out.sort(compare)
}

/** Every item of the owner's history, newest first. */
export function items(l: Ledger): Item[] {
  return keyed(l).map((k) => k.item)
}

/** The pages a walk from newest reads, with the cursors the server issues. */
export function pages(l: Ledger): Page[] {
  const all = keyed(l)
  const order = fingerprint(l)
  const block = l.head === null ? null : String(l.head)
  const out: Page[] = []

  for (let at = 0; at === 0 || at < all.length; at += pageSize) {
    const shown = all.slice(at, at + pageSize)
    const last = shown.at(-1)
    const next =
      at + pageSize < all.length && last
        ? [last.tier, last.ab, last.al, last.rank, last.cm, last.tie, l.head ?? 'n', order].join(
            '.',
          )
        : null
    out.push({ block, items: shown.map((k) => k.item), next })
  }

  return out
}

/**
 * The page an issued cursor opens: the model's items after the cursor's position, at the
 * ledger's head (the caller evaluates the ledger at the cursor's own head).
 */
export function pageAfter(l: Ledger, cursor: string): Page {
  const [tier, ab, al, rank, cm, tie] = cursor.split('.')
  const at: Keyed = {
    tier: Number(tier),
    ab: BigInt(ab!),
    al: Number(al),
    rank: Number(rank),
    cm: BigInt(cm!),
    tie: tie!,
    item: { key: '', request: null, movement: null },
  }
  const after = keyed(l).filter((k) => compare(k, at) > 0)
  const shown = after.slice(0, pageSize)
  const last = shown.at(-1)
  return {
    block: l.head === null ? null : String(l.head),
    items: shown.map((k) => k.item),
    next:
      after.length > pageSize && last
        ? [
            last.tier,
            last.ab,
            last.al,
            last.rank,
            last.cm,
            last.tie,
            l.head ?? 'n',
            fingerprint(l),
          ].join('.')
        : null,
  }
}

/** The order fingerprint a cursor carries. */
export const cursorOrder = (cursor: string) => cursor.split('.').at(-1)!

/** The owner's slice of the ledger as it stands, from the raw tables. */
export async function readLedger(tx: Sql, scope: Scope, owner: Address): Promise<Ledger> {
  const token = scope.token.toLowerCase()
  const { rows: pin } = await tx.query<{ block: string }>(
    `SELECT block_number::text AS block FROM wallet_blocks
    WHERE chain_id=$1 AND token=$2 AND owner=$3`,
    [scope.chainId, token, owner],
  )
  const { rows: ops } = await tx.query<{
    id: string
    kind: string
    units: string
    recipient: Address
    controller: Address
    state: string
    created_at: Date
    micros: string
    tx: Hex | null
    log: number | null
    block_hash: Hex | null
    credited: Address | null
  }>(
    `SELECT o.id::text,o.kind,o.units::text,o.recipient,o.controller,o.state,o.created_at,
    (extract(epoch FROM o.created_at)*1000000)::bigint::text AS micros,
    e.tx_hash AS tx,e.log_index AS log,e.block_hash,d.actual_credited_address AS credited
    FROM operations o LEFT JOIN finalized_deliveries d ON d.operation_id=o.id
    LEFT JOIN finalized_events e ON e.id=d.event_id AND e.chain_id=o.chain_id
    WHERE o.chain_id=$1 AND o.token=$2 AND o.owner=$3 AND o.kind<>'corporate_deposit' ORDER BY o.id`,
    [scope.chainId, token, owner],
  )
  const { rows: activity } = await tx.query<{
    tx: Hex
    log: number
    block: string
    block_hash: Hex
    sender: Address
    recipient: Address
    units: string
  }>(
    `SELECT tx_hash AS tx,log_index AS log,block_number::text AS block,block_hash,sender,
    recipient,units::text FROM token_activity WHERE chain_id=$1 AND token=$2
    AND (sender=$3 OR recipient=$3) ORDER BY block_number,tx_hash,log_index`,
    [scope.chainId, token, owner],
  )
  return {
    owner,
    head: pin[0] ? BigInt(pin[0].block) : null,
    ops: ops.map((o) => ({
      id: o.id,
      kind: o.kind,
      units: o.units,
      recipient: o.recipient,
      controller: o.controller,
      state: o.state,
      createdMicros: BigInt(o.micros),
      createdAt: o.created_at.toISOString(),
      delivery:
        o.tx === null
          ? null
          : { tx: o.tx, log: o.log!, blockHash: o.block_hash!, credited: o.credited },
    })),
    activity: activity.map((t) => ({ ...t, block: BigInt(t.block), blockHash: t.block_hash })),
  }
}

/** An entity of the feed: a request by its ID, or a movement by its log. */
export function entities(item: Item): string[] {
  return [
    ...(item.request ? [`op:${item.request.id}`] : []),
    ...(item.movement ? [`log:${item.movement.hash}:${item.movement.logIndex}`] : []),
  ]
}
