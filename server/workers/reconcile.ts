import { isAddressEqual, parseEventLogs, zeroAddress, type Address, type Log } from 'viem'
import { projectLegacyEvent } from '../storage/legacy-events.ts'
import { linkEvent } from '../storage/sponsored-receipt.ts'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { BurnConsumer, Deployment, Hooks, ReceiptSource } from '../main/ports.ts'
import { validateLogs } from '../chain/finality.ts'
import {
  scanPlan,
  type DensePosition,
  type ScanPage,
  type ScanSource,
  type Window,
} from './scan-plan.ts'

export type LogSource = ReceiptSource & ScanSource

// Only this app's explicit wallet-paid attempt (or a live prepared wallet-paid review whose 0x76
// tx was broadcast before bind committed) classifies an owner's fee-manager debit as a fee;
// any other wallet's fee-manager transfer keeps its plain transfer projection.
async function walletPaidFeeOwner(tx: Sql, p: Deployment, hash: string, payer: Address) {
  const bound = await tx.query(
    `SELECT 1 FROM sponsored_attempts s JOIN signed_attempts a ON a.id=s.attempt_id
    WHERE a.network_hash=$1 AND s.payer=a.sender AND a.sender=$2 LIMIT 1`,
    [hash.toLowerCase(), payer.toLowerCase()],
  )

  if (bound.rows.length === 1) return true

  const prepared = await tx.query(
    `SELECT 1 FROM operations o WHERE o.chain_id=$1 AND o.token=$2 AND o.owner=$3
    AND o.state='prepared' AND o.intent->>'feePayer'=o.owner LIMIT 1`,
    [p.chainId, p.token.toLowerCase(), payer.toLowerCase()],
  )
  return prepared.rows.length === 1
}

async function verifyRevertedTokenWindow(
  tx: Sql,
  p: Deployment,
  r: Window['receipt'],
  window: Window['logs'],
) {
  // Only a protocol fee debit can survive an application revert.
  const token = window.filter((l) => isAddressEqual(l.address, p.token))
  const debits = parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs: token })
  const bound = r.feePayer
    ? undefined
    : (
        await tx.query(
          `SELECT s.payer FROM sponsored_attempts s JOIN signed_attempts a ON a.id=s.attempt_id
          WHERE a.network_hash=$1`,
          [r.transactionHash],
        )
      ).rows[0]
  requireThat(debits.length === 1, 'Unverified reverted token effect')
  requireThat(token.length === 1, 'Unverified reverted token effect')
  const expectedPayer = r.feePayer ?? bound?.payer ?? r.from
  requireThat(
    isAddressEqual(debits[0]!.args.from, expectedPayer),
    'Unverified reverted token effect',
  )
  requireThat(
    isAddressEqual(debits[0]!.args.to, Addresses.feeManager),
    'Unverified reverted token effect',
  )
}

async function recordTokenActivity(
  tx: Sql,
  p: Deployment,
  r: Window['receipt'],
  index: number,
  from: Address,
  to: Address,
  units: bigint,
  transfer: boolean,
) {
  await tx.query(
    `INSERT INTO token_activity VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT(chain_id,token,tx_hash,log_index) DO UPDATE SET native_transfer=true
    WHERE excluded.native_transfer AND NOT token_activity.native_transfer`,
    [
      p.chainId,
      p.token.toLowerCase(),
      r.transactionHash,
      index,
      String(r.blockNumber),
      r.blockHash,
      from.toLowerCase(),
      to.toLowerCase(),
      String(units),
      transfer,
    ],
  )
}

async function indexTokenTransfersAndMints(
  tx: Sql,
  p: Deployment,
  r: Window['receipt'],
  logs: Window['logs'],
  observed: (l: Log, kind: string, fields: object) => Promise<unknown>,
) {
  for (const l of parseEventLogs({ abi: Abis.tip20, eventName: 'Mint', logs })) {
    const credit = await tx.query(
      `SELECT 1 FROM token_activity WHERE chain_id=$1 AND token=$2 AND tx_hash=$3
        AND recipient=$4 AND units=$5 AND sender=$6 AND native_transfer LIMIT 1`,
      [
        p.chainId,
        p.token.toLowerCase(),
        r.transactionHash,
        l.args.to.toLowerCase(),
        String(l.args.amount),
        zeroAddress,
      ],
    )

    if (!credit.rows.length) {
      await recordTokenActivity(tx, p, r, l.logIndex, zeroAddress, l.args.to, l.args.amount, false)
    }
  }

  for (const l of parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs })) {
    const kind = await classifyTransferEvent(tx, p, r, l)
    await observed(l, kind, {
      from: l.args.from.toLowerCase(),
      to: l.args.to.toLowerCase(),
      amount: String(l.args.amount),
    })
  }

  for (const l of parseEventLogs({ abi: Abis.tip20, eventName: 'Mint', logs })) {
    const fields = { to: l.args.to.toLowerCase(), amount: String(l.args.amount) }

    if (!(await projectLegacyEvent(tx, p, r, l.logIndex, 'mint', fields))) {
      await observed(l, 'mint', fields)
    }
  }
}

