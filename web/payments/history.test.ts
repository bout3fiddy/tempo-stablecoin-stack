// History feed validation and paging: realistic mixed pages, stable older pages under polling,
// explicit new-record boundaries, end of history, errors and session expiry.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { HttpError } from '../http'
import { m, owner, recipient } from '../tests/samples'
import type { payments, Snapshot } from './api'
import {
  arrivals,
  historyChanged,
  historyPage,
  historyPageSize,
  maxHistoryCursors,
  newerCursor,
  olderCursor,
  type HistoryPage,
} from './history'
import { Feed, mixedWallet, type WireItem } from './history.test-support'
import { Journal } from './journal'
import { PaymentSession } from './paymentSession'
import { tokenUnits } from '../../shared/units'

const unexpected = async (): Promise<never> => assert.fail('Unexpected payment call')

function parse(feed: Feed, before: string | null = null) {
  const wire = feed.page(before)
  return historyPage(wire, BigInt(wire.block))
}

function gate<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { resolve, promise }
}

function setup(feed: Feed, api: Partial<ReturnType<typeof payments>> = {}, expire = () => {}) {
  const values = new Map<string, string>()
  const journal = new Journal(
    {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
    owner,
    m,
  )
  const reads: (string | null)[] = []
  const snapshot = (): Snapshot => ({
    finalized: { block: feed.head, units: tokenUnits(1n) },
    pending: [],
    pendingMore: false,
    history: parse(feed),
  })
  const session = new PaymentSession(
    { id: 'AA', publicKey: '0x00', rpId: 'localhost', address: owner },
    m,
    journal,
    {
      snapshot: async () => snapshot(),
      history: async (before) => {
        reads.push(before)
        return parse(feed, before)
      },
      create: unexpected,
      get: unexpected,
      signature: unexpected,
      cancel: unexpected,
      ...api,
    },
    expire,
    navigator.locks,
  )
  session.mount()
  return { session, reads }
}

const shown = (s: PaymentSession) => {
  const v = s.view()
  return (v.history.page === 0 ? v.snapshot!.history! : v.history.older!).items.map((i) => i.key)
}

test('pages validate keys, links, chain order, head and cursor shape', () => {
  const feed = mixedWallet(owner, recipient, 30)
  const wire = feed.page()
  const ok = historyPage(wire, BigInt(wire.block))
  assert.equal(ok.items.length, historyPageSize)
  const linked = ok.items.find((i) => i.request && i.movement)
  assert.ok(!linked || linked.request!.units === linked.movement!.units)

  const broken: [string, (w: typeof wire) => unknown][] = [
    ['Duplicate', (w) => ({ ...w, items: [w.items[0], w.items[0]], next: null })],
    ['key does not match', (w) => ({ ...w, items: [{ ...w.items[0]!, key: 'op:x' }], next: null })],
    ['different block', (w) => ({ ...w, block: '1' })],
    ['out of order', (w) => ({ ...w, items: w.items.slice(3, 5).reverse(), next: null })],
    ['Short page', (w) => ({ ...w, items: w.items.slice(0, 2) })],
    ['Invalid history cursor', (w) => ({ ...w, next: '1.2.3' })],
    ['Unexpected fields', (w) => ({ ...w, items: [{ ...w.items[0]!, extra: 1 }], next: null })],
    ['Unexpected list size', (w) => ({ ...w, items: [...w.items, w.items[0]] })],
  ]

  for (const [message, mutate] of broken)
    assert.throws(() => historyPage(mutate(wire), BigInt(wire.block)), new RegExp(message), message)

  // A linked entry whose movement amount differs from its request is never displayed.
  const pair = new Feed(owner, recipient)
  const item = pair.movement(5, 0, 'outgoing', 7n, { request: { kind: 'transfer', micros: 1n } })
  const bad: WireItem = { ...item, request: { ...item.request!, units: '8' } }
  assert.throws(
    () => historyPage({ block: '5', items: [bad], next: null }, 5n),
    /Linked request and movement differ/,
  )
  assert.throws(() => historyPage({ block: null, items: [item], next: null }, null), /Movement/)
})

test('paging reaches every older record exactly once and ends explicitly', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 140 }), async (credits) => {
      const feed = mixedWallet(owner, recipient, credits)
      const { session, reads } = setup(feed)
      await session.poll()
      const seen = [...shown(session)]

      for (
        let n = 0;
        n < 20 && olderCursor(session.view().history, session.view().snapshot!.history);
        n++
      ) {
        await session.older()
        assert.equal(session.view().history.page, n + 1)
        assert.ok(shown(session).length <= historyPageSize)
        seen.push(...shown(session))
      }

      assert.deepEqual(
        seen,
        feed.items.map((i) => i.key),
      )
      assert.equal(reads.length, Math.max(0, Math.ceil(feed.items.length / historyPageSize) - 1))
      assert.equal(olderCursor(session.view().history, session.view().snapshot!.history), null)
    }),
    { seed: 20409, numRuns: 25 },
  )
})

