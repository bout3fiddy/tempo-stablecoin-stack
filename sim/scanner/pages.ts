// Scanner paging on real PostgreSQL (S8a-1; replaces integration/scanner.database.test.ts). The
// real scanner (server/workers/reconcile.ts, scan-plan.ts) pages a seeded finalized chain
// (world.ts); every seed draws the history's shape, the scanners, their faults and restarts, and
// the provider's duplicates and orders. Three scenarios, each with its properties:
//
//   - flood: a third-party contract floods block 8 with 16,401 logs, the token's transfer last,
//     while one or two scanners race and a wallet reader polls the projection (walletDTO). Every
//     wallet read shows a fully indexed block (the balance and activity at its block, never a
//     partly paged one), and the paging reaches head 500 within 2*ceil(16401/256)+5 committed
//     pages in all, plus one per intermediate head: the wallet ends at block 500 with balance 4
//     and activity [500, 9, 8, 7].
//   - gap: a legacy scan exception (scan_exceptions) names a dense receipt with more than 256
//     relevant transfers, its early Mint and the matching zero-address transfer in different
//     windows. Under seeded page faults and restarts, replay indexes every relevant transfer in
//     pages of at most 256 (exactly 256 after the first), settles once with the full receipt,
//     hands the burn consumer the full receipt once, clears the exception and completes block 7.
//   - schedule: sparse (1-2) or dense (21-48 receipts, one large) histories, with duplicated and
//     reordered logs. A page faulted before its cursor commit leaves the exact prior state; the
//     first dense page stops inside the large receipt at its 256-log budget; a changed partial
//     checkpoint is refused ("Partial checkpoint changed") without any change; each page reads
//     at most 20 receipts; completion indexes exactly the transfers and burns; a rescan from
//     scratch, with other duplicates and order, changes nothing; a changed finalized checkpoint
//     is refused ("Finalized checkpoint changed").
import { isDeepStrictEqual } from 'node:util'
import { zeroAddress, type Hex, type Log } from 'viem'
import { walletDTO } from '../../server/main/projections.ts'
import type { Receipt } from '../../server/main/ports.ts'
import { scanner } from '../../server/workers/reconcile.ts'
import {
  blockHash,
  events,
  p,
  receipt,
  refused,
  rows,
  ScanChain,
  scannerState,
  simulate,
  txHash,
  word,
  type Entry,
  type Outcome,
  type World,
  type WorldOptions,
} from './world.ts'

/** The flood of the original test: block 8 holds 16,401 logs, the token's transfer last. */
export const floodLogs = 16_401
const floodBlocks = [7n, 8n, 9n, 500n]
const maxLogs = 256
const pagesFor = (logs: number) => 2 * Math.ceil(logs / maxLogs)

export const floodProperties = {
  wallet: 'every wallet read shows a fully indexed block',
  bound: 'paging reaches the head within the bound',
  final: 'the wallet ends at the head with every transfer',
} as const

