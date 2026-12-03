// Model-based navigation (fast-check commands): random sequences of what a person does to move
// around the wallet (choose a view, browser Back and Forward, reload) run against the real bundle,
// and after every step the page must match a model of the browser's history: the view and URL the
// history entry names, in the same document unless the person reloaded. The fixed scenarios in
// frontend.spec.ts check single paths; this finds the orders nobody wrote down, and shrinks a
// failure to the shortest sequence that still breaks.
import type { Page } from '@playwright/test'
import fc from 'fast-check'
import { runs } from '../../../sim/budget'
import { expect, test, type Wallet } from './fixtures'

const views = [
  { name: 'Overview', path: '/' },
  { name: 'Activity', path: '/activity' },
  { name: 'Deposit', path: '/deposit' },
  { name: 'Send', path: '/send' },
  { name: 'Receive', path: '/receive' },
  { name: 'Redeem', path: '/redeem' },
] as const
type View = (typeof views)[number]

/** The browser's session history as the wallet should leave it. */
interface Model {
  entries: View[]
  at: number
  /** The person reloaded since the document was marked. */
  reloaded: boolean
}
type Real = { wallet: Wallet; page: Page }

async function markDocument(page: Page) {
  await page.evaluate(() => Object.assign(window, { __sameDocument: true }))
}

/** The page matches the model: the entry's view and URL, and no reload the person did not do. */
async function matches(m: Model, { page }: Real) {
  const view = m.entries[m.at]!
  await expect(page).toHaveTitle(`${view.name} – demoUSD`)
  await expect(page.getByRole('heading', { level: 1, name: view.name })).toBeAttached()
  expect(new URL(page.url()).pathname).toBe(view.path)
  const same = await page.evaluate(
    () => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true,
  )
  expect(same, 'moving between views never reloads the app').toBe(!m.reloaded)

  if (m.reloaded) {
    await markDocument(page)
    m.reloaded = false
  }
}

class Choose implements fc.AsyncCommand<Model, Real> {
  constructor(readonly view: View) {}
  check = () => true
  async run(m: Model, r: Real) {
    await r.wallet.go(this.view.name)

    // Choosing the view already shown adds no history entry; any other replaces what was ahead.
    if (m.entries[m.at] !== this.view) {
      m.entries = [...m.entries.slice(0, m.at + 1), this.view]
      m.at++
    }

    await matches(m, r)
  }
  toString = () => `choose ${this.view.name}`
}

class Back implements fc.AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>) => m.at > 0
  async run(m: Model, r: Real) {
    await r.page.goBack()
    m.at--
    await matches(m, r)
  }
  toString = () => 'back'
}

class Forward implements fc.AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>) => m.at < m.entries.length - 1
  async run(m: Model, r: Real) {
    await r.page.goForward()
    m.at++
    await matches(m, r)
  }
  toString = () => 'forward'
}

class Reload implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(m: Model, r: Real) {
    await r.wallet.reload()
    m.reloaded = true
    await matches(m, r)
  }
  toString = () => 'reload'
}

const commands = [
  fc.constantFrom(...views).map((v) => new Choose(v)),
  fc.constant(new Back()),
  fc.constant(new Forward()),
  fc.constant(new Reload()),
]

test('any order of views, Back, Forward and reload leaves the page where history says', async ({
  wallet,
  page,
}) => {
  test.slow()
  await fc.assert(
    fc.asyncProperty(fc.commands(commands, { maxCommands: 10 }), async (cmds) => {
      // A fresh world and document each run; the model starts at its one entry.
      await wallet.open('funded')
      await markDocument(page)
      const model: Model = { entries: [views[0]], at: 0, reloaded: false }
      await fc.asyncModelRun(() => ({ model, real: { wallet, page } }), cmds)
    }),
    { seed: 0x6e7a, numRuns: runs(12, 60) },
  )
})
