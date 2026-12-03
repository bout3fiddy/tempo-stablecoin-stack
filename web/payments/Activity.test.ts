// Property tests for the activity panel and receipts over generated wallet snapshots.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { zeroAddress, type Address, type Hex } from 'viem'
import { id as sampleId, m, owner, recipient } from '../tests/samples'
import { Activity, Receipt, TransactionHistory, labels } from './Activity'
import type { Operation, State } from './api'
import { initialHistory, keyOf, type HistoryItem } from './history'
import type { Entry } from './journal'
import type { DisplaySnapshot } from './paymentSession'
import type { Kind } from './terms'
import {
  MAX_BANK_CENTS,
  cents,
  centsToUnits,
  tokenUnits,
  type TokenUnits,
} from '../../shared/units'

const open: State[] = ['prepared', 'funded', 'queued', 'submitted', 'unknown', 'burned']
const done: State[] = ['finalized', 'failed', 'expired']
const kinds: Kind[] = ['deposit', 'transfer', 'redemption']
const hex = (n: number, bytes: number) => `0x${n.toString(16).padStart(bytes * 2, '0')}` as Hex
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

// A bank amount is whole cents up to $100, as the server sends it (history.ts refuses others).
const row = (states: State[]) =>
  fc
    .record({
      n: fc.integer({ min: 1, max: 4 }),
      kind: fc.constantFrom(...kinds),
      state: fc.constantFrom(...states),
      units: fc.bigInt({ min: 1n, max: 10n ** 12n }),
    })
    .map((r) => ({
      ...r,
      units:
        r.kind === 'transfer'
          ? tokenUnits(r.units)
          : centsToUnits(cents(1n + (r.units % MAX_BANK_CENTS))),
    }))

// Ids are small so generated rows sometimes collide with the saved instruction's id.
const snapshot = fc
  .record({
    pending: fc.uniqueArray(row(open), { maxLength: 6, selector: (r) => r.n }),
    recent: fc.uniqueArray(row(done), { maxLength: 6, selector: (r) => r.n }),
    moves: fc.uniqueArray(
      fc.record({
        n: fc.integer({ min: 1, max: 1e9 }),
        incoming: fc.boolean(),
        mint: fc.boolean(),
        own: fc.boolean(),
        units: fc.bigInt({ min: 1n, max: 10n ** 12n }).map(tokenUnits),
      }),
      { maxLength: 6, selector: (r) => r.n },
    ),
    history: fc.boolean(),
    stale: fc.constantFrom(undefined, 'wallet', 'finalized'),
    entry: fc.option(
      fc.record({ kind: fc.constantFrom(...kinds), state: fc.constantFrom(...open, ...done) }),
    ),
  })
  .map(({ pending, recent, moves, stale, entry, history }) => {
    const toRow = (r: { n: number; kind: Kind; state: State; units: TokenUnits }) => ({
      id: uuid(r.n),
      kind: r.kind,
      state: r.state,
      units: r.units,
    })

    // Resolved requests use ids above the movement ids; own movements carry their request.
    const items: HistoryItem[] = [
      ...recent.map((r) => ({
        key: `op:${uuid(r.n + 2e9)}`,
        request: { ...toRow(r), id: uuid(r.n + 2e9), createdAt: '2026-03-01T00:00:00.000Z' },
        movement: null,
      })),
      ...moves.map((a, i) => {
        const request = a.own
          ? {
              id: uuid(a.n),
              kind: 'transfer' as const,
              units: a.units,
              state: 'finalized' as const,
              createdAt: '2026-03-01T00:00:00.000Z',
            }
          : null
        const movement = {
          hash: hex(a.n, 32),
          block: 90n - BigInt(i),
          logIndex: 0n,
          direction: a.incoming ? ('incoming' as const) : ('outgoing' as const),
          units: a.units,
          counterparty: (a.mint ? zeroAddress : recipient) as Address,
        }
        return { key: keyOf(request, movement), request, movement }
      }),
    ]
    const snap: DisplaySnapshot = {
      finalized: { block: 100n, units: tokenUnits(5n) },
      pending: pending.map(toRow),
      pendingMore: false,
      history: history ? { block: 100n, items, next: null } : null,
      stale,
    }
    const saved: Entry | null = entry && {
      key: uuid(1),
      id: sampleId,
      handedOff: false,
      terms:
        entry.kind === 'transfer'
          ? { kind: 'transfer', amount: '1', recipient }
          : { kind: entry.kind, amount: '1.00', alias: 'fake:checking' },
    }
    const op: Operation | null = entry && {
      id: sampleId,
      owner,
      state: entry.state,
      terms: saved!.terms,
      quote: null,
      receipt: null,
    }
    return { snap, saved, op }
  })

const render = (
  snap: DisplaySnapshot | null,
  entry: Entry | null,
  op: Operation | null,
  extra: Partial<ComponentProps<typeof Activity>> = {},
) =>
  renderToStaticMarkup(
    createElement(Activity, { snapshot: snap, entry, op, m, select: () => {}, ...extra }),
  )

