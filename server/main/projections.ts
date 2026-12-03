import { formatUnits, type Address, type Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import type { Database } from '../../db/index.ts'
import type { Deployment } from './ports.ts'
import { browserQuote } from '../payments/quotes.ts'
import type { Operation } from '../payments/operations.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import { historyPage } from '../payments/history.ts'

function operationBase(p: Deployment, o: Operation) {
  requireThat(o.chainId === p.chainId, 'Operation deployment mismatch')
  requireThat(o.token === p.token.toLowerCase(), 'Operation deployment mismatch')
  requireThat(o.controller === p.controller.toLowerCase(), 'Operation deployment mismatch')
  requireThat(o.kind !== 'corporate_deposit', 'Operation deployment mismatch')
  const terms = {
    kind: o.kind,
    amount: formatUnits(BigInt(o.units), 6),
    ...(o.kind === 'transfer'
      ? {
          recipient: o.recipient,
          ...(o.linkId !== null && { link: o.linkId, memo: o.memo }),
        }
      : { alias: o.alias }),
  }
  return {
    id: o.id,
    owner: o.owner,
    chainId: o.chainId,
    token: o.token,
    terms,
    state: o.state === 'signed' ? 'queued' : o.state === 'settled' ? 'finalized' : o.state,
  }
}

export function reviewEvidence(p: Deployment, o: Operation, reason: string) {
  return {
    ...operationBase(p, o),
    state: 'unknown',
    recordedState: o.state,
    reference: o.reference,
    recordedVersion: o.intent?.formatVersion,
    signingUnavailable: reason,
  }
}

export async function operationDTO(db: Database, p: Deployment, o: Operation, now: Date) {
  const base = operationBase(p, o)

  if (o.state === 'prepared')
    return { ...base, quote: browserQuote(o, { ...p, sponsorWallet: p.sponsor }, now) }

  if (base.state !== 'finalized') return base

  const d = o.finalizedDelivery
  requireThat(d, 'Missing finalized delivery')
  if (o.kind === 'redemption') {
    requireThat(d.disposition === 'burned', 'Missing finalized delivery')
    requireThat(o.state === 'settled', 'Missing finalized delivery')
  } else {
    requireThat(d.disposition !== 'burned', 'Missing finalized delivery')
  }
  if (o.kind !== 'transfer') requireThat(o.bankReceiptId, 'Missing finalized delivery')
  const {
    rows: [fee],
  } = await db.transaction((tx) =>
    tx.query(
      `SELECT e.emitter,e.fields FROM finalized_events e
    JOIN operations o ON o.id=e.operation_id WHERE o.owner=$1 AND o.id=$2 AND e.tx_hash=$3
    AND e.block_hash=$4 AND (e.event_type='fee'
      OR (e.event_type='transfer' AND lower(e.fields->>'to')=$5))
    ORDER BY (e.event_type='fee') DESC,e.log_index LIMIT 1`,
      [o.owner, o.id, d.txHash, d.blockHash, Addresses.feeManager.toLowerCase()],
    ),
  )
  requireThat(fee, 'Missing fee posting')
  return {
    ...base,
    receipt: {
      reference: o.reference,
      units: o.units,
      block: d.blockNumber,
      blockHash: d.blockHash,
      hash: d.txHash,
      payer: fee.fields.from ?? fee.fields.payer,
      feeToken: fee.emitter,
      feeUnits: fee.fields.amount ?? fee.fields.units,
      feeSymbol: p.feeSymbol,
      bankReceipt: o.bankReceiptId,
      ...(o.kind !== 'redemption' && {
        delivery: {
          entered: d.requestedAddress,
          master: d.resolvedReceiver,
          actualAddress: d.actualCreditedAddress,
          outcome: d.disposition === 'held' ? 'held' : 'credited',
          ...(d.disposition === 'held' && { blockedReceipt: d.guardWitness }),
          logIndex: String(d.logIndex),
        },
      }),
    },
  }
}

export type BalanceAt = (owner: Address, block: bigint, hash: Hex) => Promise<bigint>

// The finalized scan cursor, and the wallet's last block-pinned balance when it still holds there:
// read at or below the cursor, with no indexed movement of the wallet's tokens since. The scanner
// indexes every token Transfer (mints, burns and fee debits included) through its cursor before
// it moves it, so an unchanged balance is carried forward without asking the chain again.
const cursorSql = `SELECT c.block_number::text AS block,c.block_hash AS hash,
  w.block_number::text AS "heldAt",w.units::text AS units
  FROM scan_cursors c LEFT JOIN wallet_blocks w ON w.chain_id=$1 AND w.token=$2 AND w.owner=$3
    AND w.block_number<=c.block_number
    AND NOT EXISTS (SELECT FROM token_activity t WHERE t.chain_id=$1 AND t.token=$2
      AND t.sender=$3 AND t.block_number>w.block_number AND t.block_number<=c.block_number)
    AND NOT EXISTS (SELECT FROM token_activity t WHERE t.chain_id=$1 AND t.token=$2
      AND t.recipient=$3 AND t.block_number>w.block_number AND t.block_number<=c.block_number)
  WHERE c.chain_id=$1 AND c.emitter=$2 AND c.stream='activity'`

export async function walletDTO(db: Database, p: Deployment, owner: Address, balanceAt: BalanceAt) {
  const args = [p.chainId, p.token.toLowerCase(), owner]
  const {
    rows: [cursor],
  } = await db.transaction((tx) =>
    tx.query<{ block: string; hash: Hex; heldAt: string | null; units: string | null }>(
      cursorSql,
      args,
    ),
  )

  if (cursor && cursor.heldAt !== cursor.block) {
    let units = cursor.units === null ? undefined : BigInt(cursor.units)

    try {
      units ??= await balanceAt(owner, BigInt(cursor.block), cursor.hash)
    } catch {
      // Keep the last successful block-pinned read. No manufactured zero on RPC outage.
    }

    if (units !== undefined)
      await db.transaction((tx) =>
        tx.query(
          `INSERT INTO wallet_blocks
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(chain_id,token,owner) DO UPDATE SET
      units=excluded.units,block_number=excluded.block_number,block_hash=excluded.block_hash
      WHERE wallet_blocks.block_number<=excluded.block_number`,
          [...args, cursor.block, cursor.hash, String(units)],
        ),
      )
  }

  return db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const {
      rows: [at],
    } = await tx.query<{ block: string; balanceUnits: string }>(
      `SELECT block_number::text AS block,units::text AS "balanceUnits"
      FROM wallet_blocks WHERE chain_id=$1 AND token=$2 AND owner=$3`,
      args,
    )
    const history = await historyPage(tx, { ...p, owner }, at ? BigInt(at.block) : null, null)

    // Open work for the start gate and the Pending work tab. The unified history pages it all.
    const { rows: open } = await tx.query(
      `SELECT id,kind,units::text,
      CASE state WHEN 'signed' THEN 'queued' ELSE state END AS state
      FROM operations WHERE chain_id=$1 AND token=$2 AND owner=$3 AND kind<>'corporate_deposit'
      AND state NOT IN ('failed','expired','finalized','settled')
      ORDER BY created_at DESC,id LIMIT $4`,
      [...args, pendingLimit + 1],
    )

    // Compatibility view of the movements on the first history page (proof-linked IDs only).
    const activity = history.items.flatMap((i) =>
      i.movement ? [{ id: i.request?.id ?? null, ...i.movement }] : [],
    )
    return {
      owner,
      chainId: p.chainId,
      token: p.token,
      finalized: at ? { ...at, activity } : null,
      pending: open.slice(0, pendingLimit),
      pendingMore: open.length > pendingLimit,
      history,
    }
  })
}

const pendingLimit = 50
