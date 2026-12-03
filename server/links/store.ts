import { toHex, zeroAddress, type Address, type Hex } from 'viem'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { address, canonical, invalid, PaymentError, requestKey } from '../payments/terms.ts'
import { fencedOperation } from '../storage/fence.ts'
import { linkIdPattern, paidOutcomes } from './checkout.ts'

/** Owner pages: one more row than shown proves an older page exists without a count. */
export const linkPageSize = 20
export const receivedPageSize = 20

/** Deliveries listed on one link's details; a link fills once, so more is already review. */
const deliveryLimit = 20

/** Bounded per-owner storage and work: open links and links ever created. */
export const maxOpenLinks = 50
export const maxLinks = 2000

export const expiryChoices = { '1h': 3600, '24h': 86_400, '7d': 604_800 } as const
export type ExpiryChoice = keyof typeof expiryChoices

export type LinkStatus = 'open' | 'pending' | 'filled' | 'expired' | 'review'

type Row = {
  id: string
  owner: Address
  chain_id: string
  token: Address
  recipient: Address
  units: string
  memo: Hex
  created_at: Date
  expires_at: Date
  status: LinkStatus
  payer_status: LinkStatus
  review: string
}

// Derived, never stored: a recorded fill wins; any other finalized delivery needs the owner's
// review; a live checkout is pending (a finalized operation stays pending until the scanner
// records its delivery); then the clock decides between open and expired. $2 is now. Once the
// link has expired, a checkout that retirement left unresolved (fence.ts) no longer reads as
// pending: it can never settle on its own, so the owner reviews it and payers see it expired.
const live = `o.state NOT IN ('expired','failed') AND NOT (o.state='prepared' AND o.expires_at<=$2)
    AND NOT (l.expires_at<=$2 AND ${fencedOperation('o')})`
const statusSql = `CASE
  WHEN EXISTS (SELECT FROM link_deliveries d WHERE d.link_id=l.id AND d.outcome='filled')
    THEN 'filled'
  WHEN EXISTS (SELECT FROM link_deliveries d WHERE d.link_id=l.id) THEN 'review'
  WHEN EXISTS (SELECT FROM operation_links ol JOIN operations o ON o.id=ol.operation_id
    WHERE ol.link_id=l.id AND ${live}) THEN 'pending'
  WHEN l.expires_at<=$2 AND EXISTS (SELECT FROM operation_links ol JOIN operations o
    ON o.id=ol.operation_id WHERE ol.link_id=l.id AND ${fencedOperation('o')}) THEN 'review'
  WHEN l.expires_at<=$2 THEN 'expired'
  ELSE 'open' END`

// What a payer sees: a delivery that did not pay the link (paidOutcomes) leaves it payable,
// so a stray partial payment carrying the public memo cannot block the real one.
const payerStatusSql = `CASE
  WHEN EXISTS (SELECT FROM link_deliveries d WHERE d.link_id=l.id AND d.outcome='filled')
    THEN 'filled'
  WHEN EXISTS (SELECT FROM link_deliveries d WHERE d.link_id=l.id
    AND d.outcome IN ${paidOutcomes}) THEN 'review'
  WHEN EXISTS (SELECT FROM operation_links ol JOIN operations o ON o.id=ol.operation_id
    WHERE ol.link_id=l.id AND ${live}) THEN 'pending'
  WHEN l.expires_at<=$2 THEN 'expired'
  ELSE 'open' END`

const columns = `l.id,l.owner,l.chain_id::text,l.token,l.recipient,l.units::text,l.memo,
  l.created_at,l.expires_at,${statusSql} AS status,${payerStatusSql} AS payer_status,
  (SELECT count(*) FROM link_deliveries d WHERE d.link_id=l.id AND d.outcome<>'filled')::text
    AS review`

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function ownerLink(row: Row) {
  check(linkIdPattern.test(row.id), 'Invalid stored link ID')
  check(/^0x[\da-f]{64}$/.test(row.memo), 'Invalid stored link memo')
  return {
    id: row.id,
    path: `/pay/${row.id}`,
    chainId: Number(row.chain_id),
    token: row.token,
    recipient: row.recipient,
    units: row.units,
    memo: row.memo,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    status: row.status,
    reviewCount: row.review,
  }
}

/** Only what a payer needs to check and pay: no owner history, payers or receipts. */
function publicLink(row: Row) {
  check(linkIdPattern.test(row.id), 'Invalid stored link ID')
  check(BigInt(row.units) > 0n, 'Invalid stored link units')
  return {
    id: row.id,
    chainId: Number(row.chain_id),
    token: row.token,
    recipient: row.recipient,
    units: row.units,
    memo: row.memo,
    expiresAt: row.expires_at.toISOString(),
    status: row.payer_status === 'filled' ? 'paid' : row.payer_status,
  }
}