function panels(html: string) {
  const [, pending = '', history = ''] = html.split(/<section role="tabpanel"[^>]*>/)
  return { pending, history }
}

test('pending tab lists every open operation once, plus the saved instruction while open', () => {
  fc.assert(
    fc.property(snapshot, ({ snap, saved, op }) => {
      const html = render(snap, saved, op)
      const { pending } = panels(html)

      // The saved instruction appears once, as its own row, even when the snapshot lists it.
      const openSaved = !!saved && !done.includes(op!.state)
      const others = snap.pending.filter((p) => p.id !== saved?.id).length
      const expected = others + (openSaved ? 1 : 0)
      assert.equal((pending.match(/class="activity-row"/g) ?? []).length, expected)

      // Visible digit (hidden from AT) plus one spoken phrase: "Pending work (N open)".
      const count =
        /class="tab-count" aria-hidden="true">(\d+)<\/span><span class="sr-only"> \(\1 open\)/.exec(
          html,
        )?.[1]
      assert.equal(count === undefined ? 0 : Number(count), expected)
      assert.equal(pending.includes('No pending operations.'), expected === 0)
    }),
    { seed: 20401 },
  )
})

test('exactly one tab is selected and it is Pending work until the user picks another', () => {
  fc.assert(
    fc.property(snapshot, ({ snap, saved, op }) => {
      const html = render(snap, saved, op)
      assert.equal((html.match(/role="tab"/g) ?? []).length, 2)
      assert.equal((html.match(/aria-selected="true"/g) ?? []).length, 1)
      assert.match(html, /aria-selected="true"[^>]*>Pending work/)
      assert.equal((html.match(/role="tabpanel"[^>]*hidden=""/g) ?? []).length, 1)
    }),
    { seed: 20402 },
  )
})

test('one history list: each entry once, movements titled, requests by full ID', () => {
  fc.assert(
    fc.property(snapshot, ({ snap }) => {
      const { history } = panels(render(snap, null, null))
      const items = snap.history?.items ?? []
      assert.equal(history.includes('Transaction history unavailable.'), !snap.history)
      assert.deepEqual(
        [...history.matchAll(/data-entry="([^"]+)"/g)].map(([, k]) => k),
        items.map((i) => i.key),
      )
      assert.doesNotMatch(history, /<h3 class="list-label">Requests/)
      const titles = [
        ...history.matchAll(/<strong>((?:Received|Sent)[^<]*(?:<!-- -->[^<]*)*)<\/strong>/g),
      ].map(([, t]) => t!.replaceAll('<!-- -->', ''))
      assert.equal(titles.length, items.filter((i) => i.movement).length)

      for (const t of titles) assert.match(t, /^(Received|Sent) \d+(\.\d{1,6})? demoUSD$/)

      for (const i of items.filter((i) => i.request))
        assert.ok(history.includes(`>${i.request!.id}</button>`), i.key)

      const explorer = /href="https:\/\/explore\.testnet\.tempo\.xyz\/tx\/0x[\da-f]{64}"/g
      const links = (history.match(explorer) ?? []).length
      assert.equal(links, items.filter((i) => i.movement && !i.request).length)
      const mints = items.filter(
        (i) => i.movement?.counterparty === zeroAddress && i.movement.direction === 'incoming',
      )
      assert.equal((history.match(/Minted by Demo Issuer/g) ?? []).length, mints.length)
      assert.equal(history.includes('No activity yet.'), !!snap.history && !items.length)
      assert.equal(history.includes('End of history.'), !!snap.history)
    }),
    { seed: 20403 },
  )
})

test('a narrow receipt renders directly after its row, on any page, and only once', () => {
  fc.assert(
    fc.property(snapshot, fc.nat(), fc.boolean(), ({ snap }, pick, later) => {
      const items = snap.history?.items ?? []

      if (!items.length) return

      const target = items[pick % items.length]!
      const page = { block: 100n, items, next: null }
      const history = later
        ? { ...initialHistory, page: 2, cursors: ['a', 'b'], older: page }
        : initialHistory
      const html = renderToStaticMarkup(
        createElement(TransactionHistory, {
          snapshot: later ? { ...snap, history: { ...page, items: [] } } : snap,
          entry: null,
          op: null,
          m,
          select: () => {},
          selected: target.key,
          inline: createElement('section', { id: 'probe' }, 'RECEIPT'),
          history,
          active: true,
          showHistory: () => {},
        }),
      )
      const panel = html
      assert.equal((html.match(/id="probe"/g) ?? []).length, 1)
      const row = panel.indexOf(`data-entry="${target.key}"`)
      const next = items[items.indexOf(target) + 1]
      const inline = panel.indexOf('<div class="activity-inline"><section id="probe">')
      assert.ok(row >= 0 && inline > row)
      assert.ok(!next || panel.indexOf(`data-entry="${next.key}"`) > inline)
      assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 1)
      assert.equal(panel.includes('Older entries, page 3'), later)
      assert.equal(panel.includes('>Newest</button>'), later)
    }),
    { seed: 20404 },
  )
})

