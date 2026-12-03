import { Hono, type MiddlewareHandler } from 'hono'
import { zeroAddress, type Address, type Hex } from 'viem'
import type { Database, Sql } from '../../db/index.ts'
import type { AuthEnv } from '../identity/index.ts'
import { PaymentError } from './terms.ts'

/**
 * One owner-scoped activity feed: finalized token movements and payment requests in a single
 * keyset-paged list. A request and a movement become one item only when the request's verified
 * delivery identifies that exact log (or the single matching leg in the same transaction).
 * A shared hash, request ID or amount alone never merges two rows.
 *
 * Order (no clock is shared by request creation times and block numbers, so none is invented):
 * 1. Open requests, newest first by creation time.
 * 2. Finalized movements by (block, log) descending. A linked request sits on its movement.
 * 3. A resolved request without a linked movement sits directly below the next request of this
 *    wallet (by creation time) that has a linked movement, or at the top of tier 2 when there is
 *    none yet. Ties break by creation time, then ID.
 */
export const historyPageSize = 25

/** One more than a page proves whether an older page exists without a count query. */
const probe = historyPageSize + 1
const maxBlock = 9223372036854775807n
const maxLog = 2147483647
const noRequest = '00000000-0000-0000-0000-000000000000'
const uint64 = '(0|[1-9]\\d{0,18})'
const uuidText = '([\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12})'

/** Upper bound on an issued cursor's length, shared with web/payments/history.ts. */
export const maxCursorLength = 160

/**
 * `tier.anchorBlock.anchorLog.rank.createdMicros.tie.head.order`, decimal without leading
 * zeros. `head` is the finalized block the walk is pinned to (`n` before any pinned read).
 * `order` fingerprints every input that can move an existing entry: which requests are
 * terminal and which are linked to which log. Both are one-way, but neither has a recorded
 * time, so an older page cannot be recomputed as of the walk's start. A changed fingerprint
 * refuses the cursor instead of repeating seen entries or skipping unseen ones.
 */
const cursorPattern = new RegExp(
  `^([01])\\.${uint64}\\.(0|[1-9]\\d{0,9})\\.([01])\\.${uint64}\\.${uuidText}` +
    `\\.(n|${uint64})\\.([\\da-f]{16})$`,
)

export type HistoryCursor = {
  tier: 0 | 1
  anchorBlock: bigint
  anchorLog: number
  rank: 0 | 1
  createdMicros: bigint
  tie: string

  /** The walk's pinned finalized block; null before the wallet's first pinned read. */
  head: bigint | null

  /** Fingerprint of terminal and linked requests at `head` when the walk issued this cursor. */
  order: string
}

/** The entries above an issued cursor changed position; the client restarts from newest. */
export class HistoryChanged extends PaymentError {
  constructor() {
    super(409, 'History changed while paging; open the newest page')
  }
}

