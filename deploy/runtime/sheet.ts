import type { Database } from '../../db/index.ts'
import { chainSnapshot, requireThat, type Client } from '../../chain/deploy/network.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { chainInventory, type ReadInventory } from '../../server/admin/chain.ts'
import { createReport, type Report } from '../../server/admin/report.ts'
import { reportDatabase } from '../../server/storage/report-database.ts'
import type { Deployment } from '../../server/admin/snapshot.ts'

type SheetRelease = {
  web: Pick<Deployment, 'chainId' | 'sponsor' | 'controller' | 'token'> & { explorer: string }
  c: Pick<Deployment, 'treasury' | 'validatorToken'>
  start: bigint
}

export interface SheetChain {
  inventory: ReadInventory
  head(): Promise<{ number: bigint; timestamp: bigint }>
  block(number: bigint): Promise<{ number: bigint; timestamp: bigint; hash: string }>
  clock?: Pick<Clock, 'monotonic'>
}

export function liveSheetChain(client: Client, clock: Clock): SheetChain {
  return {
    inventory: chainInventory(client, clock),
    head: () => chainSnapshot(client, clock),
    block: (blockNumber) => client.getBlock({ blockNumber }),
    clock,
  }
}

export async function freshPin(
  chain: Pick<SheetChain, 'head' | 'block'>,
  start: bigint,
  number: bigint,
  hash: string,
) {
  const [head, block] = await Promise.all([chain.head(), chain.block(number)])
  requireThat(
    block.hash === hash &&
      block.number === number &&
      number >= start &&
      number <= head.number &&
      head.timestamp >= block.timestamp &&
      head.timestamp - block.timestamp <= 120n,
    'stale settlement checkpoint',
  )
}

// Decided by whole-ledger totals and counts at the pin, never by the report's bounded lists:
// a balanced ledger of any size starts, and an exception past the first page still refuses.
// `attributed` is every holder's balance at the pin (report.holderTotal).
export function backedReport(sheet: Report, attributed: bigint) {
  requireThat(sheet.state === 'available', 'report unavailable')
  requireThat(
    sheet.differenceUnits === '0' &&
      sheet.sourceCounts.discrepancies === '0' &&
      sheet.exceptionCount === '0' &&
      BigInt(sheet.supplyUnits) === attributed,
    'unreconciled backing',
  )
  return sheet
}

// Run as service AFTER the upgrade commits. The real report opens its own repeatable-read cut.
// Refuse a net-zero discrepancy produced by contradictory individual bank legs, or a balanced
// but stale checkpoint. Never export the private report, or infer chain supply from SQL.
export async function verifySheet(db: Database, r: SheetRelease, chain: SheetChain) {
  const report = createReport(
    await reportDatabase(db),
    {
      ...r.web,
      explorerBase: r.web.explorer,
      treasury: r.c.treasury,
      validatorToken: r.c.validatorToken,
    },
    chain.inventory,
    chain.clock,
  )
  const read = await report()
  requireThat(read.state === 'available', 'report unavailable')
  const holders = await report.holderTotal(read.pin)
  requireThat(holders.state === 'available', 'holder balances unavailable')
  const sheet = backedReport(read, holders.units)
  await freshPin(chain, r.start, BigInt(sheet.pin.number), sheet.pin.hash)
  await db.transaction(async (tx) => {
    const { rows } = await tx.query(`SELECT cents::text FROM cash_position WHERE singleton
      AND cents=(SELECT sum(delta_cents) FROM cash_movements)
      AND NOT EXISTS (SELECT FROM bank_movements b LEFT JOIN cash_movements c ON c.bank_id=b.id
        WHERE c.delta_cents IS DISTINCT FROM CASE WHEN b.kind='redemption' THEN -b.cents
        ELSE b.cents END)
      AND NOT EXISTS (SELECT FROM settlement_gaps)
      AND NOT EXISTS (SELECT FROM unverified_legacy_events)`)
    requireThat(rows[0]?.cents === sheet.cashCents, 'incomplete posting or replay')
  })
}