test('the activity panel never renders a settlement claim; only receipts do', () => {
  fc.assert(
    fc.property(snapshot, ({ snap, saved, op }) => {
      const html = render(snap, saved, op)
      assert.doesNotMatch(html, /Deposit issued|Transfer credited|Redemption paid/)
    }),
    { seed: 20405 },
  )
})

test('every status badge is the state label in text, not colour alone', () => {
  fc.assert(
    fc.property(snapshot, ({ snap }) => {
      const html = render(snap, null, null)
      const badges = [...html.matchAll(/<span class="badge[^"]*">([^<]*)</g)].map(([, t]) => t)

      for (const b of badges) assert.ok(Object.values(labels).includes(b!), b)

      const requests = (snap.history?.items ?? []).filter((i) => i.request).length
      assert.equal(badges.length, snap.pending.length + requests)
    }),
    { seed: 20406 },
  )
})

test('a stale snapshot is announced in the history panel and never hides the last data', () => {
  fc.assert(
    fc.property(snapshot, ({ snap }) => {
      const { history } = panels(render(snap, null, null))
      assert.equal(history.includes('as of the last successful check'), !!snap.stale)
    }),
    { seed: 20407 },
  )
  const empty = render(null, null, null)
  assert.match(empty, /Pending work unavailable\./)
  assert.match(empty, /Transaction history unavailable\./)
  assert.match(render(null, null, null, { loading: true }), /Loading transaction history/)
})

const receiptOp = fc
  .record({
    kind: fc.constantFrom(...kinds),
    state: fc.constantFrom(...open, ...done),
    held: fc.boolean(),
    fee: fc.bigInt({ min: 0n, max: 10n ** 9n }),
  })
  .map(
    ({ kind, state, held, fee }): Operation =>
      ({
        id: sampleId,
        owner,
        state,
        terms:
          kind === 'transfer'
            ? { kind, amount: '1', recipient }
            : { kind, amount: '1.00', alias: 'fake:savings' },
        quote: null,
        receipt:
          state === 'finalized'
            ? {
                ref: hex(7, 32),
                units: 1_000_000n,
                block: 9n,
                blockHash: hex(8, 32),
                hash: hex(9, 32),
                feeUnits: fee,
                feeToken: m.token,
                payer: m.sponsor,
                feeSymbol: 'demoUSD',
                bankReceipt: kind === 'transfer' ? null : uuid(5),
                delivery:
                  kind === 'redemption'
                    ? null
                    : held
                      ? {
                          outcome: 'held',
                          entered: recipient,
                          master: recipient,
                          actualAddress: m.controller,
                          claimAuthority: owner,
                          logIndex: 1n,
                          receipt: hex(1, 40),
                        }
                      : {
                          outcome: 'credited',
                          entered: recipient,
                          master: recipient,
                          actualAddress: recipient,
                          logIndex: 1n,
                        },
              }
            : null,
      }) as Operation,
  )

test('finalized receipts show typed explorer links, one figure and the right claim', () => {
  fc.assert(
    fc.property(receiptOp, (op) => {
      const html = renderToStaticMarkup(createElement(Receipt, { op, m }))

      if (op.state !== 'finalized') return assert.equal(html, '')

      const r = op.receipt!
      const addresses = [
        ...(op.terms.kind === 'transfer' ? [op.terms.recipient] : []),
        ...(r.delivery ? [r.delivery.actualAddress] : []),
        ...(r.delivery?.outcome === 'held' ? [r.delivery.claimAuthority] : []),
        r.feeToken,
        r.payer,
      ]
      assert.deepEqual(
        Array.from(html.matchAll(/href="([^"]+)"/g), ([, href]) => href),
        [...addresses.map((a) => `${m.explorer}/address/${a}`), `${m.explorer}/tx/${r.hash}`],
      )
      assert.equal((html.match(/class="figure"/g) ?? []).length, 1)
      assert.match(html, /<dt>Fee payer<\/dt><dd>Demo Issuer <a class="mono"/)
      const held = op.receipt?.delivery?.outcome === 'held'
      const claim = held
        ? 'Delivery held by ReceivePolicyGuard'
        : {
            deposit: 'Deposit issued',
            transfer: 'Transfer credited',
            redemption: 'Redemption paid',
          }[op.terms.kind]
      assert.ok(html.includes(`<h3>${claim}</h3>`), claim)
      assert.equal(html.includes('Claim authority (not a destination)'), held)
      assert.equal(html.includes('Bank receipt'), op.terms.kind !== 'transfer')
    }),
    { seed: 20408 },
  )
})
