// What the operator is shown when a figure cannot be read (web/admin/Backing.tsx, HolderDetail.tsx,
// the pages server/admin/routes.ts renders): for every state a report, a directory page or a
// pinned holder read can end in other than available, the page says which state and at which
// block, and shows no figure in its place. Generated states, pins, roles and holder histories.
// Through HTTP the operator scenario (operator.ts) reaches 'chain unavailable', 'checkpoint
// mismatch' and 'busy' on the whole service; this covers every other state the type allows.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Address } from 'viem'
import type { HolderHistory } from '../../../server/admin/ledger.ts'
import type { HolderDirectory, Report } from '../../../server/admin/report.ts'
import { Backing, HolderDirectoryPage, holderFailure } from '../../../web/admin/Backing.tsx'
import { HolderDetail } from '../../../web/admin/HolderDetail.tsx'
import { runs } from '../../budget.ts'
import { tokenUnits } from '../../../shared/units.ts'

const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element)
const hex = (n: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${n}}$`)).map((h) => `0x${h}`)
const pin = fc.record({
  number: fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }).map(String),
  hash: hex(64),
})
const options = { seed: 0xad20, numRuns: runs(100, 2_000) }

/** Every report state other than available (server/admin/report.ts, snapshot.ts). */
const reportStates = [
  'not indexed',
  'deployment mismatch',
  'invalid indexed fee',
  'chain unavailable',
  'checkpoint mismatch',
  'invalid inventory',
] as const
const amount = /\d+\.\d{2,6} <small>demoUSD<\/small>/

test('an unavailable report names its state and block, and shows no figure', () => {
  fc.assert(
    fc.property(fc.constantFrom(...reportStates), fc.option(pin, { nil: null }), (state, at) => {
      const report = { state, pin: at } as unknown as Report
      const page = html(createElement(Backing, { report }))
      assert.ok(page.includes(`Report unavailable: ${state}.`), state)

      if (at) assert.ok(page.includes(`Last indexed block ${at.number} (${at.hash}).`))

      for (const figure of ['Posted bank cash', 'data-holders=', 'id="op-', 'data-source-page'])
        assert.ok(!page.includes(figure), `${state}: ${figure}`)

      assert.doesNotMatch(page, amount)
    }),
    options,
  )
})

const directoryStates = [
  'chain unavailable',
  'checkpoint mismatch',
  'invalid inventory',
  'busy',
  'not indexed',
  'unknown page',
] as const

test('an unavailable directory page says why, at its pin, and lists no holder', () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...directoryStates),
      pin,
      fc.option(hex(40), { nil: null }),
      (state, at, after) => {
        const page = { state, pin: at } as unknown as HolderDirectory
        const text = html(createElement(HolderDirectoryPage, { page, after }))
        assert.ok(text.includes(`Holder balances unavailable: ${holderFailure[state]}.`), state)
        assert.ok(text.includes(`All holders at block ${at.number}`))
        assert.ok(!text.includes('data-directory-wallet'))
        assert.doesNotMatch(text, amount)
      },
    ),
    options,
  )
})

const event = fc.record({
  id: fc.nat().map(String),
  type: fc.constantFrom('transfer', 'mint', 'burn', 'fee'),
  block: fc.nat().map(String),
  hash: hex(64),
  from: fc.option(hex(40), { nil: null }),
  to: fc.option(hex(40), { nil: null }),
  units: fc.bigInt({ min: 1n, max: 10n ** 12n }).map(String),
  operationId: fc.constant(null),
})

test('a holder whose balance cannot be read shows why, its role if known, and no balance', () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...Object.keys(holderFailure)),
      hex(40),
      fc.option(fc.constantFrom('Treasury', 'Sponsor', 'Users', 'External', 'Fee pool', 'Guard'), {
        nil: null,
      }),
      fc.option(
        pin.map((p) => p.number),
        { nil: null },
      ),
      fc.array(event, { maxLength: 4 }),
      (state, wallet, role, block, events) => {
        const history: HolderHistory = {
          wallet: wallet as Address,
          pin: null,
          events: events as HolderHistory['events'],
          operations: [],
          truncated: false,
        }
        const text = html(
          createElement(HolderDetail, {
            history,
            role,
            units: null,
            supply: tokenUnits(0n),
            explorerBase: 'https://explore.testnet.tempo.xyz',
            block,
            unavailable: state,
          }),
        )
        assert.ok(text.includes(`Balance unavailable: ${holderFailure[state]}.`), state)
        assert.ok(text.includes('<dd>— <small>demoUSD</small></dd>'), 'the balance is withheld')
        assert.ok(text.includes(`<dd class="figure-text">${role ?? 'Unknown'}</dd>`))

        if (block) assert.ok(text.includes(`Balance at block ${block}`))
      },
    ),
    options,
  )
})
