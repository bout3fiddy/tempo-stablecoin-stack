// The history properties over generated ledgers (pages.database.test.ts, and the witnesses of
// sim/witness/domain-history.ts). Each case seed draws a ledger (ledger.ts), writes it into a
// migrated database inside one transaction that is always rolled back, walks the production
// history pages (server/payments/history.ts) and judges them against the independent model
// (model.ts). A mutant (mutants.ts) rewrites the history SQL on the case's connection.
import { isDeepStrictEqual } from 'node:util'
import type pg from 'pg'
import type { Address } from 'viem'
import type { Sql } from '../../../db/index.ts'
import {
  HistoryChanged,
  historyPage,
  parseHistoryCursor,
  pinnedBlock,
  type HistoryPage,
} from '../../../server/payments/history.ts'
import { Random } from '../../random.ts'
import { change, generate, insert, owners, scope, type ChangeKind } from './ledger.ts'
import {
  entities,
  fingerprint,
  items,
  pageSize,
  pages,
  readLedger,
  type Ledger,
  type Page,
} from './model.ts'
import { historyMutant, type HistoryMutant } from './mutants.ts'

class Rollback extends Error {}

/** Runs `work` in a transaction that never commits; statement errors stay inside a savepoint. */
async function rolledBack<T>(client: pg.Client, work: (tx: Sql) => Promise<T>) {
  let value: T | undefined
  const tx: Sql = {
    query: (text, args) => client.query(text, args),
    exec: async (text) => {
      await client.query(text)
    },
  }
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')

  try {
    value = await work(tx)
    throw new Rollback()
  } catch (error) {
    if (!(error instanceof Rollback)) throw error
  } finally {
    await client.query('ROLLBACK')
  }

  return value as T
}

/** The history SQL on `tx`, through `rewrite`, each page read inside its own savepoint. */
function reader(tx: Sql, rewrite: (sql: string) => string) {
  const rewritten: Sql = {
    query: (text, args) => tx.query(rewrite(text), args),
    exec: (text) => tx.exec(rewrite(text)),
  }
  let n = 0
  return async (owner: Address, head: bigint | null, before: string | null) => {
    const point = `page_${++n}`
    await tx.query(`SAVEPOINT ${point}`)

    try {
      const page = await historyPage(
        rewritten,
        { ...scope, owner },
        head,
        before === null ? null : parseHistoryCursor(before),
      )
      await tx.query(`RELEASE SAVEPOINT ${point}`)
      return page
    } catch (error) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${point}`)
      throw error
    }
  }
}

type Read = ReturnType<typeof reader>

/** As the wire carries it (the route JSON-encodes the page). */
const wire = (p: HistoryPage): Page => JSON.parse(JSON.stringify(p)) as Page

/** Every page of `owner`'s walk from newest, or the error that stopped it. */
async function walk(read: Read, owner: Address, head: bigint | null) {
  const out: Page[] = []
  let before: string | null = null

  for (let n = 0; n < 60; n++) {
    const page = wire(await read(owner, head, before))
    out.push(page)

    if (!page.next) return out

    before = page.next
  }

  throw new Error('the walk did not end within 60 pages')
}

/** What differs between a walk and the model's pages, if anything. */
function differ(label: string, got: Page[], want: Page[]): string[] {
  if (isDeepStrictEqual(got, want)) return []

  const at = got.findIndex((p, i) => !isDeepStrictEqual(p, want[i]))
  const g = got[at]
  const w = want[at]
  let detail = `${got.length} pages, model ${want.length}`

  if (g && w) {
    const k = g.items.findIndex((x, i) => !isDeepStrictEqual(x, w.items[i]))
    const page = `page ${at + 1}`
    detail =
      k >= 0
        ? `${page} item ${k + 1}: ${JSON.stringify(g.items[k])}, ` +
          `model ${JSON.stringify(w.items[k])}`
        : g.block !== w.block
          ? `${page} block ${g.block}, model ${w.block}`
          : `${page}: ${g.items.length} items next ${g.next}, ` +
            `model ${w.items.length} next ${w.next}`
  }

  return [`${label}: ${detail}`]
}

/** The shape every walk has, whatever the ledger: bounded pages, keys once, nothing foreign. */
function shape(label: string, walked: Page[], l: Ledger): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const own = new Set(l.ops.map((o) => o.id))

  for (const [i, p] of walked.entries()) {
    if (p.items.length > pageSize) out.push(`${label}: page ${i + 1} has ${p.items.length} items`)

    if (p.next && p.items.length !== pageSize)
      out.push(`${label}: page ${i + 1} is short (${p.items.length}) but not the last`)

    for (const item of p.items) {
      for (const e of entities(item)) {
        if (seen.has(e)) out.push(`${label}: ${e} appears twice`)

        seen.add(e)
      }

      if (item.request && !own.has(item.request.id))
        out.push(`${label}: request ${item.request.id} is not this wallet's`)

      if (item.movement && (p.block === null || BigInt(item.movement.block) > BigInt(p.block)))
        out.push(`${label}: movement at block ${item.movement.block} above the pin ${p.block}`)
    }
  }

  return out
}

export interface CaseResult {
  violations: string[]
  /** Statements the mutant changed (0: not exercised). */
  applied: number
  /** Walk hazards a change exposed: an entity shown twice, or one never shown. */
  hazards: ('repeat' | 'skip')[]
}

/**
 * Property 1: for every wallet of a generated ledger, the walk from newest is exactly the model's
 * pages (order, links, cursors) at the wallet's pinned block, and before any pinned read it shows
 * requests only.
 */
