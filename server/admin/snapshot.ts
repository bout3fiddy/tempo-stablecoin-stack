import type { Address, Hex } from 'viem'
import { zeroAddress } from 'viem'
import { Addresses } from 'viem/tempo'
import type { Database, Sql } from '../../db/index.ts'
import { address } from '../payments/terms.ts'

export interface Deployment {
  chainId: number
  token: Address
  controller: Address
  treasury: Address
  sponsor: Address
  validatorToken: Address
  explorerBase: string
}
export interface Checkpoint {
  number: string
  hash: Hex
}
export interface Source {
  id: string
  kind: string
  owner: Address
  reference: Hex
  alias: string
  cents: string
  bankId: string | null
  deltaCents: string | null
  funded: boolean
  mintBlock: string | null
  mintHash: Hex | null
  burnBlock: string | null
  burnHash: Hex | null
  acknowledged: boolean
  openAtCheckpoint: boolean
  discrepancy: boolean
}
export interface Observation {
  id: string
  operationId: string | null
  type: string
  hash: Hex
  units: string | null
}

const sourceLimit = 512
const observationLimit = 128
const holderLimit = 512

// Details and totals use the same source relation. An intent without a burn or a bank leg
// is neither a bank source nor an obligation. Keep incomplete deposit legs for reconciliation.
const sourceRows = `FROM operations o LEFT JOIN funded_obligations f ON f.operation_id=o.id
  LEFT JOIN finalized_events m ON m.id=f.minted_event_id LEFT JOIN burn_payables p
  ON p.operation_id=o.id LEFT JOIN finalized_events e ON e.id=p.burn_event_id
  LEFT JOIN bank_movements b ON b.operation_id=o.id AND b.kind=o.kind LEFT JOIN cash_movements c
  ON c.bank_id=b.id WHERE o.kind IN ('deposit','corporate_deposit') OR
  (o.kind='redemption' AND (p.operation_id IS NOT NULL OR b.id IS NOT NULL))`
const discrepancy = `CASE WHEN o.kind='redemption' THEN b.id IS NOT NULL AND
  (e.id IS NULL OR c.delta_cents IS DISTINCT FROM -o.cents) ELSE
  f.operation_id IS NULL OR b.id IS NULL OR c.delta_cents IS DISTINCT FROM o.cents END`

const fundedPending = `f.operation_id IS NOT NULL AND (m.id IS NULL OR m.block_number>$1)`
const unpaidBurn = `e.block_number<=$1 AND b.id IS NULL`
const pendingAck = `e.block_number<=$1 AND b.id IS NOT NULL AND p.receipt_id IS NULL`
const openSource = `(${fundedPending}) OR (${unpaidBurn}) OR (${pendingAck})`

async function bankSnapshot(tx: Sql, pin: Checkpoint) {
  const {
    rows: [totals],
  } = await tx.query<{
    cash: string
    laterDebits: string
    funded: string
    unpaid: string
    sourceCount: string
    openCount: string
    discrepancyCount: string
  }>(
    `SELECT coalesce(sum(c.delta_cents),0)::text AS cash,
    coalesce(-sum(c.delta_cents) FILTER (WHERE e.block_number>$1),0)::text AS "laterDebits",
    coalesce(sum(o.cents) FILTER (WHERE ${fundedPending}),0)::text AS funded,
    coalesce(sum(o.cents) FILTER (WHERE ${unpaidBurn}),0)::text AS unpaid,
    count(*) FILTER (WHERE ${openSource})::text AS "openCount",
    count(*) FILTER (WHERE ${discrepancy})::text AS "discrepancyCount",
    count(*)::text AS "sourceCount" ${sourceRows}`,
    [pin.number],
  )
  const { rows } = await tx.query<OrderedSource>(
    `SELECT * FROM (${sourceColumns} ${sourceRows}) s ${sourceOrder} LIMIT $2`,
    [pin.number, sourceLimit],
  )
  const sources = rows.map(unordered)
  const last = rows.at(-1)
  return {
    bank: totals!,
    sources,
    sourcesNext: BigInt(totals!.sourceCount) > rows.length && last ? cursorOf(pin, last) : null,
  }
}

