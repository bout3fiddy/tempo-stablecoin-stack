import { createHash } from 'node:crypto'
import type { Address, Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import type { Scheduler, Timer } from '../../shared/runtime/index.ts'
import type { ServiceBalance } from '../../web/admin/services.ts'
import type { Diagnostics } from '../observability/diagnostics.ts'
import { classifyError, serverCauseOf, type ErrorClass } from '../observability/error-class.ts'
import { address } from '../payments/terms.ts'
import type { Checkpoint, Deployment } from './snapshot.ts'
import type { FeeUnits } from '../../shared/units.ts'

/** Fixed page size for each holder list; one extra row proves an older page exists. */
export const holderPageSize = 50

const eventCursor = /^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,9})$/
const operationCursor =
  /^(0|[1-9]\d{0,18})\.([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/

/** Cursors for one holder view: each list pages on its own, newest first. Null is the newest. */
export type HolderPage = { events: string | null; operations: string | null }

export class HolderCursorError extends Error {}

/** Accept only cursors this ledger issues: `block.log` for events, `micros.uuid` for operations. */
export function holderPage(query: {
  events?: string | undefined
  operations?: string | undefined
}): HolderPage {
  const take = (raw: string | undefined, pattern: RegExp, small?: boolean) => {
    if (raw === undefined || raw === '') return null

    const match = raw.length <= 64 ? pattern.exec(raw) : null
    const valid =
      !!match &&
      BigInt(match[1]!) <= 9223372036854775807n &&
      (!small || Number(match[2]) <= 2 ** 31 - 1)

    if (!valid) throw new HolderCursorError('Invalid holder history cursor')

    return raw
  }
  return {
    events: take(query.events, eventCursor, true),
    operations: take(query.operations, operationCursor),
  }
}

export type HolderEvent = {
  id: string
  type: string
  block: string
  hash: Hex
  from: string | null
  to: string | null
  units: string | null
  operationId: string | null
}
export type HolderOperation = {
  id: string
  kind: string
  cents: string
  alias: string
  reference: Hex
  state: string
  createdAt: string
  bankId: string | null
  deltaCents: string | null
}
export type HolderHistory = {
  wallet: Address
  pin: Checkpoint | null
  events: HolderEvent[]
  operations: HolderOperation[]

  /** True when older token movements exist beyond this page. */
  truncated: boolean

  /** The cursors that opened this view, and those that open the next older pages. */
  page?: HolderPage
  next?: HolderPage

  /** All finalized movements and bank operations up to the pin, not just this page. */
  totals?: { events: string; operations: string; received: string; sent: string } | undefined
}

/** Read-only inputs for the live operator console, beside the backing report. */
export interface Ledger {

  /** Changes whenever an input to the backing report may have changed. */
  signal(): Promise<string>

  /** One page of a wallet's finalized token history and bank operations up to the checkpoint. */
  holder(wallet: Address, page?: HolderPage): Promise<HolderHistory>

  /** Configured ceiling for one sponsored fee, in base units. */
  maxFeeUnits: FeeUnits

  /** Symbol of the token the issuer, treasury and Fee AMM pay fees in. */
  feeSymbol: string

  /** Latest balances of the deployment's fee-paying and float-holding wallets. */
  services(): Promise<ServiceBalance[]>
}

type LedgerDeployment = Pick<Deployment, 'chainId' | 'token' | 'controller'>

const probe = holderPageSize + 1
const maxLog = 2 ** 31 - 1
const holderEvent = `e.id::text,e.event_type AS type,e.block_number::text AS block,
  e.tx_hash AS hash,lower(e.fields->>'from') AS "from",lower(e.fields->>'to') AS "to",
  e.fields->>'amount' AS units,e.operation_id AS "operationId",e.log_index AS log`
const holderEvents = `e.chain_id=$1 AND e.emitter=$2 AND e.block_number<=$3
  AND e.event_type IN ('transfer','mint','burn','fee')
  AND (lower(e.fields->>'from')=$4 OR lower(e.fields->>'to')=$4)`

export function createLedger(
  db: Database,
  d: LedgerDeployment,
  fees: Pick<Ledger, 'maxFeeUnits' | 'feeSymbol' | 'services'>,
): Ledger {
  const settlement = [d.chainId, address(d.controller)] as const

  async function signal() {
    const fields = await db.transaction(async (tx) => {

      // One cheap row: the settlement checkpoint plus every ledger table the report reads.
      const {
        rows: [row],
      } = await tx.query(
        `SELECT (SELECT block_number::text||':'||block_hash FROM scan_cursors
          WHERE chain_id=$1 AND emitter=$2 AND stream='settlement') AS pin,
        (SELECT cents::text FROM cash_position) AS cash,
        (SELECT count(*)::text FROM bank_movements) AS bank,
        (SELECT count(*)::text FROM burn_payables WHERE receipt_id IS NOT NULL) AS receipts,
        (SELECT count(*)::text FROM funded_obligations) AS funded,
        (SELECT max(id)::text FROM finalized_events) AS events,
        (SELECT count(*)::text FROM credentials) AS wallets`,
        [...settlement],
      )
      return row
    })
    return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 16)
  }

  async function holder(
    wallet: Address,
    page: HolderPage = { events: null, operations: null },
  ): Promise<HolderHistory> {
    const owner = address(wallet)
    return db.transaction(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
      const {
        rows: [pin],
      } = await tx.query<Checkpoint>(
        `SELECT block_number::text AS number,block_hash AS hash FROM scan_cursors
        WHERE chain_id=$1 AND emitter=$2 AND stream='settlement'`,
        [...settlement],
      )

      if (!pin) return { wallet: owner, pin: null, events: [], operations: [], truncated: false }

      // Token movements by (block, log) descending; an event cursor is the last shown position.
      const [block, log] = page.events?.split('.') ?? [pin.number, String(maxLog)]
      const { rows: events } = await tx.query<HolderEvent & { log: number }>(
        `SELECT ${holderEvent} FROM finalized_events e WHERE ${holderEvents}
        AND (e.block_number,e.log_index)<($5::bigint,$6::int)
        ORDER BY e.block_number DESC,e.log_index DESC LIMIT $7`,
        [d.chainId, address(d.token), pin.number, owner, block, log, probe],
      )

      // Bank operations by creation time descending, then ID; a cursor is `micros.id`.
      const [micros, id] = page.operations?.split('.') ?? ['9223372036854775807', null]
      const { rows: operations } = await tx.query<HolderOperation & { micros: string }>(
        `SELECT o.id,o.kind,o.cents::text,o.alias,o.reference,o.state,
        o.created_at::text AS "createdAt",b.id AS "bankId",c.delta_cents::text AS "deltaCents",
        (extract(epoch FROM o.created_at)*1000000)::bigint::text AS micros
        FROM operations o LEFT JOIN bank_movements b ON b.operation_id=o.id AND b.kind=o.kind
        LEFT JOIN cash_movements c ON c.bank_id=b.id
        WHERE o.owner=$1 AND o.kind IN ('deposit','corporate_deposit','redemption')
        AND (-(extract(epoch FROM o.created_at)*1000000)::bigint,o.id)>(-$2::bigint,$3::uuid)
        ORDER BY o.created_at DESC,o.id LIMIT $4`,
        [owner, micros, id ?? '00000000-0000-0000-0000-000000000000', probe],
      )
      const {
        rows: [totals],
      } = await tx.query<NonNullable<HolderHistory['totals']>>(
        `SELECT count(*)::text AS events,
        coalesce(sum(CASE WHEN lower(e.fields->>'to')=$4 THEN (e.fields->>'amount')::numeric END),
          0)::text AS received,
        coalesce(sum(CASE WHEN lower(e.fields->>'to')<>$4 THEN (e.fields->>'amount')::numeric
          END),0)::text AS sent,
        (SELECT count(*) FROM operations o WHERE o.owner=$4
          AND o.kind IN ('deposit','corporate_deposit','redemption'))::text AS operations
        FROM finalized_events e WHERE ${holderEvents}
        AND (e.fields->>'amount') ~ '^(0|[1-9][0-9]{0,77})$'`,
        [d.chainId, address(d.token), pin.number, owner],
      )
      const shown = events.slice(0, holderPageSize).map(({ log: _log, ...e }) => e)
      const listed = operations.slice(0, holderPageSize).map(({ micros: _micros, ...o }) => o)
      const lastEvent = events[holderPageSize - 1]
      const lastOperation = operations[holderPageSize - 1]
      return {
        wallet: owner,
        pin,
        events: shown,
        operations: listed,
        truncated: events.length > holderPageSize,
        page,
        next: {
          events: events.length > holderPageSize ? `${lastEvent!.block}.${lastEvent!.log}` : null,
          operations:
            operations.length > holderPageSize
              ? `${lastOperation!.micros}.${lastOperation!.id}`
              : null,
        },
        totals,
      }
    })
  }

  return { signal, holder, ...fees }
}