export async function walkCase(
  client: pg.Client,
  seed: bigint,
  mutant?: HistoryMutant,
): Promise<CaseResult> {
  const rewrite = historyMutant(mutant)
  const violations = await rolledBack(client, async (tx) => {
    const g = generate(new Random(seed))
    await insert(tx, g)
    const read = reader(tx, rewrite)
    const out: string[] = []

    for (const [name, owner] of Object.entries(owners)) {
      const head = await pinnedBlock(tx, scope, owner)
      const model = await readLedger(tx, scope, owner)
      const label = `case ${seed} wallet ${name}`
      let walked: Page[]

      try {
        walked = await walk(read, owner, head)
      } catch (error) {
        out.push(`${label}: ${(error as Error).message}`)
        continue
      }

      out.push(...shape(label, walked, model), ...differ(label, walked, pages(model)))

      if (head === null && walked.some((p) => p.items.some((i) => i.movement)))
        out.push(`${label}: a wallet before its first pinned read shows a movement`)
    }

    return out
  })
  return { violations, applied: rewrite.applied, hazards: [] }
}

const changes: ChangeKind[] = ['open', 'movements', 'pin', 'others', 'resolve', 'prove']

/**
 * Property 2: a walk of wallet A meets a change after its k-th page. Changes that move no
 * existing entry (new open requests, movements above the pin, a pin that advances, other
 * wallets) leave every page an issued cursor opens exactly as it was; a change that may move one
 * (a request resolved, a pending leg proven) refuses every issued cursor (409). Either way the
 * walk never repeats an entry and never skips one that existed before the change, and a fresh
 * walk is the model's pages at the new pin.
 */
export async function changeCase(
  client: pg.Client,
  seed: bigint,
  mutant?: HistoryMutant,
): Promise<CaseResult> {
  const rewrite = historyMutant(mutant)
  const hazards = new Set<'repeat' | 'skip'>()
  const violations = await rolledBack(client, async (tx) => {
    const r = new Random(seed)
    const g = generate(r)

    if (!g.pins.has(owners.a)) g.pins.set(owners.a, 40n)

    await insert(tx, g)
    const read = reader(tx, rewrite)
    const label = `case ${seed}`
    const out: string[] = []
    const head = (await pinnedBlock(tx, scope, owners.a))!
    const before = await readLedger(tx, scope, owners.a)
    let walked: Page[]

    try {
      walked = await walk(read, owners.a, head)
    } catch (error) {
      return [`${label}: ${(error as Error).message}`]
    }

    const k = 1 + r.int(walked.length)
    const kinds = changes.filter(() => r.chance(0.35))
    const done = await change(tx, r, g, kinds.length ? kinds : [r.pick(changes)])
    const at = `${label} (pages ${walked.length}, change after page ${k}: ${done.join(', ')})`
    const after = await readLedger(tx, scope, owners.a)
    const moved = fingerprint({ ...after, head }) !== fingerprint(before)

    // Every cursor issued before the change: refused, or the page it opened before.
    for (let j = 0; j < walked.length - 1; j++) {
      let page: Page | undefined
      let refused = false

      try {
        page = wire(await read(owners.a, head, walked[j]!.next))
      } catch (error) {
        if (!(error instanceof HistoryChanged)) {
          out.push(`${at}: cursor ${j + 1}: ${(error as Error).message}`)
          continue
        }

        refused = true
      }

      if (moved && !refused)
        out.push(`${at}: cursor ${j + 1} is not refused after an entry may have moved`)

      if (!moved && refused) out.push(`${at}: cursor ${j + 1} is refused, though nothing moved`)

      if (!moved && page && !isDeepStrictEqual(page, walked[j + 1]))
        out.push(...differ(`${at}: cursor ${j + 1} after the change`, [page], [walked[j + 1]!]))
    }

    // The walk the person sees: k pages before the change, then on from the last cursor.
    const shown = walked.slice(0, k)
    let cursor = shown.at(-1)!.next
    let refused = false

    for (let n = 0; cursor && n < 60; n++) {
      try {
        const page = wire(await read(owners.a, head, cursor))
        shown.push(page)
        cursor = page.next
      } catch (error) {
        if (!(error instanceof HistoryChanged)) {
          out.push(`${at}: ${(error as Error).message}`)
          return out
        }

        refused = true
        break
      }
    }

    const count = new Map<string, number>()

    for (const p of shown)
      for (const item of p.items)
        for (const e of entities(item)) count.set(e, (count.get(e) ?? 0) + 1)

    for (const [e, n] of count)
      if (n > 1) {
        hazards.add('repeat')
        out.push(`${at}: ${e} shown ${n} times`)
      }

    if (!refused) {
      const existed = new Set(items(before).flatMap(entities))

      for (const e of items({ ...after, head }).flatMap(entities))
        if (existed.has(e) && !count.has(e)) {
          hazards.add('skip')
          out.push(`${at}: ${e} existed before the change and was never shown`)
        }
    }

    // From newest, at the wallet's pin now, the walk is the model's.
    const pin = (await pinnedBlock(tx, scope, owners.a))!

    try {
      const fresh = await walk(read, owners.a, pin)
      out.push(...shape(`${at} fresh`, fresh, after), ...differ(`${at} fresh`, fresh, pages(after)))
    } catch (error) {
      out.push(`${at} fresh: ${(error as Error).message}`)
    }

    return out
  })
  return { violations, applied: rewrite.applied, hazards: [...hazards] }
}