// Details list order: discrepancies, then unpaid burns, pending acknowledgements, funded mints
// pending at the checkpoint, the rest; newest first, then ID. A cursor carries the checkpoint
// block its order was computed at, so a later page keeps the same order.
const sourceColumns = `SELECT o.id,o.owner,o.reference,o.alias,
  o.kind,o.cents::text,b.id AS "bankId",c.delta_cents::text AS "deltaCents",
  f.operation_id IS NOT NULL AS funded,
  m.block_number::text AS "mintBlock",m.tx_hash AS "mintHash",
  e.block_number::text AS "burnBlock",e.tx_hash AS "burnHash",p.receipt_id IS NOT NULL
  AS acknowledged, (${openSource}) IS TRUE AS "openAtCheckpoint",
  ${discrepancy} AS discrepancy,
  CASE WHEN ${discrepancy} THEN 0 ELSE 1 END AS "orderFlag",
  CASE WHEN ${unpaidBurn} THEN 0 WHEN ${pendingAck} THEN 1 WHEN ${fundedPending} THEN 2 ELSE 3
    END AS "orderRank",
  (extract(epoch FROM o.created_at)*1000000)::bigint AS "orderMicros"`
const sourceOrder = `ORDER BY s."orderFlag",s."orderRank",s."orderMicros" DESC,s.id`

type OrderedSource = Source & { orderFlag: number; orderRank: number; orderMicros: string }

const unordered = ({ orderFlag: _f, orderRank: _r, orderMicros: _m, ...s }: OrderedSource) =>
  s as Source

const cursorOf = (pin: Checkpoint, s: OrderedSource) =>
  [pin.number, s.orderFlag, s.orderRank, s.orderMicros, s.id].join('.')

export const sourcePageSize = 100
const uint64 = '(0|[1-9]\\d{0,18})'

/** `pinBlock.flag.rank.createdMicros.id` */
const sourceCursor = new RegExp(
  `^${uint64}\\.([01])\\.([0-3])\\.${uint64}\\.([\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12})$`,
)

/** Only cursors this report issues; anything else is refused, never reinterpreted. */
export function parseSourceCursor(raw: string) {
  const match = raw.length <= 96 ? sourceCursor.exec(raw) : null

  if (!match || BigInt(match[1]!) > 9223372036854775807n || BigInt(match[4]!) > 2n ** 63n - 1n)
    return null

  return { block: match[1]!, flag: match[2]!, rank: match[3]!, micros: match[4]!, id: match[5]! }
}

/** One page of bank sources after `cursor`, in the report's order at the cursor's checkpoint. */
export async function sourcePage(
  db: Database,
  cursor: NonNullable<ReturnType<typeof parseSourceCursor>>,
) {
  return db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const { rows } = await tx.query<OrderedSource>(
      `SELECT * FROM (${sourceColumns} ${sourceRows}) s
      WHERE (s."orderFlag",s."orderRank",-s."orderMicros",s.id)
        >($2::int,$3::int,-$4::bigint,$5::uuid)
      ${sourceOrder} LIMIT $6`,
      [cursor.block, cursor.flag, cursor.rank, cursor.micros, cursor.id, sourcePageSize + 1],
    )
    const shown = rows.slice(0, sourcePageSize)
    const pin = { number: cursor.block, hash: '0x' as Hex }
    return {
      block: cursor.block,
      sources: shown.map(unordered),
      next: rows.length > sourcePageSize ? cursorOf(pin, shown.at(-1)!) : null,
    }
  })
}

/**
 * Finalized controller redemptions without a payable ($1 chain, $2 pin, $3 token, $4
 * controller): each Redeemed event with the token Burn it pairs with. Whole cents only, as the
 * controller requires; anything else stays an exception.
 */
export const unclaimedRedemptions = `unclaimed AS (SELECT r.id AS redeem_id,b.id AS burn_id,
  (r.fields->>'units')::numeric AS units,r.fields->>'account' AS account,r.tx_hash,r.log_index
  FROM finalized_events r CROSS JOIN LATERAL (SELECT b.id,b.fields FROM finalized_events b
    WHERE b.chain_id=r.chain_id AND b.tx_hash=r.tx_hash AND b.emitter=$3 AND b.event_type='burn'
    AND b.log_index<r.log_index ORDER BY b.log_index DESC LIMIT 1) b
  WHERE r.chain_id=$1 AND r.block_number<=$2 AND r.emitter=$4 AND r.event_type='redeem'
    AND r.fields->>'units' ~ '^[1-9][0-9]{0,18}$' AND (r.fields->>'units')::numeric%10000=0
    AND b.fields->>'from'=$4 AND b.fields->>'amount'=r.fields->>'units'
    AND NOT EXISTS (SELECT FROM burn_payables p WHERE p.redeem_event_id=r.id OR
      p.burn_event_id=b.id))`