export type HistoryItem = {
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

export type HistoryPage = { block: string | null; items: HistoryItem[]; next: string | null }

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const invalidCursor = () => new PaymentError(400, 'Invalid history cursor')

/** Reject anything this server could not have issued. Never interpret a partial cursor. */
export function parseHistoryCursor(raw: string): HistoryCursor {
  const match = raw.length <= maxCursorLength ? cursorPattern.exec(raw) : null

  if (!match) throw invalidCursor()

  const [, tier, block, log, rank, micros, tie, head, , order] = match
  const cursor: HistoryCursor = {
    tier: Number(tier) as 0 | 1,
    anchorBlock: BigInt(block!),
    anchorLog: Number(log),
    rank: Number(rank) as 0 | 1,
    createdMicros: BigInt(micros!),
    tie: tie!,
    head: head === 'n' ? null : BigInt(head!),
    order: order!,
  }
  const movement = cursor.rank === 0
  const valid =
    cursor.anchorBlock <= maxBlock &&
    cursor.anchorLog <= maxLog &&
    cursor.createdMicros <= maxBlock &&
    (cursor.head === null || cursor.head <= maxBlock) &&
    (cursor.tier === 0
      ? cursor.rank === 1 && cursor.anchorBlock === 0n && cursor.anchorLog === 0
      : !movement || (cursor.createdMicros === 0n && cursor.tie === noRequest)) &&
    (movement || cursor.tie !== noRequest) &&
    (!movement || (cursor.head !== null && cursor.anchorBlock <= cursor.head))

  if (!valid) throw invalidCursor()

  return cursor
}

export function encodeHistoryCursor(c: HistoryCursor) {
  check(c.anchorBlock >= 0n, 'Negative cursor block')
  check(c.createdMicros >= 0n, 'Negative cursor timestamp')
  check(c.anchorLog >= 0, 'Negative cursor log index')
  const text = [
    c.tier,
    c.anchorBlock,
    c.anchorLog,
    c.rank,
    c.createdMicros,
    c.tie,
    c.head ?? 'n',
    c.order,
  ].join('.')
  const back = parseHistoryCursor(text)
  check(back.tie === c.tie, 'Cursor round trip tie')
  check(back.head === c.head, 'Cursor round trip head')
  check(back.order === c.order, 'Cursor round trip order')
  return text
}

type Row = {
  tier: number
  ab: string
  al: number
  rank: number
  cm: string
  tie: string
  op_id: string | null
  kind: string | null
  op_units: string | null
  state: string | null
  created_at: Date | null
  tx_hash: Hex | null
  log_index: number | null
  block_number: string | null
  direction: 'incoming' | 'outgoing' | null
  units: string | null
  counterparty: Address | null
}

// A request links to a movement through its own verified delivery. `exact` is the delivery's
// log itself; otherwise the transaction must contain exactly one leg of this wallet with the
// request's amount and direction. A movement claimed by two requests links to neither.
const linkSql = `ops AS (
  SELECT o.id,o.kind,o.units,o.recipient,o.controller,o.created_at,
    CASE o.state WHEN 'signed' THEN 'queued' WHEN 'settled' THEN 'finalized' ELSE o.state END
      AS state,
    o.state IN ('failed','expired','finalized','settled') AS terminal,
    d.tx_hash AS proof_hash,d.log_index AS proof_log,d.block_hash AS proof_block,
    d.actual_credited_address AS proof_address
  FROM operations o LEFT JOIN delivery_receipts d ON d.operation_id=o.id AND d.chain_id=o.chain_id
  WHERE o.chain_id=$1 AND o.token=$2 AND o.owner=$3 AND o.kind<>'corporate_deposit'),
legs AS (
  SELECT o.id,t.tx_hash,t.log_index,t.block_number,t.log_index=o.proof_log AS exact
  FROM ops o JOIN token_activity t ON t.chain_id=$1 AND t.token=$2 AND t.tx_hash=o.proof_hash
    AND t.block_hash=o.proof_block AND t.block_number<=$4::bigint AND t.units=o.units
    AND CASE o.kind
      WHEN 'deposit' THEN t.sender=$5 AND t.recipient=$3
      WHEN 'redemption' THEN t.sender=$3 AND t.recipient IN (o.controller,$5)
      ELSE t.sender=$3 AND t.recipient IN (o.recipient,o.proof_address) END),
chosen AS (
  SELECT id,tx_hash,log_index,block_number FROM (
    SELECT l.*,count(*) OVER (PARTITION BY l.id) AS candidates,
      bool_or(l.exact) OVER (PARTITION BY l.id) AS any_exact FROM legs l) c
  WHERE CASE WHEN any_exact THEN exact ELSE candidates=1 END),
links AS (
  SELECT id,tx_hash,log_index,block_number FROM (
    SELECT c.*,count(*) OVER (PARTITION BY c.tx_hash,c.log_index) AS claims FROM chosen c) c
  WHERE claims=1)`

// Every input that can move an existing entry between pages: which requests are terminal and
// which request is linked to which log at the pinned head. New requests open above every
// cursor and new movements stay above the pinned head, so neither changes this value.
const orderSql = `WITH ${linkSql} SELECT left(md5(
  coalesce((SELECT string_agg(id::text,',' ORDER BY id) FROM ops WHERE terminal),'')||'|'||
  coalesce((SELECT string_agg(id::text||':'||tx_hash::text||':'||log_index::text,','
    ORDER BY id) FROM links),'')),16) AS "order"`

const requestSql = `requests AS (
  SELECT r.* FROM (
    SELECT CASE WHEN o.terminal THEN 1 ELSE 0 END AS tier,
      CASE WHEN o.terminal THEN coalesce(a.block_number,${maxBlock}) ELSE 0 END AS ab,
      CASE WHEN o.terminal THEN coalesce(a.log_index,${maxLog}) ELSE 0 END AS al,
      1 AS rank,(extract(epoch FROM o.created_at)*1000000)::bigint AS cm,o.id AS tie
    FROM ops o LEFT JOIN LATERAL (
      SELECT l.block_number,l.log_index FROM links l JOIN ops n ON n.id=l.id
      WHERE (n.created_at,n.id)>(o.created_at,o.id) ORDER BY n.created_at,n.id LIMIT 1
    ) a ON o.terminal
    WHERE NOT EXISTS (SELECT FROM links l WHERE l.id=o.id)) r
  WHERE (r.tier,-r.ab,-r.al,r.rank,-r.cm,r.tie)
    >($6::int,-$7::bigint,-$8::int,$9::int,-$10::bigint,$11::uuid)
  ORDER BY r.tier,r.ab DESC,r.al DESC,r.cm DESC,r.tie LIMIT $12)`

// Two index scans (sender, recipient); a self transfer appears once.
const movementSql = (side: 'sender' | 'recipient') => `(SELECT t.tx_hash,t.log_index,
  t.block_number,t.sender,t.recipient,t.units FROM token_activity t
  WHERE t.chain_id=$1 AND t.token=$2 AND t.${side}=$3 AND t.block_number<=$4::bigint
  ${side === 'recipient' ? 'AND t.sender<>$3' : ''}
  AND ($6::int<1 OR (t.block_number,t.log_index)<($7::bigint,$8::int))
  ORDER BY t.block_number DESC,t.log_index DESC LIMIT $12)`

const pageSql = `WITH ${linkSql}, ${requestSql},
moves AS (${movementSql('sender')} UNION ALL ${movementSql('recipient')})
SELECT p.tier,p.ab::text AS ab,p.al,p.rank,p.cm::text AS cm,p.tie::text AS tie,
  o.id::text AS op_id,o.kind,o.units::text AS op_units,o.state,o.created_at,
  p.tx_hash,p.log_index,p.block_number::text AS block_number,
  CASE WHEN p.tx_hash IS NULL THEN NULL WHEN p.recipient=$3 THEN 'incoming' ELSE 'outgoing' END
    AS direction,
  p.units::text AS units,
  CASE WHEN p.recipient=$3 THEN p.sender ELSE p.recipient END AS counterparty
FROM (
  SELECT 1 AS tier,m.block_number AS ab,m.log_index AS al,0 AS rank,0::bigint AS cm,
    '${noRequest}'::uuid AS tie,l.id AS op_id,m.tx_hash,m.log_index,m.block_number,
    m.sender,m.recipient,m.units
  FROM moves m LEFT JOIN links l ON l.tx_hash=m.tx_hash AND l.log_index=m.log_index
  UNION ALL
  SELECT r.tier,r.ab,r.al,r.rank,r.cm,r.tie,r.tie,NULL,NULL,NULL,NULL,NULL,NULL FROM requests r
) p LEFT JOIN ops o ON o.id=p.op_id
ORDER BY p.tier,p.ab DESC,p.al DESC,p.rank,p.cm DESC,p.tie LIMIT $12`

function item(row: Row): HistoryItem {
  const request =
    row.op_id === null
      ? null
      : {
          id: row.op_id,
          kind: row.kind!,
          units: row.op_units!,
          state: row.state!,
          createdAt: row.created_at!.toISOString(),
        }
  const movement =
    row.tx_hash === null
      ? null
      : {
          hash: row.tx_hash,
          logIndex: String(row.log_index),
          block: row.block_number!,
          direction: row.direction!,
          units: row.units!,
          counterparty: row.counterparty!,
        }
  check(request || movement, 'Empty history row')
  check(!request || !movement || request.units === movement.units, 'Linked units differ')
  return {
    key: request ? `op:${request.id}` : `log:${movement!.hash}:${movement!.logIndex}`,
    request,
    movement,
  }
}

const first = {
  tier: 0,
  anchorBlock: 0n,
  anchorLog: 0,
  rank: 0,
  createdMicros: 0n,
  tie: noRequest,
} as const

/**
 * Read one page inside the caller's transaction. `head` is the wallet's current pinned
 * finalized block; null shows requests only. `before` is a cursor from a previous page; null
 * reads the newest. An older page reads at the cursor's own head, so later movements never
 * enter it, and throws HistoryChanged when an existing entry may have moved across the cursor.
 */
export async function historyPage(
  tx: Sql,
  scope: { chainId: number; token: Address; owner: Address },
  head: bigint | null,
  before: HistoryCursor | null,
): Promise<HistoryPage> {
  const at = before ? before.head : head

  // A cursor pinned above the wallet's current block was not issued for this wallet.
  if (at !== null && (head === null || at > head)) throw invalidCursor()

  const link = [
    scope.chainId,
    scope.token.toLowerCase(),
    scope.owner,
    at === null ? '-1' : String(at),
    zeroAddress,
  ]
  const {
    rows: [state],
  } = await tx.query<{ order: string }>(orderSql, link)
  check(state, 'History order fingerprint')
  check(/^[\da-f]{16}$/.test(state.order), 'History order fingerprint')

  if (before && before.order !== state.order) throw new HistoryChanged()

  // The first page compares against a key below every real key (tier -1).
  const c = before ?? first
  const { rows } = await tx.query<Row>(pageSql, [
    ...link,
    before ? c.tier : -1,
    String(c.anchorBlock),
    c.anchorLog,
    c.rank,
    String(c.createdMicros),
    c.tie,
    probe,
  ])
  check(rows.length <= probe, 'History page exceeded its bound')
  const shown = rows.slice(0, historyPageSize)
  const last = shown.at(-1)
  const next =
    rows.length > historyPageSize && last
      ? encodeHistoryCursor({
          tier: last.tier as 0 | 1,
          anchorBlock: BigInt(last.ab),
          anchorLog: last.al,
          rank: last.rank as 0 | 1,
          createdMicros: BigInt(last.cm),
          tie: last.tie,
          head: at,
          order: state.order,
        })
      : null
  const items = shown.map(item)
  check(new Set(items.map((i) => i.key)).size === items.length, 'Duplicate history key')
  return { block: at === null ? null : String(at), items, next }
}

/** The wallet's pinned finalized block, or null before its first block-pinned balance read. */
export async function pinnedBlock(
  tx: Sql,
  scope: { chainId: number; token: Address },
  owner: Address,
) {
  const {
    rows: [at],
  } = await tx.query<{ block: string }>(
    `SELECT block_number::text AS block FROM wallet_blocks
    WHERE chain_id=$1 AND token=$2 AND owner=$3`,
    [scope.chainId, scope.token.toLowerCase(), owner],
  )
  return at ? BigInt(at.block) : null
}

/**
 * `GET /api/wallet/history[?before=cursor]`: one page, owner-scoped by the wallet session.
 * Only `before` is accepted. An older page stays pinned to the block its walk started at;
 * 409 means an entry changed status since the walk started, so the client reopens newest.
 */
export function historyRoutes(
  db: Database,
  scope: { chainId: number; token: Address },
  requireWallet: MiddlewareHandler<AuthEnv>,
) {
  const app = new Hono<AuthEnv>()
  app.get('/api/wallet/history', requireWallet, async (c) => {
    const query = c.req.queries()
    const raw = query.before

    if (Object.keys(query).some((n) => n !== 'before') || (raw && raw.length !== 1))
      return c.json({ error: 'Only one before cursor is accepted' }, 400)

    let before: HistoryCursor | null = null

    try {
      before = raw ? parseHistoryCursor(raw[0]!) : null
    } catch (error) {
      if (error instanceof PaymentError) return c.json({ error: error.message }, 400)

      throw error
    }

    const owner = c.get('wallet') as Address
    let page: HistoryPage

    try {
      page = await db.transaction(async (tx) => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        return historyPage(tx, { ...scope, owner }, await pinnedBlock(tx, scope, owner), before)
      })
    } catch (error) {
      if (error instanceof PaymentError) return c.json({ error: error.message }, error.status)

      throw error
    }

    return c.json({ owner, chainId: scope.chainId, token: scope.token, ...page })
  })
  return app
}