async function classifyTransferEvent(
  tx: Sql,
  p: Deployment,
  r: Window['receipt'],
  l: { logIndex: number; topics: readonly string[]; args: { from: Address; to: Address } },
) {
  if (!isAddressEqual(l.args.to, Addresses.feeManager)) return 'transfer'

  const verified = await tx.query(
    `SELECT 1 FROM finalized_events WHERE chain_id=$1
    AND tx_hash=$2 AND log_index=$3 AND event_type='fee'`,
    [p.chainId, r.transactionHash, l.logIndex],
  )

  if (verified.rows.length) return 'fee'

  const sponsored = isAddressEqual(l.args.from, p.sponsor)
  const effectivePayer = r.feePayer ?? r.from
  const payerMatches = isAddressEqual(effectivePayer, l.args.from)
  const tokenMatches = r.feeToken ? isAddressEqual(r.feeToken, p.token) : !sponsored

  if (
    payerMatches &&
    tokenMatches &&
    ((sponsored && !!r.feePayer && !!r.feeToken) ||
      (!sponsored && (await walletPaidFeeOwner(tx, p, r.transactionHash, l.args.from))))
  ) {
    // For external transactions require the same unique debit, not just receipt metadata.
    const candidates = r.logs.filter(
      (other) =>
        isAddressEqual(other.address, p.token) &&
        other.topics.length === l.topics.length &&
        other.topics.every((topic, i) => topic === l.topics[i]),
    )
    requireThat(candidates.length === 1, 'Ambiguous sponsor fee posting')
    return 'fee'
  }

  return 'transfer'
}

async function indexGuardAndControllerLogs(
  tx: Sql,
  p: Deployment,
  r: Window['receipt'],
  window: Window['logs'],
  observed: (l: Log, kind: string, fields: object) => Promise<unknown>,
) {
  const guardLogs = window.filter((l) => isAddressEqual(l.address, Addresses.receivePolicyGuard))

  for (const l of parseEventLogs({
    abi: Abis.receivePolicyGuard,
    eventName: 'TransferBlocked',
    logs: guardLogs,
  })) {
    if (isAddressEqual(l.args.token, p.token)) {
      await observed(l, 'TransferBlocked', {
        amount: String(l.args.amount),
        receipt: l.args.receipt,
      })
    }
  }

  for (const l of parseEventLogs({
    abi: Abis.receivePolicyGuard,
    eventName: 'ReceiptClaimed',
    logs: guardLogs,
  })) {
    if (isAddressEqual(l.args.token, p.token)) {
      await observed(l, 'ReceiptClaimed', {
        from: l.args.originator.toLowerCase(),
        to: l.args.to.toLowerCase(),
        amount: String(l.args.amount),
      })
    }
  }

  const controllerLogs = window.filter((l) => isAddressEqual(l.address, p.controller))

  for (const l of parseEventLogs({
    abi: controllerAbi,
    eventName: 'Minted',
    logs: controllerLogs,
  })) {
    const original = { ref: l.args.ref, recipient: l.args.account, units: String(l.args.units) }
    const fields = { ...original, recipient: original.recipient.toLowerCase() }

    if (!(await projectLegacyEvent(tx, p, r, l.logIndex, 'Minted', fields, original))) {
      await observed(l, 'Minted', fields)
    }
  }

  for (const l of parseEventLogs({
    abi: controllerAbi,
    eventName: 'Redeemed',
    logs: controllerLogs,
  })) {
    await observed(l, 'redeem', {
      ref: l.args.ref,
      account: l.args.account.toLowerCase(),
      units: String(l.args.units),
    })
  }
}