async function observationSnapshot(tx: Sql, d: Deployment, pin: Checkpoint) {
  const args = [
    d.chainId,
    pin.number,
    address(d.token),
    address(d.controller),
    address(d.sponsor),
    address(Addresses.feeManager),
    address(Addresses.receivePolicyGuard),
  ]
  const rows = `FROM finalized_events e WHERE e.chain_id=$1 AND e.block_number<=$2 AND (
    (e.emitter=$3 AND e.event_type='fee' AND e.fields->>'from'=$5 AND e.fields->>'to'=$6)
    OR (e.emitter=$7 AND e.event_type='TransferBlocked')
    OR (e.emitter=$3 AND e.event_type='burn' AND NOT EXISTS
      (SELECT FROM burn_payables p WHERE p.burn_event_id=e.id))
    OR (e.emitter=$4 AND e.event_type='redeem' AND NOT EXISTS
      (SELECT FROM burn_payables p WHERE p.redeem_event_id=e.id))
    OR (e.emitter=$3 AND e.event_type='mint' AND NOT EXISTS
      (SELECT FROM funded_obligations f WHERE f.minted_event_id=e.id))
    OR (e.emitter=$4 AND e.event_type='Minted' AND e.operation_id IS NULL))`
  const valid = `(e.fields->>'amount') ~ '^[1-9][0-9]{0,77}$'`

  // Whole totals over every observation, never the listed page: the startup gate reads these.
  // An unclaimed redemption is a holder's own controller burn with no app intent: its Redeemed
  // event, the nearest earlier controller Burn of the same units in the same transaction, and
  // no payable for either. It is owed to the holder like any burn awaiting payout, so it is a
  // liability, not an unexplained event; every other unmatched mint or burn is an exception.
  const {
    rows: [totals],
  } = await tx.query<{
    fees: string
    invalidFee: boolean
    observationCount: string
    exceptionCount: string
    unclaimedCents: string
  }>(
    `WITH ${unclaimedRedemptions} SELECT coalesce(sum(CASE WHEN e.event_type='fee' AND ${valid}
      THEN (e.fields->>'amount')::numeric END),0)::text AS fees,
    count(*) FILTER (WHERE e.event_type='fee' AND (${valid}) IS NOT TRUE)>0 AS "invalidFee",
    count(*)::text AS "observationCount",
    count(*) FILTER (WHERE e.event_type IN ('mint','Minted','redeem','burn') AND NOT EXISTS
      (SELECT FROM unclaimed u WHERE e.id IN (u.redeem_id,u.burn_id)))::text AS "exceptionCount",
    (SELECT (coalesce(sum(u.units),0)/10000)::bigint FROM unclaimed u)::text AS "unclaimedCents"
    ${rows}`,
    args,
  )
  const { rows: observations } = await tx.query<Observation>(
    `SELECT e.id::text,e.operation_id
    AS "operationId",e.event_type AS type,e.tx_hash AS hash,e.fields->>'amount' AS units
    ${rows} ORDER BY (e.event_type='fee'),e.id DESC LIMIT $8`,
    [...args, observationLimit],
  )
  return { ...totals!, observations }
}

// Every address that held or moved the token by the checkpoint, plus the service accounts.
// Finalized events up to a block never change, so this set is fixed for a given block.
const holderCandidates = `candidates(wallet) AS (SELECT unnest($4::text[]) UNION
  SELECT lower(unnest(ARRAY[fields->>'from', fields->>'to'])) FROM finalized_events
  WHERE chain_id=$1 AND block_number<=$2 AND emitter=$3 AND event_type IN
  ('transfer','burn','mint','fee'))`

const directWallets = (d: Deployment) =>
  [d.treasury, d.sponsor, Addresses.receivePolicyGuard, Addresses.feeManager].map(address)

async function holderSnapshot(tx: Sql, d: Deployment, pin: Checkpoint) {
  const { rows } = await tx.query<{ wallet: Address; registered: boolean }>(
    `WITH ${holderCandidates} SELECT h.wallet,c.wallet IS NOT NULL AS registered
      FROM candidates h LEFT JOIN credentials c ON c.wallet=h.wallet
      WHERE h.wallet IS NOT NULL AND h.wallet<>$5
      ORDER BY (h.wallet=ANY($4)) DESC,registered DESC,h.wallet
      LIMIT $6`,
    [d.chainId, pin.number, address(d.token), directWallets(d), zeroAddress, holderLimit + 1],
  )
  return { holders: rows.slice(0, holderLimit), holdersTruncated: rows.length > holderLimit }
}

/** Holders per directory page; each page costs one bounded balance read at its block. */
export const holderDirectorySize = 100

/** TIP-1022 virtual addresses forward credits and hold nothing (`VirtualAddress.isVirtual`). */
const virtualMagic = 'fdfdfdfdfdfdfdfdfdfd'

const checkpointText = /^(0|[1-9]\d{0,18})\.(0x[\da-f]{64})$/
const walletText = /^0x[\da-f]{40}$/

/** `block.hash` of a checkpoint the directory was opened at; null when malformed. */
export function parseHolderCheckpoint(raw: string): Checkpoint | null {
  const match = raw.length <= 86 ? checkpointText.exec(raw) : null

  if (!match || BigInt(match[1]!) > 9223372036854775807n) return null

  return { number: match[1]!, hash: match[2]! as Hex }
}