/** `before` cursors: `createdMillis.id` for links, `block.logIndex` for received payments. */
function linkCursor(raw: string | null) {
  if (raw === null) return null

  const match = raw.length <= 48 ? /^(0|[1-9]\d{0,14})\.([A-Za-z0-9_-]{22})$/.exec(raw) : null

  if (!match) throw new PaymentError(400, 'Invalid link cursor')

  const created = new Date(Number(match[1]))
  check(Number.isFinite(+created), 'Invalid link cursor timestamp')
  check(linkIdPattern.test(match[2]!), 'Invalid link cursor ID')
  return { created, id: match[2]! }
}

function receivedCursor(raw: string | null) {
  if (raw === null) return null

  const match = raw.length <= 40 ? /^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,9})$/.exec(raw) : null

  if (!match || BigInt(match[1]!) >= 2n ** 63n || Number(match[2]) > 2 ** 31 - 1)
    throw new PaymentError(400, 'Invalid received cursor')

  const log = Number(match[2])
  check(BigInt(match[1]!) >= 0n, 'Negative received cursor block')
  check(Number.isSafeInteger(log), 'Invalid received cursor log')
  check(log >= 0, 'Negative received cursor log')
  return { block: match[1]!, log }
}

export interface LinksConfig {
  db: Database
  chainId: number
  token: Address
  runtime: Pick<Runtime, 'clock' | 'entropy'>
}