const changeFeedListenersMax = 128

/**
 * One shared check for every open event stream. It runs only while someone listens and
 * notifies only when the signal changes; a failed check records a redacted error class,
 * applies bounded exponential backoff, and keeps the last known value (TS-04, TS-10).
 */
export function changeFeed(
  scheduler: Pick<Scheduler, 'every'>,
  signal: () => Promise<string>,
  everyMs = 2_000,
  options?: { diagnostics?: Diagnostics; listenersMax?: number },
) {
  const listenersMax = options?.listenersMax ?? changeFeedListenersMax
  const diagnostics = options?.diagnostics
  const listeners = new Set<(version: string) => void>()
  let last: string | undefined
  let timer: Timer | undefined
  let checking = false
  let failures = 0
  let skipTicks = 0
  let lastFailure: ErrorClass | null = null

  async function check() {
    if (checking) return

    if (skipTicks > 0) {
      skipTicks--
      return
    }

    checking = true

    try {
      const next = await signal()
      failures = 0
      skipTicks = 0
      lastFailure = null

      if (next !== last) {
        last = next

        for (const listener of listeners) listener(next)
      }
    } catch (error) {
      failures = Math.min(10, failures + 1)
      skipTicks = Math.min(16, 2 ** (failures - 1)) - 1
      lastFailure = classifyError(error)
      diagnostics?.emit({
        event: 'service',
        stage: 'backing_report',
        outcome: 'failed',
        cause: serverCauseOf(error),
      })
    } finally {
      checking = false
    }
  }

  function subscribe(listener: (version: string) => void) {
    if (listeners.size >= listenersMax) throw new Error('Change feed listener limit reached')

    listeners.add(listener)

    if (last !== undefined) listener(last)

    if (!timer) {
      timer = scheduler.every(everyMs, () => void check())
      void check()
    }

    return () => {
      listeners.delete(listener)

      if (!listeners.size && timer) {
        timer.cancel()
        timer = undefined
        last = undefined
        failures = 0
        skipTicks = 0
        lastFailure = null
      }
    }
  }

  return {
    subscribe,
    status: () => ({
      degraded: failures > 0,
      failures,
      lastFailure,
      listeners: listeners.size,
    }),
  }
}