test('an older page stays fixed while polls bring new records, which are announced', async () => {
  const feed = mixedWallet(owner, recipient, 100)
  const { session, reads } = setup(feed)
  await session.poll()
  await session.older()
  await session.older()
  const before = shown(session)
  assert.equal(session.view().history.page, 2)

  // Three new credits, one new open request and a status change arrive across two polls.
  for (let b = 2001; b <= 2003; b++) feed.movement(b, 0, 'incoming', 5n)

  feed.request('deposit', 'funded', 9_000_000n, 1_800_000_000_000_000n)
  await session.poll()
  await session.poll()
  assert.deepEqual(shown(session), before, 'no shift, duplicate or omission on page 3')
  assert.equal(reads.length, 2, 'polls never re-read older pages')
  const view = session.view()
  assert.equal(arrivals(view.history, view.snapshot!.history).length, 4)

  // Back one page re-reads that page by its own cursor; it is unchanged as well.
  const second = reads[0]!
  await session.newer()
  assert.equal(reads.at(-1), second)
  assert.equal(session.view().history.page, 1)
  assert.deepEqual(
    shown(session),
    parse(feed, second).items.map((i) => i.key),
  )

  // Newest returns to the live page and accepts what it shows as seen.
  session.newest()
  assert.equal(session.view().history.page, 0)
  assert.equal(arrivals(session.view().history, session.view().snapshot!.history).length, 0)
  assert.equal(shown(session)[0], feed.items[0]!.key)
})

test('a failed read keeps the page on screen; a late page never overwrites newest', async () => {
  const feed = mixedWallet(owner, recipient, 60)
  let fail = true
  const late = gate<HistoryPage>()
  let expired = 0
  const { session } = setup(feed, {
    history: async (before) => {
      if (fail) throw new HttpError(503)

      return before === 'late' ? late.promise : parse(feed, before)
    },
  })
  await session.poll()
  const first = shown(session)
  await session.older()
  assert.equal(session.view().history.page, 0)
  assert.deepEqual(shown(session), first)
  assert.match(session.view().history.error, /Older entries unavailable/)
  assert.equal(session.view().history.loading, false)
  fail = false
  await session.older()
  assert.equal(session.view().history.page, 1)
  assert.equal(session.view().history.error, '')

  // Newest while an older read is in flight: the late answer is ignored.
  const slow = setup(feed, { history: () => late.promise })
  await slow.session.poll()
  const pending = slow.session.older()
  assert.equal(slow.session.view().history.loading, true)
  slow.session.newest()
  late.resolve(parse(feed, feed.page().next))
  await pending
  assert.equal(slow.session.view().history.page, 0)
  assert.equal(slow.session.view().history.loading, false)

  // An expired session during a page read signs out instead of showing a page error.
  const gone = setup(
    feed,
    { history: async () => Promise.reject(new HttpError(401)) },
    () => expired++,
  )
  await gone.session.poll()
  await gone.session.older()
  assert.equal(expired, 1)
})

test('a rolling cursor window reaches the oldest entry with bounded memory', async () => {
  const pages = maxHistoryCursors + 8
  const feed = mixedWallet(owner, recipient, pages * historyPageSize)
  const { session, reads } = setup(feed)
  await session.poll()
  const seen = [...shown(session)]

  for (
    let n = 0;
    n < 200 && olderCursor(session.view().history, session.view().snapshot!.history);
    n++
  ) {
    await session.older()
    seen.push(...shown(session))
    const h = session.view().history
    assert.ok(h.cursors.length <= maxHistoryCursors)
    assert.equal(h.page, h.dropped + h.cursors.length)
  }

  // Every entry once, in order, well past the window; the window holds only the newest end.
  assert.deepEqual(
    seen,
    feed.items.map((i) => i.key),
  )
  const deepest = session.view().history
  assert.ok(deepest.page > maxHistoryCursors)
  assert.equal(deepest.cursors.length, maxHistoryCursors)
  assert.equal(deepest.dropped, deepest.page - maxHistoryCursors)

  // Newer walks back through the remembered pages, each re-read by its own cursor.
  for (let n = 1; n < maxHistoryCursors; n++) {
    await session.newer()
    assert.equal(session.view().history.page, deepest.page - n)
  }

  // At the window edge Newer is unavailable and makes no request; Newest still works.
  const edge = session.view().history
  assert.equal(newerCursor(edge), null)
  const before = reads.length
  await session.newer()
  assert.equal(reads.length, before)
  assert.equal(session.view().history.page, edge.page)
  session.newest()
  assert.equal(session.view().history.page, 0)
})

test('a status change mid-walk refuses the cursor; newest restarts a consistent walk', async () => {
  const feed = mixedWallet(owner, recipient, 100)
  const { session } = setup(feed)
  await session.poll()
  await session.older()
  const page = shown(session)

  // An existing request settles: older cursors are refused, the page on screen stays.
  feed.change()
  await session.older()
  assert.equal(session.view().history.page, 1)
  assert.deepEqual(shown(session), page)
  assert.equal(session.view().history.error, historyChanged)
  await session.newer()
  assert.equal(session.view().history.page, 0)

  // A fresh first page carries the new fingerprint; the walk then reaches every entry once.
  await session.poll()
  const seen = [...shown(session)]

  for (
    let n = 0;
    n < 20 && olderCursor(session.view().history, session.view().snapshot!.history);
    n++
  ) {
    await session.older()
    seen.push(...shown(session))
  }

  assert.equal(session.view().history.error, '')
  assert.deepEqual(
    seen,
    feed.items.map((i) => i.key),
  )
})