export async function runFlood(
  cluster: Parameters<typeof simulate>[0],
  seed: bigint,
  options: WorldOptions = {},
): Promise<Outcome> {
  return simulate(cluster, seed, options, async (w) => {
    const rng = w.sim.random.workload.fork('flood')
    const chain = new ScanChain(w.sim, 7n)
    const source = chain.source()
    const transfer = events.transfer(p.issuer, p.sponsor, 1n)
    const foreign: Entry = { ...transfer, address: p.sponsor }

    for (const block of floodBlocks) {
      const entries =
        block === 8n
          ? Array.from({ length: floodLogs }, (_, i) => (i === floodLogs - 1 ? transfer : foreign))
          : [transfer]
      chain.put(receipt(block, 0, txHash(block), entries))
    }

    // The head reaches 500 through up to two intermediate heights, at seeded times. With the head
    // fixed at 500 the scan takes 2*ceil(16401/256)+5 pages: block 7, the two passes over block 8
    // and four ranges of 128 blocks. Each intermediate head can end one range early.
    const heads = [...new Set(Array.from({ length: rng.int(3) }, () => 8n + BigInt(rng.int(492))))]
    heads.sort((a, b) => (a < b ? -1 : 1))
    heads.push(500n)
    const bound = pagesFor(floodLogs) + 5 + heads.length - 1
    let committed = 0
    let reached = false
    let done = false
    const cursor = async () =>
      (await rows(w.db, `SELECT block_number::text AS b FROM scan_cursors WHERE stream='activity'`))
        .at(0)?.b as string | undefined

    async function scan(name: string) {
      const local = w.sim.random.workload.fork(name)
      const page = scanner(w.mutant?.port?.(w.db) ?? w.db, p, source, async () => {})
      // Pages that lose a race count toward a cap; idle polls at the head do not.
      let lost = 0

      while (!done && lost <= bound && committed <= bound) {
        let idle = false

        if (await page()) committed++
        else {
          const at = await cursor()
          idle = at === String(chain.head)

          if (at === '500') reached = done = true
          else if (!idle) lost++
        }

        // The worker's pause between passes: wallet reads and head moves fall between pages.
        await w.runtime.scheduler.sleep(local.pick(idle ? [10, 50] : [1, 2, 5]))
      }
    }

    async function advance() {
      for (const head of heads) {
        await w.runtime.scheduler.sleep(rng.pick([1, 10, 100, 400]))
        chain.head = head
      }
    }

    const balanceAt = async (_: unknown, height: bigint, hash: Hex) => {
      if (hash !== chain.hashOf(height)) w.violate(floodProperties.wallet, `balance at ${hash}`)

      return BigInt(floodBlocks.filter((b) => b <= height).length)
    }

    async function read() {
      const dto = await walletDTO(w.db, p, p.sponsor, balanceAt)

      if (!dto.finalized) return

      const at = BigInt(dto.finalized.block)
      const shown = dto.finalized.activity.map((a) => a.block)
      const expected = floodBlocks.filter((b) => b <= at).reverse().map(String)

      if (
        dto.finalized.balanceUnits !== String(expected.length) ||
        !isDeepStrictEqual(shown, expected)
      )
        w.violate(
          floodProperties.wallet,
          `block ${at}: balance ${dto.finalized.balanceUnits}, activity ${shown.join(',')}`,
        )

      w.notes.reads = Number(w.notes.reads ?? 0) + 1
    }

    async function wallet() {
      const every = rng.pick([10, 50, 200])

      while (!done) {
        await w.runtime.scheduler.sleep(every)
        await read()
      }
    }

    const scanners = Array.from({ length: 1 + rng.int(2) }, (_, i) => `scanner${i + 1}`)
    Object.assign(w.notes, { scanners: scanners.length, heads: heads.join(','), bound })
    const others = [
      w.actor('chain', 'the chain advances', advance),
      w.actor('wallet', floodProperties.wallet, wallet),
    ]
    await Promise.all(
      scanners.map((name) => w.actor(name, 'a scanner completes', () => scan(name))),
    )
    done = true
    await Promise.all(others)
    w.notes.committed = committed

    if (!reached || committed > bound)
      w.violate(floodProperties.bound, `${committed} pages to ${await cursor()}, bound ${bound}`)

    await read()
    const final = await walletDTO(w.db, p, p.sponsor, balanceAt)
    const shown = final.finalized?.activity.map((a) => a.block).join(',')

    if (
      final.finalized?.block !== '500' ||
      final.finalized.balanceUnits !== '4' ||
      shown !== '500,9,8,7'
    )
      w.violate(
        floodProperties.final,
        `block ${final.finalized?.block}, balance ${final.finalized?.balanceUnits}, ` +
          `activity ${shown}`,
      )
  })
}

export const gapProperties = {
  pages: 'replay indexes relevant transfers in pages of 256',
  settle: 'replay settles once with the full receipt',
  burn: 'the burn consumer sees the full receipt once',
  complete: 'replay indexes every relevant transfer and completes the block',
} as const

export interface GapShape {
  /** Logs in the receipt. */
  logs: number
  /** Relevant transfers, logs 0..relevant-1; the Mint follows them. */
  relevant: number
}

/** The seed's legacy receipt: more than 256 relevant transfers, Mint and its transfer apart. */
export function gapShape(w: World): GapShape {
  const rng = w.sim.random.workload.fork('gap-shape')

  // The original receipt (16,402 logs, 300 relevant) is one of the shapes drawn.
  if (rng.chance(0.25)) return { logs: 16_402, relevant: 300 }

  const relevant = 257 + rng.int(344)
  return { logs: relevant + 3 + rng.int(16_402 - relevant - 2), relevant }
}