/** The last address of the previous page, lowercase, exactly as the directory issued it. */
export function parseHolderAfter(raw: string): Address | null {
  return walletText.test(raw) ? (raw as Address) : null
}

/**
 * One directory page: every non-virtual holder at `at`, by address, after `after`. The set
 * depends only on finalized events up to `at`, so a page never shifts as the ledger grows.
 * Registration (user or external) is read now; it is a label, not part of any total.
 */
export async function holderDirectoryPage(
  db: Database,
  d: Deployment,
  at: Checkpoint,
  after: Address | null,
) {
  return db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const {
      rows: [latest],
    } = await tx.query<Checkpoint>(
      `SELECT block_number::text AS number,block_hash AS hash FROM scan_cursors
      WHERE chain_id=$1 AND emitter=$2 AND stream='settlement'`,
      [d.chainId, address(d.controller)],
    )

    if (!latest) return { state: 'not indexed' as const }

    // Above the indexed checkpoint the candidate set is incomplete: never issued by a report.
    if (BigInt(at.number) > BigInt(latest.number)) return { state: 'unknown page' as const }

    const { rows } = await tx.query<{
      wallet: Address | null
      registered: boolean | null
      total: string
      before: string
    }>(
      `WITH ${holderCandidates}, listed AS (SELECT wallet COLLATE "C" AS wallet FROM candidates
        WHERE wallet IS NOT NULL AND wallet<>$5 AND substr(wallet,11,20)<>$6)
      SELECT p.wallet,p.registered,t.total,t.before FROM (SELECT count(*)::text AS total,
        count(*) FILTER (WHERE wallet<=$7)::text AS before FROM listed) t
      LEFT JOIN LATERAL (SELECT l.wallet,c.wallet IS NOT NULL AS registered FROM listed l
        LEFT JOIN credentials c ON c.wallet=l.wallet WHERE l.wallet>$7
        ORDER BY l.wallet LIMIT $8) p ON true ORDER BY p.wallet`,
      [
        d.chainId,
        at.number,
        address(d.token),
        directWallets(d),
        zeroAddress,
        virtualMagic,
        after ?? '',
        holderDirectorySize + 1,
      ],
    )
    const listed = rows.filter((r) => r.wallet !== null) as {
      wallet: Address
      registered: boolean
    }[]
    const shown = listed.slice(0, holderDirectorySize)
    const [{ total, before }] = rows as [(typeof rows)[number]]

    // Invariants of the keyset: strictly ascending after the cursor, and within the count.
    const ordered = shown.every((h, i) => h.wallet > (i ? shown[i - 1]!.wallet : (after ?? '')))
    const counted = BigInt(before) + BigInt(listed.length) <= BigInt(total)

    if (!ordered || !counted || listed.length > holderDirectorySize + 1)
      throw new Error('Holder directory page violates its order or bound')

    return {
      state: 'indexed' as const,
      latest,
      total,
      before,
      holders: shown,
      next: listed.length > holderDirectorySize ? shown.at(-1)!.wallet : null,
    }
  })
}

/** Whether `wallet` has a passkey credential now (the user / external label). */
export async function registeredWallet(db: Database, wallet: Address) {
  const { rows } = await db.transaction((tx) =>
    tx.query<{ registered: boolean }>(
      'SELECT EXISTS (SELECT FROM credentials WHERE wallet=$1) AS registered',
      [address(wallet)],
    ),
  )
  return rows[0]!.registered
}

/** Release the consistent SQL cut before starting any network reads. */
export async function ledgerSnapshot(db: Database, d: Deployment) {
  return db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const {
      rows: [pin],
    } = await tx.query<Checkpoint>(
      `SELECT block_number::text AS number,block_hash AS hash FROM scan_cursors
      WHERE chain_id=$1 AND emitter=$2 AND stream='settlement'`,
      [d.chainId, address(d.controller)],
    )

    if (!pin) return { state: 'not indexed' as const, pin: null }

    const mixed = await tx.query(
      `SELECT 1 FROM operations WHERE
      (chain_id,controller,token)<>($1,$2,$3) LIMIT 1`,
      [d.chainId, address(d.controller), address(d.token)],
    )

    if (mixed.rows.length) return { state: 'deployment mismatch' as const, pin }

    const bank = await bankSnapshot(tx, pin)
    const events = await observationSnapshot(tx, d, pin)

    if (events.invalidFee) return { state: 'invalid indexed fee' as const, pin }

    const holders = await holderSnapshot(tx, d, pin)
    return { state: 'indexed' as const, pin, ...bank, ...events, ...holders }
  })
}