async function indexBurns(
  tx: Sql,
  p: Deployment,
  r: Window['receipt'],
  logs: Window['logs'],
  phase: Window['phase'],
  observed: (l: Log, kind: string, fields: object) => Promise<unknown>,
  burn?: BurnConsumer,
) {
  const burns = parseEventLogs({ abi: Abis.tip20, eventName: 'Burn', logs })

  if (burn && burns.length && phase === 'events') validateLogs(r)

  for (const l of burns) {
    if (burn) {
      await burn.onCanonicalBurn(tx, r, l)
    } else {
      const original = { from: l.args.from, units: String(l.args.amount) }
      const fields = { from: original.from.toLowerCase(), amount: original.units }

      if (!(await projectLegacyEvent(tx, p, r, l.logIndex, 'burn', fields, original))) {
        await observed(l, 'burn', fields)
      }
    }
  }
}

async function indexReceipt(
  tx: Sql,
  p: Deployment,
  { receipt: r, logs: window, phase }: Window,
  burn?: BurnConsumer,
) {
  const validStatus = r.status === 'success' || r.status === 'reverted'
  requireThat(validStatus, 'Invalid mined status')

  if (r.status === 'reverted' && window.some((l) => isAddressEqual(l.address, p.token))) {
    await verifyRevertedTokenWindow(tx, p, r, window)
  }

  const logs = window.filter((l) => isAddressEqual(l.address, p.token))

  if (phase !== 'events') {
    for (const l of parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs })) {
      await recordTokenActivity(tx, p, r, l.logIndex, l.args.from, l.args.to, l.args.amount, true)
    }
  }

  if (phase === 'transfers') return

  const observed = (l: Log, kind: string, fields: object) =>
    linkEvent(tx, p.chainId, r, l.address, l.logIndex!, kind, fields, null)

  await indexTokenTransfersAndMints(tx, p, r, logs, observed)
  await indexGuardAndControllerLogs(tx, p, r, window, observed)
  await indexBurns(tx, p, r, logs, phase, observed, burn)
}

async function commitCursorProgress(
  tx: Sql,
  p: Deployment,
  scope: readonly [number, string],
  prior: Record<string, any>,
  page: ScanPage,
) {
  if (page.next) {
    await tx.query(
      `INSERT INTO scan_partial VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(chain_id,token) DO UPDATE SET next_tx=excluded.next_tx,
      next_log=excluded.next_log,large=excluded.large`,
      [
        ...scope,
        String(page.last),
        page.hash,
        page.next.transaction,
        page.next.offset,
        page.next.large ? JSON.stringify(page.next.large) : null,
      ],
    )
    return
  }

  await tx.query('DELETE FROM scan_partial WHERE chain_id=$1 AND token=$2', [...scope])

  if (prior.anchor && page.last >= BigInt(prior.anchor)) {
    await tx.query(
      `DELETE FROM scan_cursors WHERE chain_id=$1 AND emitter=$2 AND stream='replay-anchor'`,
      [...scope],
    )
  }

  if (prior.gap && BigInt(prior.gap) === page.last) {
    const left = await tx.query(
      `SELECT 1 FROM scan_exceptions WHERE chain_id=$1
      AND token=$2 AND block_number=$3 LIMIT 1`,
      [...scope, prior.gap],
    )
    requireThat(!left.rows.length, 'Deferred receipt not replayed')
  }

  await tx.query(
    `INSERT INTO scan_cursors VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(chain_id,emitter,stream) DO UPDATE SET block_number=excluded.block_number,
    block_hash=excluded.block_hash`,
    [...scope, 'activity', String(page.last), page.hash],
  )

  // Only a page fully indexed from the prior cursor can certify this report cut.
  await tx.query(
    `INSERT INTO scan_cursors SELECT $1,$2,'settlement',$3::bigint,$4
    WHERE NOT EXISTS (SELECT FROM settlement_gaps WHERE block_number<=$3::bigint)
    AND NOT EXISTS (SELECT FROM unverified_legacy_events
      WHERE chain_id=$1::bigint AND block_number<=$3::bigint)
    ON CONFLICT(chain_id,emitter,stream) DO UPDATE SET block_number=excluded.block_number,
    block_hash=excluded.block_hash`,
    [p.chainId, p.controller.toLowerCase(), String(page.last), page.hash],
  )
}