export async function runGap(
  cluster: Parameters<typeof simulate>[0],
  seed: bigint,
  options: WorldOptions = {},
): Promise<Outcome & { shape?: GapShape | undefined }> {
  let shape: GapShape | undefined
  const outcome = await simulate(cluster, seed, options, async (w) => {
    const rng = w.sim.random.workload.fork('gap')
    shape = gapShape(w)
    const { logs: n, relevant: m } = shape
    const chain = new ScanChain(w.sim, 7n)
    const hash = txHash(1)
    const transfer = events.transfer(p.issuer, p.sponsor, 1n)
    const approval = events.approval(p.issuer, p.sponsor)
    const entries = Array.from({ length: n }, (_, i) =>
      i < m
        ? transfer
        : i === m
          ? events.mint(p.sponsor, 1n)
          : i === n - 2
            ? events.transfer(zeroAddress, p.sponsor, 1n)
            : i === n - 1
              ? events.burn(p.issuer, 1n)
              : approval,
    )
    const r = receipt(7n, 0, hash, entries)
    chain.put(r)
    await rows(w.db, `INSERT INTO scan_exceptions VALUES ($1,$2,$3,7,$4,$5)`, [
      p.chainId,
      p.token,
      hash,
      blockHash(7n),
      n,
    ])

    // Counted only for pages that commit: a faulted page's settlement rolled back with it.
    let settled: number[] = [],
      burns: { index: number; full: boolean }[] = []
    let pending: { settled: number[]; burns: typeof burns } = { settled: [], burns: [] }
    let fault = false
    const make = () =>
      scanner(
        w.mutant?.port?.(w.db) ?? w.db,
        p,
        chain.source(),
        async (_, body) => void pending.settled.push(body.logs.length),
        {
          beforeCursorCommit: async () => {
            if (fault) throw new Error('rollback page')
          },
        },
        {
          async onCanonicalBurn(_, body: Receipt, candidate: Log) {
            pending.burns.push({
              index: candidate.logIndex!,
              full: isDeepStrictEqual(body.logs, r.logs),
            })
          },
        },
      )
    let page = make()
    let pages = 0
    let previous = 0
    const cap = 3 * pagesFor(n) + 20

    for (let attempt = 0; attempt < cap; attempt++) {
      // A restart: the cached receipt body is gone.
      if (rng.chance(0.08)) {
        page = make()
        w.notes.restarts = Number(w.notes.restarts ?? 0) + 1
      }

      fault = rng.chance(0.1)
      w.notes.faults = Number(w.notes.faults ?? 0) + (fault ? 1 : 0)
      pending = { settled: [], burns: [] }
      const error = await refused(page)

      if (fault) {
        if (error !== 'rollback page') w.violate(gapProperties.complete, `faulted: ${error}`)

        continue
      }

      if (error) {
        w.violate(gapProperties.complete, error)
        return
      }

      pages++
      settled = [...settled, ...pending.settled]
      burns = [...burns, ...pending.burns]
      const [facts] = await rows(
        w.db,
        `SELECT (SELECT count(*)::int FROM token_activity) AS n,
        (SELECT count(*)::int FROM scan_exceptions) AS gaps,
        (SELECT block_number::text FROM scan_cursors WHERE stream='activity') AS complete`,
      )
      const indexed = facts!.n as number

      if (indexed - previous > maxLogs || (pages === 1 && indexed !== maxLogs))
        w.violate(gapProperties.pages, `page ${pages}: ${previous} -> ${indexed}`)

      previous = indexed

      if (facts!.complete) {
        if (facts!.complete !== '7' || facts!.gaps !== 0 || indexed !== m + 1)
          w.violate(
            gapProperties.complete,
            `block ${facts!.complete}, ${facts!.gaps} gaps, ${indexed} of ${m + 1} transfers`,
          )

        break
      }
    }

    const [end] = await rows(w.db, 'SELECT count(*)::int AS gaps FROM scan_exceptions')

    if (end!.gaps !== 0 || previous !== m + 1)
      w.violate(gapProperties.complete, `${end!.gaps} gaps, ${previous} of ${m + 1} transfers`)

    if (settled.length !== 1 || settled[0] !== n)
      w.violate(gapProperties.settle, `settled ${settled.length} times (${settled.join(',')})`)

    if (burns.length !== 1 || burns[0]!.index !== n - 1 || !burns[0]!.full)
      w.violate(gapProperties.burn, JSON.stringify(burns))
  })
  return { ...outcome, shape }
}

export const scheduleProperties = {
  fault: 'a faulted page leaves the exact prior state',
  budget: 'the first dense page stops at its log budget',
  partial: 'a changed partial checkpoint is refused without change',
  reads: 'a page reads at most 20 receipts',
  complete: 'completion indexes exactly the transfers and burns',
  rescan: 'a rescan changes nothing',
  finalized: 'a changed finalized checkpoint is refused',
} as const

export interface Shape {
  count: number
  /** Index of the large receipt (dense histories only). */
  large?: number
  /** Approvals in the large receipt, before its transfer and burn. */
  approvals: number
  steps: { fault: boolean; reverse: boolean; copies: number; reversed: boolean }[]
}

export function scheduleShape(w: World): Shape {
  const rng = w.sim.random.workload.fork('schedule-shape')
  const dense = rng.chance(0.5)
  const count = dense ? 21 + rng.int(28) : 1 + rng.int(2)
  const steps = Array.from({ length: 2 + rng.int(4) }, () => ({
    fault: rng.chance(0.5),
    reverse: rng.chance(0.5),
    copies: 1 + rng.int(3),
    reversed: rng.chance(0.5),
  }))
  return {
    count,
    ...(dense && { large: rng.int(20) }),
    approvals: 255 + rng.int(150),
    steps,
  }
}