export function createLinks(config: LinksConfig) {
  const { db, chainId, runtime } = config
  const token = address(config.token)
  const now = () => new Date(runtime.clock.now())

  check(Number.isSafeInteger(chainId), 'Invalid link deployment')
  check(chainId > 0, 'Invalid link deployment')

  async function readLink(tx: Sql, id: string, t: Date) {
    check(linkIdPattern.test(id), 'Invalid link lookup ID')
    check(Number.isFinite(+t), 'Invalid link lookup time')
    const { rows } = await tx.query<Row>(`SELECT ${columns} FROM payment_links l WHERE l.id=$1`, [
      id,
      t,
    ])
    return rows[0] ?? null
  }

  function terms(body: Record<string, unknown>, owner: Address) {
    if (Object.keys(body).some((k) => k !== 'amount' && k !== 'expiresIn'))
      throw invalid('link fields')

    const choice = body.expiresIn

    if (typeof choice !== 'string' || !Object.hasOwn(expiryChoices, choice)) throw invalid('expiry')

    // The exact TIP-20 transfer amount: positive, six decimals, within supply bounds.
    const { units } = canonical('transfer', { amount: body.amount, recipient: owner }, owner)
    return { units, seconds: expiryChoices[choice as ExpiryChoice] }
  }

  return {
    async create(wallet: string, key: string, body: Record<string, unknown>) {
      const owner = address(wallet)
      const requested = terms(body, owner)
      const request = requestKey(key)

      return db.transaction(async (tx) => {
        await lock(tx, `payment-links:owner:${owner}`)
        const t = now()
        const {
          rows: [old],
        } = await tx.query<Row & { seconds: string }>(
          `SELECT ${columns},extract(epoch FROM l.expires_at-l.created_at)::text AS seconds
          FROM payment_links l WHERE l.owner=$1 AND l.request_key=$3`,
          [owner, t, request],
        )

        if (old) {
          if (old.units !== requested.units || Number(old.seconds) !== requested.seconds)
            throw new PaymentError(409, 'Idempotency key already used with different terms')

          return ownerLink(old)
        }

        const {
          rows: [counts],
        } = await tx.query<{ open: string; total: string }>(
          `SELECT count(*) FILTER (WHERE l.expires_at>$2 AND NOT EXISTS (SELECT FROM
            link_deliveries d WHERE d.link_id=l.id AND d.outcome='filled'))::text AS open,
          count(*)::text AS total FROM payment_links l WHERE l.owner=$1`,
          [owner, t],
        )

        if (Number(counts!.open) >= maxOpenLinks)
          throw new PaymentError(429, 'Open payment link limit reached')

        if (Number(counts!.total) >= maxLinks)
          throw new PaymentError(429, 'Payment link storage limit reached')

        const id = Buffer.from(runtime.entropy.bytes(16)).toString('base64url')
        const memo = toHex(runtime.entropy.bytes(32))
        check(linkIdPattern.test(id), 'Invalid link entropy')
        check(/^0x[\da-f]{64}$/.test(memo), 'Invalid link entropy')
        check(BigInt(memo) !== 0n, 'Invalid link entropy')

        await tx.query(
          `INSERT INTO payment_links(id,owner,request_key,chain_id,token,recipient,units,memo,
          created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$2,$6,$7,$8,$9)`,
          [
            id,
            owner,
            request,
            chainId,
            token,
            requested.units,
            memo,
            t,
            new Date(+t + requested.seconds * 1000),
          ],
        )
        const created = await readLink(tx, id, t)
        check(created, 'Missing created payment link')
        check(created.owner === owner, 'Missing created payment link')
        check(created.memo === memo, 'Missing created payment link')

        return ownerLink(created)
      })
    },

    async list(wallet: string, before: string | null) {
      const owner = address(wallet)
      const cursor = linkCursor(before)
      const { rows } = await db.transaction((tx) =>
        tx.query<Row>(
          `SELECT ${columns} FROM payment_links l WHERE l.owner=$1
          AND l.chain_id=$6 AND l.token=$7
          AND ($3::timestamptz IS NULL OR (l.created_at,l.id)<($3::timestamptz,$4::text))
          ORDER BY l.created_at DESC,l.id DESC LIMIT $5`,
          [
            owner,
            now(),
            cursor?.created ?? null,
            cursor?.id ?? null,
            linkPageSize + 1,
            chainId,
            token,
          ],
        ),
      )
      const items = rows.slice(0, linkPageSize).map(ownerLink)
      check(rows.length <= linkPageSize + 1, 'Link page exceeded bound')
      check(items.length <= linkPageSize, 'Link page exceeded size')
      const last = rows.length > linkPageSize ? rows[linkPageSize - 1]! : null
      return {
        owner,
        chainId,
        token,
        items,
        next: last && `${+last.created_at}.${last.id}`,
      }
    },

    /** Owner-only details. Another wallet gets the same 404 as an unknown link. */
    async detail(wallet: string, id: string) {
      const owner = address(wallet)

      if (!linkIdPattern.test(id)) throw new PaymentError(404, 'Payment link not found')

      return db.transaction(async (tx) => {
        const row = await readLink(tx, id, now())

        // Another wallet's link, or one stored for another deployment, is not this owner's view.
        if (!row || row.owner !== owner || Number(row.chain_id) !== chainId || row.token !== token)
          throw new PaymentError(404, 'Payment link not found')

        const { rows } = await tx.query(
          `SELECT tx_hash AS hash,log_index::text AS "logIndex",
          transfer_log_index::text AS "transferLogIndex",block_number::text AS block,
          block_time AS "blockTime",sender,credited,units::text,outcome
          FROM link_deliveries WHERE link_id=$1
          ORDER BY block_number DESC,log_index DESC LIMIT $2`,
          [id, deliveryLimit],
        )
        check(rows.length <= deliveryLimit, 'Link deliveries exceeded bound')
        check(row.owner === owner, 'Link detail owner mismatch')
        return { owner, ...ownerLink(row), deliveries: rows }
      })
    },

    /** Incoming finalized transfers to the owner, each attributed to a link fill or ordinary. */
    async received(wallet: string, before: string | null) {
      const owner = address(wallet)
      const cursor = receivedCursor(before)
      const { rows } = await db.transaction((tx) =>
        tx.query(
          `SELECT t.tx_hash AS hash,t.log_index::text AS "logIndex",t.block_number::text AS block,
          t.sender,t.units::text,d.link_id AS "linkId",d.outcome
          FROM token_activity t LEFT JOIN link_deliveries d ON d.chain_id=t.chain_id
            AND d.tx_hash=t.tx_hash AND d.transfer_log_index=t.log_index AND d.credited=$3
          WHERE t.chain_id=$1 AND t.token=$2 AND t.recipient=$3 AND t.sender<>$3
          AND t.sender<>$4 AND ($5::bigint IS NULL OR (t.block_number,t.log_index)<($5,$6::int))
          ORDER BY t.block_number DESC,t.log_index DESC LIMIT $7`,
          [
            chainId,
            token,
            owner,
            zeroAddress,
            cursor?.block ?? null,
            cursor?.log ?? null,
            receivedPageSize + 1,
          ],
        ),
      )
      check(rows.length <= receivedPageSize + 1, 'Received page exceeded bound')
      const items = rows.slice(0, receivedPageSize)
      check(items.length <= receivedPageSize, 'Received page exceeded size')
      const last = rows.length > receivedPageSize ? items.at(-1)! : null
      return { owner, chainId, token, items, next: last && `${last.block}.${last.logIndex}` }
    },

    /** Public terms and status for a payer; reveals nothing else about the owner. */
    async view(id: string) {
      if (!linkIdPattern.test(id)) throw new PaymentError(404, 'Payment link not found')

      const row = await db.transaction((tx) => readLink(tx, id, now()))

      if (!row) throw new PaymentError(404, 'Payment link not found')

      check(row.id === id, 'Viewed link ID mismatch')
      check(BigInt(row.units) > 0n, 'Viewed link units must be positive')
      return publicLink(row)
    },
  }
}

export type Links = ReturnType<typeof createLinks>