export function scanner(
  db: Database,
  p: Deployment,
  source: LogSource,
  settle: (tx: Sql, receipt: Window['receipt']) => Promise<void>,
  hooks: Hooks = {},
  burn?: BurnConsumer,
  observeHead?: (height: bigint) => void,
  preparePage?: (work: readonly Window[]) => Promise<void>,
) {
  // Keep at most the current large body across ticks. Canonical headers are rechecked on every
  // page; restart needs only SQL, and a failed pass discards the cached RPC response.
  let cached: Window['receipt'] | undefined
  const scope = [p.chainId, p.token.toLowerCase()] as const
  const read = async (tx: Sql) =>
    (
      await tx.query(
        `SELECT c.block_number::text,c.block_hash,
    e.block_number::text AS gap,e.block_hash AS gap_hash,
    a.block_number::text AS anchor,a.block_hash AS anchor_hash,
    s.block_number::text AS partial_block,s.block_hash AS partial_hash,s.next_tx,s.next_log,s.large
    FROM (SELECT 1) singleton LEFT JOIN LATERAL (SELECT block_number,block_hash FROM scan_cursors
      WHERE chain_id=$1 AND emitter=$2 AND stream='activity') c ON true LEFT JOIN scan_partial s
      ON s.chain_id=$1 AND s.token=$2 LEFT JOIN LATERAL (SELECT block_number,block_hash
      FROM scan_exceptions WHERE chain_id=$1 AND token=$2 ORDER BY block_number LIMIT 1) e ON true
      LEFT JOIN scan_cursors a ON a.chain_id=$1 AND a.emitter=$2 AND a.stream='replay-anchor'`,
        [...scope],
      )
    ).rows[0]!

  return async function scanPage() {
    const prior = await db.transaction(read)
    requireThat((await source.chainId()) === p.chainId, 'Wrong scan chain')

    if (prior.block_hash) {
      requireThat(
        (await source.blockHash(BigInt(prior.block_number))) === prior.block_hash,
        'Finalized checkpoint changed',
      )
    }

    if (prior.anchor_hash) {
      requireThat(
        (await source.blockHash(BigInt(prior.anchor))) === prior.anchor_hash,
        'Legacy checkpoint changed',
      )
    }

    const first = prior.block_hash ? BigInt(prior.block_number) + 1n : p.startBlock
    const head = await source.head()
    observeHead?.(head)
    let partial: DensePosition | undefined

    if (prior.partial_hash) {
      requireThat(first === BigInt(prior.partial_block), 'Partial checkpoint changed')
      requireThat(
        (await source.blockHash(first)) === prior.partial_hash,
        'Partial checkpoint changed',
      )
      partial = {
        block: first,
        hash: prior.partial_hash,
        transaction: prior.next_tx,
        offset: prior.next_log,
        large: prior.large ?? undefined,
      }
    }

    if (head < first) return false

    let last = head

    if (prior.gap) {
      const gap = BigInt(prior.gap)
      requireThat(gap >= first, 'Unreplayed receipt behind checkpoint')

      if (gap === first) {
        requireThat((await source.blockHash(first)) === prior.gap_hash, 'Deferred block changed')
        partial ??= { block: first, hash: prior.gap_hash, transaction: 0, offset: 0 }
      } else if (gap <= head) {
        last = gap - 1n
      }
    }

    const priorBody = cached
    cached = undefined
    const page = await scanPlan(source, p, first, last, partial, priorBody)
    requireThat((await source.blockHash(page.last)) === page.hash, 'Scan checkpoint changed')
    await preparePage?.(page.work)

    const committed = await db.transaction(async (tx) => {
      await lock(tx, 'activity:' + scope.join(':'))

      if (JSON.stringify(await read(tx)) !== JSON.stringify(prior)) return false

      for (const w of page.work) {
        if (w.settle) await settle(tx, w.receipt)

        await indexReceipt(tx, p, w, burn)

        if (w.finished && prior.gap && w.receipt.blockNumber === BigInt(prior.gap)) {
          await tx.query(
            `DELETE FROM scan_exceptions WHERE chain_id=$1 AND token=$2
            AND tx_hash=$3 AND block_hash=$4 AND log_count=$5`,
            [...scope, w.receipt.transactionHash, w.receipt.blockHash, w.receipt.logs.length],
          )
        }
      }

      await commitCursorProgress(tx, p, scope, prior, page)
      await hooks.beforeCursorCommit?.()
      return true
    })

    if (committed && page.next?.large) cached = page.work.at(-1)?.receipt

    return committed
  }
}