export async function runSchedule(
  cluster: Parameters<typeof simulate>[0],
  seed: bigint,
  options: WorldOptions = {},
): Promise<Outcome & { shape?: Shape | undefined }> {
  let shape: Shape | undefined
  const outcome = await simulate(cluster, seed, options, async (w) => {
    shape = scheduleShape(w)
    const { count, large } = shape
    const chain = new ScanChain(w.sim, 7n)
    let index = 0

    for (let i = 0; i < count; i++) {
      const entries =
        i === large
          ? [
              ...Array<Entry>(shape.approvals).fill(events.approval(p.issuer, p.sponsor)),
              events.transfer(p.issuer, p.sponsor, 1n),
              events.burn(p.issuer, 1n),
            ]
          : [events.transfer(p.issuer, p.sponsor, 1n)]
      chain.put(receipt(7n, i, txHash(i + 1), entries, index))
      index += entries.length
    }

    const forked = word(3, 7)
    // Every page is a fresh scanner: a restart, with no cached receipt body.
    const run = (fault = false) =>
      scanner(w.mutant?.port?.(w.db) ?? w.db, p, chain.source(), async () => {}, {
        beforeCursorCommit: async () => {
          if (fault) throw new Error('rollback page')
        },
      })()
    const facts = async () =>
      (
        await rows(
          w.db,
          `SELECT (SELECT count(*)::int FROM token_activity) AS transfers,
          (SELECT count(*)::int FROM finalized_events
            WHERE event_type='burn' AND operation_id IS NULL) AS burns,
          (SELECT count(*)::int FROM scan_cursors WHERE stream='activity') AS complete,
          (SELECT next_tx FROM scan_partial) AS tx,(SELECT next_log FROM scan_partial) AS offset`,
        )
      )[0]!
    const expectRefusal = async (property: string, pattern: RegExp, fault = false) => {
      const before = await scannerState(w.db)
      const error = await refused(() => run(fault))

      if (!error || !pattern.test(error)) w.violate(property, `refused with ${error}`)

      if ((await scannerState(w.db)) !== before) w.violate(property, 'the state changed')
    }
    let complete = false
    let step = shape.steps[0]!

    for (let i = 0; i < 10 && !complete; i++) {
      step = shape.steps[i % shape.steps.length]!
      chain.copies = step.copies
      chain.reverse = step.reversed
      chain.order = (logs) => (step.reverse ? logs.reverse() : logs)

      if (i === 1) {
        const at = await facts()

        if (large !== undefined && (at.tx !== large || at.offset !== maxLogs - large))
          w.violate(scheduleProperties.budget, `stopped at ${at.tx}/${at.offset}`)

        if (at.tx !== null) {
          chain.forks.set(7n, forked)
          await expectRefusal(scheduleProperties.partial, /Partial checkpoint changed/)
          chain.forks.delete(7n)
        }
      }

      if (step.fault || i === 0)
        await expectRefusal(scheduleProperties.fault, /^rollback page$/, true)

      chain.receiptReads = 0
      const error = await refused(() => run())

      if (error) w.violate(scheduleProperties.complete, error)

      if (chain.receiptReads > 20)
        w.violate(scheduleProperties.reads, `${chain.receiptReads} receipt reads`)

      const after = await facts()

      if (after.complete) {
        complete = true
        const burns = large === undefined ? 0 : 1

        if (after.transfers !== count || after.burns !== burns || after.tx !== null)
          w.violate(scheduleProperties.complete, JSON.stringify(after))
      }
    }

    if (!complete) {
      w.violate(scheduleProperties.complete, 'not complete after 10 pages')
      return
    }

    // Rescan from scratch with other duplicates and order: every row is already there.
    const final = await scannerState(w.db)
    await rows(w.db, `DELETE FROM scan_cursors WHERE stream='activity'`)
    const reversed = !step.reverse
    chain.copies = 3
    chain.order = (logs) => (reversed ? logs.reverse() : logs)

    for (let i = 0; i < 10 && !(await facts()).complete; i++) {
      const error = await refused(() => run())

      if (error) w.violate(scheduleProperties.rescan, error)
    }

    if ((await scannerState(w.db)) !== final)
      w.violate(scheduleProperties.rescan, 'the state changed')

    chain.forks.set(7n, forked)
    await expectRefusal(scheduleProperties.finalized, /Finalized checkpoint changed/)
  })
  return { ...outcome, shape }
}
