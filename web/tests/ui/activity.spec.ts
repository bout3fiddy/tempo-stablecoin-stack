// Activity: the Pending work / Transaction history tabs, their rows and empty states, the
// operation details inspector and the Activity view, in every scenario and engine.
// Expected rows follow the mock worlds in web/preview/mock.ts (history() and busyHistory()).
//
// Intended behaviour: the tabs always open on Pending work and only the user changes the
// selection (on narrow screens a details link to an entry that is not pending opens Transaction
// history, so the details can sit under their row); the Activity view (/activity: a sidebar link
// on desktop, the header menu on phones) shows only the Activity section and focuses its
// heading; Receive shows no Activity; history rows show full counterparty addresses; operation
// details are URL state (?details=<id> on the current view: opening pushes it, Back closes them,
// closing goes back when this page pushed it and otherwise replaces the URL; movement details are
// not in the URL); details take focus only while focus is still on the control that opened them,
// Escape anywhere closes them, and closing returns focus to that control (or to the Activity
// heading when it is hidden) only if focus was in the details. Wide, details stay beside the list
// in a reserved column whichever tab shows; narrow, they sit under their row, hide with its tab
// and return with it without taking focus.
import type { Locator, Page, Route } from '@playwright/test'
import {
  expect,
  peers,
  readWallet,
  test,
  textOf,
  type Scenario,
  type Wallet,
} from './fixtures'

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
const txLink = /^https:\/\/explore\.testnet\.tempo\.xyz\/tx\/0x[\da-f]{64}$/
const pendingName = /^Pending work( \(\d+ open\))?$/
const redeemed = 'Redeemed through the Demo Issuer controller'

/**
 * A request time in the viewer's locale (en-US, UTC in this suite): medium date, short time.
 * Engines join the two with a comma (Chromium) or "at" (WebKit).
 */
const requested = /^Requested [A-Z][a-z]{2} \d{1,2}, \d{4}(,| at) \d{1,2}:\d\d\s[AP]M$/

/** Each view's own path (web/navigation/router.ts). */
const paths: Record<string, string> = {
  Overview: '/',
  Activity: '/activity',
  Deposit: '/deposit',
  Send: '/send',
  Receive: '/receive',
  Redeem: '/redeem',
}

/** Where a finished saved instruction shows: only on its own money view. */
const ownView: Partial<Record<Scenario, string>> = {
  'deposit-receipt': '/deposit',
  'send-receipt': '/send',
  'send-failed': '/send',
  'redeem-paid': '/redeem',
  'redeem-expired': '/redeem',
}

/** The current location as path, query and hash. */
const where = (page: Page) => {
  const url = new URL(page.url())
  return url.pathname + url.search + url.hash
}

const historyLength = (page: Page) => page.evaluate(() => history.length)

type Which = 'pending' | 'history'

function activity(page: Page) {
  const region = page.getByRole('region', { name: 'Activity', exact: true })
  const panels = region.locator('[role="tabpanel"]')
  return {
    region,
    heading: region.getByRole('heading', { name: 'Activity', exact: true, level: 2 }),
    tablist: region.getByRole('tablist', { name: 'Wallet activity', exact: true }),
    pending: region.getByRole('tab', { name: pendingName }),
    history: region.getByRole('tab', { name: 'Transaction history', exact: true }),
    count: region.getByRole('tablist').locator('.tab-count'),
    visible: region.getByRole('tabpanel'),
    pendingPanel: panels.nth(0),
    historyPanel: panels.nth(1),
  }
}

type Activity = ReturnType<typeof activity>

// Rows of the one history list: entries with a finalized movement carry "Block N" (a proven own
// request rides on its movement); requests that never moved tokens show their request time.
const movements = (a: Activity) =>
  a.historyPanel.locator('.activity-row').filter({ hasText: / Block \d+/ })
const requests = (a: Activity) =>
  a.historyPanel.locator('.activity-row').filter({ hasNotText: / Block \d+/ })
const pendingRows = (a: Activity) => a.pendingPanel.locator('.activity-row')

/** The counterparty/block (or request time) line, without the operation ID line. */
const meta = (rows: Locator) => rows.locator('.activity-meta:not(.activity-id)')
const idButton = (row: Locator) => row.locator('.activity-id button')

/** A navigation item by its text, whether or not the phone menu is open (for its state). */
const navItem = (page: Page, name: string) =>
  page.locator('nav[aria-label="Wallet"] .nav-item').filter({ hasText: new RegExp(`^${name}$`) })

async function expectView(page: Page, name: string) {
  await expect.poll(() => new URL(page.url()).pathname).toBe(paths[name])
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name)
  await expect(navItem(page, name)).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('nav[aria-label="Wallet"] [aria-current]')).toHaveCount(1)
}

async function expectSelected(a: Activity, which: Which) {
  const [on, off] = which === 'pending' ? [a.pending, a.history] : [a.history, a.pending]
  await expect(on).toHaveAttribute('aria-selected', 'true')
  await expect(off).toHaveAttribute('aria-selected', 'false')
  await expect(on).toHaveAttribute('tabindex', '0')
  await expect(off).toHaveAttribute('tabindex', '-1')
  await expect(a.visible).toHaveCount(1)
  await expect(a.visible).toHaveAccessibleName(
    which === 'pending' ? pendingName : 'Transaction history',
  )
  await expect(which === 'pending' ? a.pendingPanel : a.historyPanel).toBeVisible()
  await expect(which === 'pending' ? a.historyPanel : a.pendingPanel).toBeHidden()
}

/** The open-work count: a decorative visible digit; the tab is named "Pending work (N open)". */
async function expectCount(a: Activity, n: number) {
  if (!n) {
    await expect(a.count).toHaveCount(0)
    await expect(a.pending).toHaveAccessibleName('Pending work')
    return
  }

  await expect(a.pending).toHaveAccessibleName(`Pending work (${n} open)`)
  await expect(a.count).toHaveText(String(n))
  await expect(a.count).toHaveAttribute('aria-hidden', 'true')
  await expect(a.count).toBeVisible()
}

async function showHistory(a: Activity) {
  await a.history.click()
  await expectSelected(a, 'history')
}

async function head(wallet: Wallet) {
  return Number((await wallet.state()).block)
}

/** True when the element's centre is on screen and not covered (e.g. by the phone header). */
const uncovered = (target: Locator) =>
  target.evaluate((n) => {
    const r = n.getBoundingClientRect()
    const x = r.left + Math.min(r.width / 2, 20)
    const y = r.top + r.height / 2

    if (y < 0 || y > innerHeight || x < 0 || x > innerWidth) return false

    const hit = document.elementFromPoint(x, y)
    return !!hit && (n === hit || n.contains(hit))
  })

// The list and the inspector stack at 78rem (web/ui/useNarrow.ts); below it a receipt sits
// directly after its row (.activity-inline) and is hidden with that row's tab.
const desktop = { width: 1440, height: 900 }
const phone = { width: 390, height: 844 }
const narrow = (page: Page) => page.viewportSize()!.width <= 1248

/** True when the operation details directly follow the history row whose ID button is `id`. */
const underRow = (a: Activity, id: string) =>
  a.historyPanel
    .locator('.activity-row')
    .filter({ has: a.region.page().getByRole('button', { name: id, exact: true }) })
    .evaluate((row) => {
      const next = row.nextElementSibling
      return (
        !!next?.classList.contains('activity-inline') &&
        !!next.querySelector(':scope > [aria-label="Operation details"]')
      )
    })

/** The operation ID button on the movement titled `label` (its proven request). */
const openOperation = (a: Activity, label: string) =>
  idButton(movements(a).filter({ has: a.region.page().getByText(label, { exact: true }) }))

const details = (wallet: Wallet) => {
  const root = wallet.details
  return {
    root,
    heading: root.getByRole('heading', { level: 2 }).first(),
    badge: root.locator('.badge').first(),
    id: root.locator(':scope > p.mono'),
    receipt: root.locator('.receipt'),
  }
}

/** The inspector's status line: "Checking operation details…", then "Operation details open.". */
const detailStatus = (page: Page) =>
  page.getByRole('region', { name: 'Wallet details' }).getByRole('status').first()

const fact = (root: Locator, label: string) =>
  root
    .locator('dt', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]')

// web/preview/mock.ts history(): five movements, newest block first, as blocks before the head.
function fundedMovements(h: number) {
  return [
    ['Sent 2 demoUSD', `To ${peers.ben} Block ${h - 1480}`],
    ['Sent 10 demoUSD', `${redeemed} Block ${h - 3020}`],
    ['Received 12 demoUSD', `From ${peers.shop} Block ${h - 5210}`],
    ['Sent 7.5 demoUSD', `To ${peers.ada} Block ${h - 7340}`],
    ['Received 50 demoUSD', `Minted by Demo Issuer Block ${h - 9120}`],
  ]
}

// Six resolved requests, newest first: bank kinds in whole cents, deposits in USD.
/**
 * The unified list in mock order (history()): each own request once, on its movement when one
 * is proven, otherwise directly below the next request created after it. [title, badge?]
 */
const fundedEntries = [
  ['Sent 2 demoUSD', 'Finalized'],
  ['Redemption 5 demoUSD', 'Expired'],
  ['Sent 10 demoUSD', 'Finalized'],
  ['Transfer 1 demoUSD', 'Failed, not settled'],
  ['Received 12 demoUSD', null],
  ['Sent 7.5 demoUSD', 'Finalized'],
  ['Received 50 demoUSD', 'Finalized'],
] as const

// Funded requests with a proven movement are listed under that movement's title.
const shownAs: Record<string, string> = {
  'Transfer 2 demoUSD': 'Sent 2 demoUSD',
  'Transfer 7.5 demoUSD': 'Sent 7.5 demoUSD',
  'Redemption 10 demoUSD': 'Sent 10 demoUSD',
}

/** The full operation ID of a funded request (by its request label) in the history list. */
async function requestId(a: Activity, label: string) {
  const title = shownAs[label] ?? label
  const row = a.historyPanel
    .locator('.activity-row')
    .filter({ has: a.region.page().getByText(title, { exact: true }) })
  await expect(row).toHaveCount(1)
  const id = await textOf(idButton(row))
  expect(id).toMatch(uuid)
  return id
}

/** Holds GET /api/operations/<id> until release(): a slow details response. */
async function holdDetails(page: Page, id: string) {
  const held: Route[] = []
  await page.route(`**/api/operations/${id}`, (route) => {
    held.push(route)
  })
  return {
    async release() {
      await expect.poll(() => held.length).toBe(1)
      await held[0]!.continue()
      await page.unroute(`**/api/operations/${id}`)
    },
  }
}

test.describe('tabs', () => {
  test('tablist, tabs and panels are wired with roles, names, ids and roving tabindex', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await expect(a.region).toBeVisible()
    await expect(a.heading).toHaveCount(1)
    await expect(a.heading).toHaveAttribute('tabindex', '-1')
    await expect(a.tablist).toHaveCount(1)
    await expect(a.tablist.getByRole('tab')).toHaveText(['Pending work', 'Transaction history'])
    await expect(a.region.locator('[role="tabpanel"]')).toHaveCount(2)

    for (const [tab, panel] of [
      [a.pending, a.pendingPanel],
      [a.history, a.historyPanel],
    ] as const) {
      const id = await tab.getAttribute('id')
      const controls = await tab.getAttribute('aria-controls')
      expect(id).toBeTruthy()
      expect(controls).toBeTruthy()
      await expect(page.locator(`[id="${id}"]`)).toHaveCount(1)
      await expect(page.locator(`[id="${controls}"]`)).toHaveCount(1)
      await expect(panel).toHaveAttribute('id', controls!)
      await expect(panel).toHaveAttribute('aria-labelledby', id!)
      await expect(panel).toHaveAttribute('tabindex', '0')
      await expect(tab).toHaveAttribute('type', 'button')
    }

    // Pending work is selected on load even with nothing pending (as journey.ts expects).
    await expectSelected(a, 'pending')
    await expectCount(a, 0)
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')

    // On Overview the section shows its own heading (the Activity view has it as its title).
    await expect(a.heading).toHaveClass(/\bsection-title\b/)
    await expect(a.heading).not.toHaveClass(/\bsr-only\b/)
  })

  test('with a saved instruction open, Pending work is selected and named "(1 open)"', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review')
    const a = activity(page)
    await expectSelected(a, 'pending')
    await expectCount(a, 1)
    await expect(a.pendingPanel).toHaveAccessibleName('Pending work (1 open)')
  })

  for (const scenario of ['send-receipt', 'deposit-receipt', 'send-failed'] as const) {
    test(`${scenario}: Pending work stays selected after the resolved instruction loads`, async ({
      wallet,
      page,
    }) => {
      // A finished instruction shows only on its own view, in place of the form, with one way
      // to close it.
      await wallet.open(scenario, { path: ownView[scenario]! })
      const a = activity(page)
      await expect(wallet.operation.locator('.operation-head .badge')).toHaveText(
        scenario === 'send-failed' ? 'Failed, not settled' : 'Finalized',
      )
      await expect(page.locator('.composer')).toHaveCount(0)
      const dismiss = wallet.operation.getByRole('button', { name: 'Dismiss receipt', exact: true })
      await expect(dismiss).toHaveCount(1)
      await expect(wallet.operation.getByRole('button', { name: /^(New |Done$)/ })).toHaveCount(0)
      await expectSelected(a, 'pending')
      await expectCount(a, 0)
      await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')
      await wallet.advance(2_000)
      await expectSelected(a, 'pending')
      await expect(wallet.operation).toHaveCount(1)

      // Dismissed: an empty form takes its place; the selection and Pending work are unchanged.
      await dismiss.click()
      await expect(wallet.operation).toHaveCount(0)
      await expect(page.locator('.composer #amount')).toHaveValue('')
      await expectSelected(a, 'pending')
      await expectCount(a, 0)
      await wallet.go('Overview')
      await expectView(page, 'Overview')
      await expect(wallet.operation).toHaveCount(0)
      await expectSelected(a, 'pending')
    })
  }

  test('a finished instruction opened on Overview closes at once; Pending work stays empty', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-receipt')
    const a = activity(page)
    await expect(wallet.operation).toHaveCount(0)
    await expectSelected(a, 'pending')
    await expectCount(a, 0)
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')

    // The journal entry is gone: its own view starts with an empty form, not the receipt.
    await wallet.go('Send')
    await expect(wallet.operation).toHaveCount(0)
    await expect(page.locator('.composer #amount')).toHaveValue('')
  })

  test('clicking a tab selects it and shows only its panel', async ({ wallet, page }) => {
    await wallet.open('funded')
    const a = activity(page)
    await a.history.click()
    await expectSelected(a, 'history')
    await expect(a.visible).toContainText('Received 12 demoUSD')
    await a.pending.click()
    await expectSelected(a, 'pending')
    await expect(a.visible).toContainText('No pending operations.')
  })

  test('Enter and Space on a focused tab select it and keep focus on it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await a.history.focus()
    await page.keyboard.press('Enter')
    await expectSelected(a, 'history')
    await expect(a.history).toBeFocused()
    await a.pending.focus()
    await page.keyboard.press('Space')
    await expectSelected(a, 'pending')
    await expect(a.pending).toBeFocused()
  })

  test('ArrowLeft/ArrowRight wrap, Home/End jump, and focus follows the selection', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await a.pending.focus()
    const steps: [string, Which][] = [
      ['ArrowRight', 'history'],
      ['ArrowRight', 'pending'],
      ['ArrowLeft', 'history'],
      ['ArrowLeft', 'pending'],
      ['End', 'history'],
      ['End', 'history'],
      ['Home', 'pending'],
      ['Home', 'pending'],
    ]

    for (const [key, which] of steps) {
      await page.keyboard.press(key)
      await expectSelected(a, which)
      await expect(which === 'pending' ? a.pending : a.history, key).toBeFocused()
    }

    // Other keys leave the selection alone.
    await page.keyboard.press('ArrowDown')
    await expectSelected(a, 'pending')
  })

  test('Tab enters the tablist on the selected tab only, then its inset-ringed panel', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)

    // The heading is a programmatic focus target only, right before the tablist.
    await a.heading.focus()
    await page.keyboard.press('Tab')
    await expect(a.pending).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(a.pendingPanel).toBeFocused()

    // The panel's focus ring is drawn inside it, so the list cannot clip it.
    const ring = await a.pendingPanel.evaluate((n) => {
      const s = getComputedStyle(n)
      return { style: s.outlineStyle, offset: parseFloat(s.outlineOffset) }
    })
    expect(ring.style).not.toBe('none')
    expect(ring.offset).toBeLessThan(0)
    await page.keyboard.press('Shift+Tab')
    await expect(a.pending).toBeFocused()
    await a.pending.press('ArrowRight')
    await a.heading.focus()
    await page.keyboard.press('Tab')
    await expect(a.history).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(a.historyPanel).toBeFocused()
  })

  test('Shift+Tab leaves the tablist from the selected tab, before and after arrowing', async ({
    wallet,
    page,
    browserName,
  }) => {
    test.skip(
      browserName === 'webkit',
      'Playwright WebKit sends Shift+Tab from a button to <body>, even on a plain 2-button page',
    )
    await wallet.open('funded')
    const a = activity(page)
    const before = () =>
      a.tablist.evaluate((list) => {
        const active = document.activeElement
        return (
          !!active &&
          active !== document.body &&
          !list.contains(active) &&
          !!(active.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING)
        )
      })

    for (const tab of [a.pending, a.history]) {
      await tab.click()
      await tab.focus()
      await page.keyboard.press('Shift+Tab')
      expect(await before(), 'focus moved to a control before the tablist').toBe(true)
      await page.keyboard.press('Tab')
      await expect(tab).toBeFocused()
    }
  })

  test('Show transaction history on an empty Pending work tab selects and focuses History', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    const show = a.pendingPanel.getByRole('button', {
      name: 'Show transaction history',
      exact: true,
    })
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')
    await show.click()
    await expectSelected(a, 'history')
    await expect(a.history).toBeFocused()
    await expect(movements(a)).toHaveCount(5)

    // Keyboard too: back to Pending work with Home, then Enter on the button.
    await page.keyboard.press('Home')
    await expectSelected(a, 'pending')
    await show.focus()
    await page.keyboard.press('Enter')
    await expectSelected(a, 'history')
    await expect(a.history).toBeFocused()
  })

  test('the selection never changes by itself: polls, new work, a finalizing deposit', async ({
    wallet,
    page,
  }) => {
    // On its own view, so the finished deposit's receipt stays on screen.
    await wallet.open('deposit-pending', { path: '/deposit' })
    const a = activity(page)
    await expectSelected(a, 'pending')
    await expectCount(a, 1)
    await expect(pendingRows(a)).toHaveCount(1)
    await wallet.advance(12_000)
    await expect(page.locator('.operation .receipt')).toContainText('Deposit issued')
    await expectCount(a, 0)
    await expectSelected(a, 'pending')
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')

    // A History choice is not overridden when pending work appears elsewhere.
    await showHistory(a)
    const minted = movements(a).first()
    await expect(minted.locator('strong')).toHaveText('Received 25 demoUSD')
    await expect(meta(minted)).toHaveText(`Minted by Demo Issuer Block ${await head(wallet)}`)

    // The finalized deposit is that mint: one entry with its status and ID, not a second row.
    await expect(minted.locator('.badge')).toHaveText('Finalized')
    await expect(idButton(minted)).toHaveText(uuid)
    await expect(a.historyPanel.getByText('Deposit 25.00 USD', { exact: true })).toHaveCount(0)
    await wallet.control('pending')
    await wallet.checkStatus()
    await expectCount(a, 1)
    await expectSelected(a, 'history')
    await wallet.advance(3_000)
    await expectSelected(a, 'history')
  })

  test("the user's choice survives polls and moving between Overview, a form and Activity", async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    await wallet.advance(3_000)
    await expectSelected(a, 'history')

    await wallet.go('Deposit')
    await expect(page.locator('#amount')).toBeVisible()
    await expectSelected(a, 'history')
    await wallet.button('Back').click()
    await expectSelected(a, 'history')
    await wallet.go('Activity')
    await expectView(page, 'Activity')
    await expectSelected(a, 'history')
    await a.pending.click()
    await wallet.go('Overview')
    await expectView(page, 'Overview')
    await expectSelected(a, 'pending')
  })

  test('the Receive view shows no Activity section', async ({ wallet, page }) => {
    await wallet.open('funded')
    await wallet.go('Receive')
    await expectView(page, 'Receive')
    await expect(page.getByRole('region', { name: 'Your Tempo address' })).toBeVisible()
    await expect(activity(page).region).toHaveCount(0)
    await expect(page.getByRole('tablist')).toHaveCount(0)
    await wallet.go('Overview')
    await expectSelected(activity(page), 'pending')
  })
})

test.describe('pending work', () => {
  const saved: [Scenario, string, string][] = [
    ['deposit-pending', 'Deposit 25.00 USD', 'Bank credit recorded, mint pending'],
    ['send-review', 'Transfer 5 demoUSD', 'Awaiting signature'],
    ['send-hold', 'Transfer 5 demoUSD', 'Awaiting signature'],
    ['send-handed-off', 'Transfer 5 demoUSD', 'Checking signature delivery'],
    ['send-submitted', 'Transfer 5 demoUSD', 'Submitted, awaiting finality'],
    ['uncertain', 'Transfer 5 demoUSD', 'Outcome uncertain, reconciling'],
    ['redeem-review', 'Redemption 20 demoUSD', 'Awaiting signature'],
    ['redeem-payout-pending', 'Redemption 20 demoUSD', 'Burned, payout pending'],
  ]

  for (const [scenario, label, status] of saved) {
    test(`${scenario}: the saved instruction row shows kind, amount, its ID and status`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(scenario)
      const a = activity(page)
      const id = await textOf(page.locator('.operation > p.mono'))
      expect(id).toMatch(uuid)
      await expectSelected(a, 'pending')
      await expectCount(a, 1)
      const rows = pendingRows(a)
      await expect(rows).toHaveCount(1)
      await expect(rows.locator('strong')).toHaveText(label)
      await expect(rows.locator('code')).toHaveText(id)
      await expect(rows.locator('.badge')).toHaveText(status)

      // The saved instruction is not listed twice and is not in the archive.
      await expect(a.pendingPanel.getByRole('button', { name: id, exact: true })).toHaveCount(0)
      await expect(a.historyPanel.getByRole('button', { name: id, exact: true })).toHaveCount(0)
      await expect(a.pendingPanel.locator('.activity-empty')).toHaveCount(0)
      await expect(
        a.pendingPanel.getByRole('button', { name: 'Show transaction history' }),
      ).toHaveCount(0)
    })
  }

  test('work started elsewhere is listed with its ID button, status and opens details', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review')
    const a = activity(page)
    const moving = page.getByRole('region', { name: 'Balance' }).locator('.balance-meta .badge')
    const saved = await textOf(page.locator('.operation > p.mono'))

    // An unsigned review is open work, but nothing is moving yet.
    await expectCount(a, 1)
    await expect(moving).toHaveCount(0)
    const { id } = (await wallet.control('pending')) as { id: string }
    await wallet.checkStatus()
    await expectCount(a, 2)
    await expect(moving).toHaveText('1 pending')
    const rows = pendingRows(a)
    await expect(rows).toHaveCount(2)
    await expect(rows.locator('strong')).toHaveText(['Transfer 5 demoUSD', 'Deposit 1.00 USD'])
    await expect(rows.first().locator('code')).toHaveText(saved)
    const other = rows.nth(1)
    await expect(other.getByRole('button')).toHaveCount(1)
    await expect(other.getByRole('button')).toHaveAccessibleName(id)
    await expect(other.locator('.badge')).toHaveText('Bank credit recorded, mint pending')

    await other.getByRole('button', { name: id, exact: true }).click()
    const d = details(wallet)
    await expect(d.heading).toHaveText('Deposit 1.00 USD')
    await expect(d.heading).toBeFocused()
    await expect(d.badge).toHaveText('Bank credit recorded, mint pending')
    await expect(d.id).toHaveText(id)
    await expect(fact(d.root, 'Amount')).toHaveText('1.00 USD')
    await expect(fact(d.root, 'Bank account')).toHaveText('Checking')
    await expect(d.receipt).toHaveCount(0)
    await expect(d.root.locator('a[href*="/tx/"]')).toHaveCount(0)

    // Open details of work in flight follow it on the next check, in place (not remounted).
    const shown = await d.heading.elementHandle()
    await wallet.advance(4_000)
    await expect(other.locator('.badge')).toHaveText('Submitted, awaiting finality')
    await expect(d.badge).toHaveText('Submitted, awaiting finality')
    await expect(d.id).toHaveText(id)
    expect(await shown!.evaluate((n) => n.isConnected)).toBe(true)
  })

  test('while this tab creates a request, its card says Submitting and its row Checking status', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/deposit' })
    const a = activity(page)
    const held: Route[] = []
    await page.route('**/api/deposits', (route) => {
      held.push(route)
    })
    await page.getByLabel('Amount in USD').fill('3')
    await wallet.button('Confirm deposit').click()
    await expect.poll(() => held.length).toBe(1)

    // Before the service answers there is only the request key; the row lists it as checking.
    const badge = wallet.operation.locator('.operation-head .badge')
    await expect(badge).toHaveText('Submitting')
    const key = (await wallet.operation.locator(':scope > p.mono').textContent())!
    expect(key).toMatch(/^Request key: /)
    const row = pendingRows(a)
    await expect(row).toHaveCount(1)
    await expect(row.locator('strong')).toHaveText('Deposit 3.00 USD')
    await expect(row.locator('code')).toHaveText(key.replace('Request key: ', ''))
    await expect(row.locator('.badge')).toHaveText('Checking status')
    await expectCount(a, 1)

    // Bound: both read the operation's own state under its ID.
    await held[0]!.continue()
    await page.unroute('**/api/deposits')
    const id = wallet.operation.locator(':scope > p.mono')
    await expect(id).toHaveText(uuid)
    await expect(badge).toHaveText('Bank credit recorded, mint pending')
    await expect(row).toHaveCount(1)
    await expect(row.locator('code')).toHaveText(await textOf(id))
    await expect(row.locator('.badge')).toHaveText('Bank credit recorded, mint pending')
    await expect(page.getByText(/Checking original request/)).toHaveCount(0)
  })

  test('work from elsewhere progresses, then leaves Pending work for the archive', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    const { id } = (await wallet.control('pending')) as { id: string }
    await wallet.checkStatus()
    const row = pendingRows(a).filter({ has: page.getByRole('button', { name: id }) })
    await expect(row.locator('.badge')).toHaveText('Bank credit recorded, mint pending')
    await expectCount(a, 1)
    await wallet.advance(4_000)
    await expect(row.locator('.badge')).toHaveText('Submitted, awaiting finality')
    await expectCount(a, 1)
    await wallet.advance(6_000)
    await expect(row).toHaveCount(0)
    await expectCount(a, 0)
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')

    // The selection stayed on Pending work throughout; History now holds the finalized deposit.
    await expectSelected(a, 'pending')
    await showHistory(a)
    const minted = movements(a).first()
    await expect(minted.locator('strong')).toHaveText('Received 1 demoUSD')
    await expect(meta(minted)).toContainText('Minted by Demo Issuer')
    await expect(minted.locator('.badge')).toHaveText('Finalized')
    await expect(idButton(minted)).toHaveAccessibleName(id)
    await expect(a.historyPanel.getByRole('button', { name: id, exact: true })).toHaveCount(1)
    await expect(page.getByRole('heading', { name: '43.5 demoUSD', exact: true })).toBeVisible()
  })

  test('funded: an empty pending panel says so, with no stale note', async ({ wallet, page }) => {
    await wallet.open('funded')
    const a = activity(page)
    await expect(pendingRows(a)).toHaveCount(0)
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')
    await expect(a.pendingPanel.locator('.activity-note')).toHaveCount(0)
  })
})

test.describe('transaction history', () => {
  test('funded: five movements, newest first, with labels, counterparties and blocks', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const expected = fundedMovements(await head(wallet))

    // One list, one label: no separate request section.
    await expect(a.historyPanel.getByRole('heading', { level: 3 })).toHaveText(['Newest first'])
    await expect(movements(a)).toHaveCount(5)
    await expect(movements(a).locator('strong')).toHaveText(expected.map((e) => e[0]!))
    await expect(meta(movements(a))).toHaveText(expected.map((e) => e[1]!))
    await expect(a.historyPanel.getByText('Received 12 demoUSD', { exact: true })).toBeVisible()
    await expect(a.historyPanel.getByText('Sent 2 demoUSD', { exact: true })).toBeVisible()

    // Counterparties are full addresses (never shortened); the mint and redemption name Demo Issuer.
    await expect(a.historyPanel.getByText('…')).toHaveCount(0)

    for (const full of [peers.ben, peers.shop, peers.ada])
      await expect(movements(a).getByText(full, { exact: true })).toHaveCount(1)

    await expect(a.historyPanel.locator('.activity-note')).toHaveCount(0)
  })

  test('funded: only the external movement links out; own movements carry their request', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    const h = await head(wallet)
    await showHistory(a)
    const rows = movements(a)
    await expect(rows).toHaveCount(5)
    await expect(a.historyPanel.locator('a[href*="/tx/"]')).toHaveCount(1)

    for (const i of [0, 1, 3, 4]) {
      const button = rows.nth(i).getByRole('button')
      await expect(rows.nth(i).locator('a[href*="/tx/"]')).toHaveCount(0)
      await expect(button).toHaveCount(1)
      await expect(button).toHaveText(uuid)
      await expect(button).toHaveAttribute('aria-expanded', 'false')
      await expect(rows.nth(i).locator('.badge')).toHaveText('Finalized')
    }

    // The external credit has no request: a receipt toggle and the explorer link.
    const external = rows.nth(2)
    const toggle = external.getByRole('button')
    await expect(toggle).toHaveCount(1)
    await expect(toggle).toHaveText('Details')
    await expect(toggle).toHaveAccessibleName(
      `Details, Received 12 demoUSD, block ${h - 5210}, log 0`,
    )
    await expect(external.locator('.badge')).toHaveCount(0)
    const link = external.getByRole('link', { name: 'View transaction', exact: true })
    await expect(link).toHaveAttribute('href', txLink)
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noreferrer')
  })

  test('funded: one list holds each of the six requests once, in order, with badges', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const all = a.historyPanel.locator('.activity-row')
    await expect(all.locator('strong')).toHaveText(fundedEntries.map((r) => r[0]))
    await expect(all.locator('.badge')).toHaveText(
      fundedEntries.flatMap((r) => (r[1] ? [r[1]] : [])),
    )

    // A request that never moved tokens shows when it was requested, beside its next request:
    // in the viewer's own locale and time zone (medium date, short time), never a "UTC" stamp.
    const unmoved = (await readWallet(page)).history.items.flatMap((i) =>
      i.movement ? [] : [(i.request as unknown as { createdAt: string }).createdAt],
    )
    expect(unmoved).toHaveLength(2)
    const local = await page.evaluate(
      (times) =>
        times.map(
          (t) =>
            `Requested ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(t))}`,
        ),
      unmoved,
    )
    await expect(requests(a)).toHaveCount(2)
    await expect(meta(requests(a))).toHaveText(local)
    await expect(meta(requests(a))).toHaveText([requested, requested])
    await expect(a.historyPanel.getByText(/UTC/)).toHaveCount(0)

    // IDs are read back with innerText, so they must render exactly (no case transform).
    const ids = await a.historyPanel.locator('.activity-id button').allInnerTexts()
    expect(ids).toHaveLength(6)

    for (const id of ids) {
      expect(id).toMatch(uuid)
      await expect(wallet.button(id)).toHaveCount(1)
    }

    expect(new Set(ids).size).toBe(6)
    await expect(a.historyPanel.locator('.activity-empty')).toHaveCount(0)

    // One page: the line counts the rows shown, and there is no pager to press.
    await expect(a.historyPanel.getByRole('status')).toHaveText('Page 1, 7 entries. End of history.')
    await expect(a.historyPanel.getByRole('button', { name: /^(Older|Newer|Newest)$/ })).toHaveCount(0)
  })

  test('each ID button lines up with its title, and row controls keep a touch-sized target', async ({
    wallet,
    page,
    isMobile,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    await expect(a.historyPanel.locator('.activity-row')).toHaveCount(7)
    const rows = await a.historyPanel.locator('.activity-row').evaluateAll((rows) =>
      rows.map((row) => {
        const title = row.querySelector('.activity-main strong')!.getBoundingClientRect()
        const id = row.querySelector<HTMLElement>('.activity-id button')
        return {
          row: row.getAttribute('data-entry'),
          title: title.left,
          id: id && { left: id.getBoundingClientRect().left, margin: getComputedStyle(id).marginLeft },
          controls: [...row.querySelectorAll('button, a[href]')].map((c) => ({
            name: (c.getAttribute('aria-label') ?? c.textContent ?? '').trim().slice(0, 24),
            height: c.getBoundingClientRect().height,
          })),
        }
      }),
    )
    expect(rows.filter((r) => r.id)).toHaveLength(6)

    for (const r of rows) {
      // The ID starts flush with the title above it: no negative margin pulls it left.
      if (r.id) {
        expect(r.id.margin, r.row!).toBe('0px')
        expect(Math.abs(r.id.left - r.title), r.row!).toBeLessThanOrEqual(1)
      }

      // Touch: every inline control in a row is at least 24px tall.
      if (isMobile)
        for (const c of r.controls)
          expect(c.height, `${r.row}: ${c.name}`).toBeGreaterThanOrEqual(24)
    }
  })

  test('the page line counts the rows shown, not the saved instruction kept out of the list', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review')
    const a = activity(page)
    const saved = await textOf(page.locator('.operation > p.mono'))
    await showHistory(a)

    // The service lists the open review in history; the wallet shows it as the saved instruction.
    const items = (await readWallet(page)).history.items
    expect(items.some((i) => i.request?.id === saved)).toBe(true)
    const rows = a.historyPanel.locator('.activity-row')
    await expect(rows).toHaveCount(items.length - 1)
    await expect(a.historyPanel.getByRole('button', { name: saved, exact: true })).toHaveCount(0)
    await expect(a.historyPanel.getByRole('status')).toHaveText(
      `Page 1, ${items.length - 1} entries. End of history.`,
    )
  })

  test('"New" marks an arrival beside its status, never a request that ended unmoved', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/send' })
    const a = activity(page)
    await showHistory(a)
    await expect(a.historyPanel.locator('.activity-new')).toHaveCount(0)

    // A review cancelled unsigned arrives as an expired request: listed, but not news.
    await page.getByLabel('Amount in demoUSD').fill('1')
    await page.getByLabel('Recipient address').fill(peers.ben)
    await wallet.button('Prepare for review').click()
    await expect(wallet.review).toBeVisible()
    const cancelled = await textOf(wallet.operation.locator(':scope > p.mono'))
    expect(cancelled).toMatch(uuid)
    await wallet.review.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(wallet.review).toHaveCount(0)
    await wallet.checkStatus()
    const ended = a.historyPanel
      .locator('.activity-row')
      .filter({ has: page.getByRole('button', { name: cancelled, exact: true }) })
    await expect(ended.locator('.badge')).toHaveText('Expired')
    await expect(ended.locator('.activity-new')).toHaveCount(0)

    // A deposit from elsewhere finalizes after the list opened: it is news.
    const { id } = (await wallet.control('pending')) as { id: string }
    await wallet.advance(10_000)
    const minted = a.historyPanel
      .locator('.activity-row')
      .filter({ has: page.getByRole('button', { name: id, exact: true }) })
    await expect(minted.locator('strong')).toHaveText('Received 1 demoUSD')
    await expect(minted.locator('.badge')).toHaveText('Finalized')
    const mark = minted.locator('.activity-end > .activity-new')
    await expect(mark).toHaveText('New')

    // Beside the status, on its line: directly before the badge, centres level.
    expect(await mark.evaluate((n) => n.nextElementSibling?.classList.contains('badge'))).toBe(true)
    const [m, b] = [(await mark.boundingBox())!, (await minted.locator('.badge').boundingBox())!]
    expect(Math.abs(m.y + m.height / 2 - (b.y + b.height / 2))).toBeLessThanOrEqual(2)
    expect(m.x + m.width).toBeLessThanOrEqual(b.x + 1)
    await expect(ended.locator('.activity-new')).toHaveCount(0)
    await expect(a.historyPanel.locator('.activity-new')).toHaveCount(1)
  })

  test('long-history: pages of 25 reach the oldest record once each, then say so', async ({
    wallet,
    page,
  }) => {
    await wallet.open('long-history')
    const a = activity(page)
    const h = await head(wallet)
    await showHistory(a)

    // busyHistory(): 46 sends at 450…900 blocks ago (i = 45…0) lead the first page.
    const first: [string, string][] = []

    for (let i = 45; i >= 21; i--)
      first.push([
        `Sent ${(i % 7) + 0.25} demoUSD`,
        `To ${i % 2 ? peers.ada : peers.ben} Block ${h - (900 - i * 10)}`,
      ])

    const rows = a.historyPanel.locator('.activity-row')
    await expect(rows).toHaveCount(25)
    await expect(rows.locator('strong')).toHaveText(first.map((e) => e[0]))
    await expect(meta(rows)).toHaveText(first.map((e) => e[1]))
    await expect(a.historyPanel.getByRole('status')).toHaveText('Page 1, 25 entries.')

    // Older pages: every entry once; 46 failed deposits sit among the sends that followed them.
    // Each page line counts exactly the rows shown.
    const keys = new Set<string>()
    const status = a.historyPanel.getByRole('status')
    const older = a.historyPanel.getByRole('button', { name: 'Older', exact: true })
    let pages = 1

    for (;;) {
      const shown = await rows.evaluateAll((r) => r.map((n) => n.getAttribute('data-entry')))
      await expect(status).toContainText(
        `Page ${pages}, ${shown.length} ${shown.length === 1 ? 'entry' : 'entries'}.`,
      )

      for (const key of shown) keys.add(key!)

      // At the end there is no Older button at all (never a disabled no-op).
      if (!(await older.count())) break

      await older.click()
      pages++
      await expect(
        a.historyPanel.getByRole('heading', { name: `Older entries, page ${pages}` }),
      ).toBeFocused()
    }

    // 5 funded movements, 3 backing deposits, 46 sends, 2 + 46 requests without a movement.
    expect(keys.size).toBe(5 + 3 + 46 + 2 + 46)
    expect(pages).toBe(Math.ceil(keys.size / 25))
    await expect(status).toContainText('End of history.')
    await expect(older).toHaveCount(0)
    await expect(rows.last().locator('strong')).toHaveText('Received 100 demoUSD')
    await expect(
      a.historyPanel.locator('.activity-row', { hasText: 'Failed, not settled' }),
    ).toHaveCount(0)

    // Back to the newest page in one step.
    await a.historyPanel.getByRole('button', { name: 'Newest', exact: true }).click()
    await expect(rows.first().locator('strong')).toHaveText(first[0]![0])
  })

  test('new-wallet: every panel shows its empty state', async ({ wallet, page }) => {
    await wallet.open('new-wallet')
    const a = activity(page)
    await expectSelected(a, 'pending')
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')
    await showHistory(a)
    await expect(a.historyPanel.locator('.activity-empty')).toHaveText(['No activity yet.'])
    await expect(a.historyPanel.locator('.activity-row')).toHaveCount(0)
    await expect(a.historyPanel.getByRole('status')).toHaveText(
      'Page 1, 0 entries. End of history.',
    )
    await expect(a.historyPanel.getByRole('button', { name: /^(Older|Newer|Newest)$/ })).toHaveCount(0)
  })

  test('before the first snapshot every panel says "Loading…", then fills in', async ({
    wallet,
    page,
  }) => {
    const held: Route[] = []
    let released = false
    await page.route('**/api/wallet', async (route) => {
      if (released) await route.continue()
      else held.push(route)
    })
    await wallet.open('funded', { ready: 'shell' })
    const a = activity(page)
    await expect.poll(() => held.length).toBeGreaterThan(0)
    await expectSelected(a, 'pending')
    await expect(a.pendingPanel.locator('.activity-empty')).toHaveText('Loading pending work…')
    await expect(a.historyPanel.locator('.activity-empty')).toHaveText([
      'Loading transaction history…',
    ])
    await expect(page.getByText(/unavailable\.$/)).toHaveCount(0)
    await expect(a.region.getByRole('button', { name: 'Show transaction history' })).toHaveCount(0)

    released = true
    await Promise.all(held.map((route) => route.continue()))
    await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText('No pending operations.')
    await expect(page.getByText(/^Loading /)).toHaveCount(0)
    await showHistory(a)
    await expect(movements(a)).toHaveCount(5)
  })

  test('an unreadable wallet shows "unavailable", never "empty" or "loading"', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await page.route('**/api/wallet', (route) => route.fulfill({ status: 503, json: {} }))
    await wallet.open('funded', { ready: 'shell' })
    const a = activity(page)
    await expectSelected(a, 'pending')
    await expect(a.pendingPanel.locator('.activity-empty')).toHaveText('Pending work unavailable.')
    await expect(a.region.getByRole('button', { name: 'Show transaction history' })).toHaveCount(0)
    await showHistory(a)
    await expect(a.historyPanel.locator('.activity-empty')).toHaveText([
      'Transaction history unavailable.',
    ])
    await expect(page.getByText(/No activity yet/)).toHaveCount(0)
    await expect(page.getByText(/^Loading |No pending operations\./)).toHaveCount(0)
  })
})

test.describe('details inspector', () => {
  test('an archive ID opens details: heading, badge, ID, receipt; focus on the heading', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    const h = await head(wallet)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await expect(details(wallet).root).toHaveCount(0)
    await wallet.button(id).click()
    const d = details(wallet)
    await expect(d.root).toHaveCount(1)

    // Details are part of the current view's URL.
    await expect.poll(() => where(page)).toBe(`/?details=${id}`)
    await expectView(page, 'Overview')
    await expect(d.heading).toHaveText('Transfer 2 demoUSD')
    await expect(d.heading).toBeFocused()
    await expect(d.badge).toHaveText('Finalized')
    await expect(d.id).toHaveText(id)
    await expect(d.receipt.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await expect(fact(d.receipt, 'Entered recipient')).toHaveText(peers.ben)
    await expect(fact(d.receipt, 'Actual credited address')).toHaveText(peers.ben)
    await expect(fact(d.receipt, 'Finalized block')).toHaveText(String(h - 1480))
    await expect(fact(d.receipt, 'Actual fee')).toHaveText('0.001873 demoUSD')

    // Finalized operations show the receipt instead of the plain Amount/Recipient facts.
    await expect(d.root.locator('dt', { hasText: /^Amount$/ })).toHaveCount(0)
    await expect(d.root.locator('a[href*="/tx/"]')).toHaveCount(1)
    await expect(d.root.locator('a[href*="/tx/"]')).toHaveAttribute('href', txLink)
    await expect(d.root.locator('a[href*="/tx/"]')).toHaveAttribute('target', '_blank')

    // The inspector announces it; the page toast stays for the wallet's own status.
    await expect(detailStatus(page)).toHaveText('Operation details open.')
    await expect(detailStatus(page)).toHaveClass(/\bsr-only\b/)
    await expect(page.locator('main > p.notice').first()).toHaveText('')
  })

  test('non-finalized details show the amount and recipient or bank account, no receipt', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const failed = await requestId(a, 'Transfer 1 demoUSD')
    const expired = await requestId(a, 'Redemption 5 demoUSD')
    const d = details(wallet)

    await wallet.button(failed).click()
    await expect(d.heading).toHaveText('Transfer 1 demoUSD')
    await expect(d.heading).toBeFocused()
    await expect(d.badge).toHaveText('Failed, not settled')
    await expect(d.id).toHaveText(failed)
    await expect(fact(d.root, 'Amount')).toHaveText('1 demoUSD')
    await expect(fact(d.root, 'Recipient')).toHaveText(peers.ada)
    await expect(d.receipt).toHaveCount(0)
    await expect(d.root.locator('a[href*="/tx/"]')).toHaveCount(0)

    // Choosing another row replaces the details and moves focus to the new heading.
    await wallet.button(expired).click()
    await expect(d.heading).toHaveText('Redemption 5 demoUSD')
    await expect(d.heading).toBeFocused()
    await expect(d.badge).toHaveText('Expired')
    await expect(d.id).toHaveText(expired)
    await expect(fact(d.root, 'Amount')).toHaveText('5 demoUSD')
    await expect(fact(d.root, 'Bank account')).toHaveText('Checking')
    await expect(d.root.locator('dt', { hasText: /^Recipient$/ })).toHaveCount(0)
    await expect(wallet.details).toHaveCount(1)
  })

  test('Open operation on a movement opens that operation with the same block', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    const h = await head(wallet)
    await showHistory(a)
    const id = await requestId(a, 'Redemption 10 demoUSD')
    await openOperation(a, 'Sent 10 demoUSD').click()
    const d = details(wallet)
    await expect(d.heading).toHaveText('Redemption 10 demoUSD')
    await expect(d.heading).toBeFocused()
    await expect(d.id).toHaveText(id)
    await expect(d.badge).toHaveText('Finalized')
    await expect(d.receipt.getByRole('heading', { name: 'Redemption paid' })).toBeVisible()
    await expect(fact(d.receipt, 'Bank account')).toHaveText('Savings')
    await expect(fact(d.receipt, 'Bank receipt')).toHaveText(uuid)
    await expect(fact(d.receipt, 'Finalized block')).toHaveText(String(h - 3020))
    await expect(d.root.locator('a[href*="/tx/"]')).toHaveCount(1)

    // The mint row opens the deposit and its "Deposit issued" receipt.
    await openOperation(a, 'Received 50 demoUSD').click()
    await expect(d.heading).toHaveText('Deposit 50.00 USD')
    await expect(d.heading).toBeFocused()
    await expect(d.receipt.getByRole('heading', { name: 'Deposit issued' })).toBeVisible()
    await expect(fact(d.receipt, 'Finalized block')).toHaveText(String(h - 9120))
  })

  test('Close details returns focus to the button that opened them', async ({ wallet, page }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const first = await requestId(a, 'Transfer 2 demoUSD')
    const second = await requestId(a, 'Transfer 7.5 demoUSD')
    await wallet.button(first).click()
    await expect(details(wallet).heading).toBeFocused()
    await wallet.button(second).click()
    await expect(details(wallet).heading).toHaveText('Transfer 7.5 demoUSD')
    await expect(details(wallet).heading).toBeFocused()
    await wallet.button('Close details').click()
    await expect(wallet.details).toHaveCount(0)
    await expect(wallet.button(second)).toBeFocused()
    await expect(wallet.button(second)).toBeInViewport()
    await expect(detailStatus(page)).toHaveText('')
  })

  test('Close details returns focus even when the click leaves it on the list panel', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 7.5 demoUSD')
    await wallet.button(id).click()
    await expect(details(wallet).heading).toBeFocused()

    // As in WebKit: the clicked button never takes focus, which rests on a focusable ancestor
    // (the history panel that holds a narrow receipt) or elsewhere outside the details.
    await a.historyPanel.focus()
    await page.evaluate(() =>
      document.addEventListener('mousedown', (event) => event.preventDefault(), {
        capture: true,
        once: true,
      }),
    )
    await wallet.button('Close details').click()
    await expect(wallet.details).toHaveCount(0)
    await expect(wallet.button(id)).toBeFocused()
    await expect(wallet.button(id)).toBeInViewport()
  })

  test('closing details scrolls the opener back into view (button and Escape)', async ({
    wallet,
    page,
  }) => {
    await wallet.open('long-history')
    const a = activity(page)
    await showHistory(a)
    const opener = a.historyPanel.locator('.activity-id button').last()
    const id = await textOf(opener)

    for (const close of ['button', 'Escape'] as const) {
      await opener.click()
      await expect(details(wallet).heading).toBeFocused()
      await expect(details(wallet).id).toHaveText(id)

      // Leave the opener far off screen before closing.
      await page.evaluate(() => window.scrollTo(0, 0))
      await expect(opener).not.toBeInViewport()

      if (close === 'button') await wallet.button('Close details').click()
      else await page.keyboard.press('Escape')

      await expect(wallet.details).toHaveCount(0)
      await expect(opener, close).toBeFocused()
      await expect(opener, close).toBeInViewport()
      expect(await uncovered(opener), `${close}: opener not under the header`).toBe(true)
    }
  })

  test('keyboard: Enter opens details, Escape closes them and restores focus', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Redemption 5 demoUSD')
    await wallet.button(id).focus()
    await page.keyboard.press('Enter')
    await expect(details(wallet).heading).toHaveText('Redemption 5 demoUSD')
    await expect(details(wallet).heading).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect(wallet.button(id)).toBeFocused()

    // Escape from a control inside the details (the explorer link) closes them too.
    const opener = openOperation(a, 'Sent 7.5 demoUSD')
    await opener.focus()
    await page.keyboard.press('Space')
    await expect(details(wallet).heading).toHaveText('Transfer 7.5 demoUSD')
    await details(wallet).root.locator('a[href*="/tx/"]').focus()
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect(opener).toBeFocused()
  })

  test('Escape elsewhere on the page closes details and leaves focus there', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await wallet.button(id).click()
    await expect(details(wallet).heading).toBeFocused()
    await a.history.focus()
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect(a.history).toBeFocused()
    await expectSelected(a, 'history')
  })

  test('Escape in a form field closes details without pulling focus out of the field', async ({
    wallet,
    page,
  }) => {
    // The Deposit view lists Activity under its form: details and a field on one screen.
    await wallet.open('funded', { path: '/deposit' })
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await wallet.button(id).click()
    await expect(details(wallet).heading).toBeFocused()
    await expect.poll(() => where(page)).toBe(`/deposit?details=${id}`)
    const amount = page.locator('#amount')
    await amount.fill('4.')
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect.poll(() => where(page)).toBe('/deposit')
    await expect(amount).toBeFocused()
    await page.keyboard.type('5')
    await expect(amount).toHaveValue('4.5')
  })

  test('a slow details response takes focus while it is still on the row button', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    const slow = await holdDetails(page, id)
    await wallet.button(id).click()
    await expect(detailStatus(page)).toHaveText('Checking operation details…')
    await expect(detailStatus(page)).toBeVisible()
    await expect(page.locator('main > p.notice').first()).toHaveText('')
    await expect(wallet.details).toHaveCount(0)
    await slow.release()
    await expect(details(wallet).heading).toHaveText('Transfer 2 demoUSD')
    await expect(details(wallet).heading).toBeFocused()
    await expect(detailStatus(page)).toHaveText('Operation details open.')
  })

  test('a slow details response never steals focus from a field the user moved to', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/deposit' })
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    const amount = page.locator('#amount')
    await expect(amount).toBeVisible()
    const slow = await holdDetails(page, id)
    await wallet.button(id).click()
    await amount.fill('4')
    await expect(amount).toBeFocused()
    await slow.release()
    await expect(details(wallet).heading).toHaveText('Transfer 2 demoUSD')
    await expect(amount).toBeFocused()
    await page.keyboard.type('.5')
    await expect(amount).toHaveValue('4.5')
    await expect(details(wallet).heading).not.toBeFocused()
  })

  test('when the columns stack, the details card scrolls to the top, heading unobscured', async ({
    wallet,
    page,
  }) => {
    const width = page.viewportSize()!.width

    if (width > 1248) await page.setViewportSize({ width: 1024, height: 768 })

    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 7.5 demoUSD')
    await wallet.button(id).click()
    const heading = details(wallet).heading
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport()

    // The card's top (less its scroll margin and the page's scroll padding, which clears the
    // sticky phone header) meets the viewport top, unless the page is already fully scrolled.
    await expect
      .poll(() =>
        wallet.details.evaluate((n) => {
          const margin =
            (parseFloat(getComputedStyle(n).scrollMarginTop) || 0) +
            (parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0)
          const offset = Math.round(n.getBoundingClientRect().top - margin)
          const end = scrollY + innerHeight >= document.documentElement.scrollHeight - 1
          return offset === 0 || (end && offset > 0) ? 'top' : `offset ${offset}`
        }),
      )
      .toBe('top')
    await expect.poll(() => uncovered(heading), 'heading not under the header').toBe(true)
  })

  test('wide: details stay open and unchanged while tabs change and polls arrive', async ({
    wallet,
    page,
  }) => {
    test.skip(narrow(page), 'Narrow receipts follow their row: see the narrow tests below.')
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await wallet.button(id).click()
    const d = details(wallet)
    await expect(d.heading).toBeFocused()
    const heading = await d.heading.elementHandle()
    await a.pending.click()
    await expectSelected(a, 'pending')
    await expect(d.heading).toHaveText('Transfer 2 demoUSD')
    await wallet.advance(5_000)
    await wallet.control('pending')
    await wallet.advance(1_000)
    await expectCount(a, 1)
    await a.history.click()
    await expect(d.root).toBeVisible()
    await expect(d.heading).toHaveText('Transfer 2 demoUSD')
    await expect(d.id).toHaveText(id)
    await expect(d.receipt.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    expect(await heading!.evaluate((n) => n.isConnected)).toBe(true)
    await d.heading.focus()
    await wallet.button('Close details').click()
    await expect(wallet.button(id)).toBeFocused()
  })

  test('wide: closing details whose opener tab is hidden focuses the Activity heading', async ({
    wallet,
    page,
  }) => {
    test.skip(narrow(page), 'A narrow receipt is hidden with its row: see the narrow tests below.')
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await wallet.button(id).click()
    await expect(details(wallet).heading).toBeFocused()

    // Keyboard tab switching leaves the inspector beside the list.
    await a.history.focus()
    await page.keyboard.press('Home')
    await expectSelected(a, 'pending')
    await expect(a.pending).toBeFocused()
    await expect(details(wallet).heading).toHaveText('Transfer 2 demoUSD')
    await wallet.button('Close details').click()
    await expect(wallet.details).toHaveCount(0)
    await expect(a.heading).toBeFocused()
    await expect(a.heading).toBeInViewport()
  })

  test('narrow: a receipt hides with its tab and returns under its row, tab focus kept', async ({
    wallet,
    page,
  }) => {
    if (!narrow(page)) await page.setViewportSize(phone)

    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    const opener = wallet.button(id)
    await opener.click()
    const d = details(wallet)
    await expect(d.heading).toBeFocused()
    expect(await underRow(a, id)).toBe(true)

    // Pending work by keyboard: the row and its receipt are hidden, nothing of it is reachable.
    await a.history.focus()
    await page.keyboard.press('ArrowLeft')
    await expectSelected(a, 'pending')
    await expect(a.pending).toBeFocused()
    await expect(wallet.details).toHaveCount(0)
    await expect(page.locator('.activity-inline, .details')).toHaveCount(0)
    await expect(wallet.button('Close details')).toHaveCount(0)

    // Polls and a new pending request meanwhile neither show nor drop the selection.
    await wallet.advance(5_000)
    await wallet.control('pending')
    await wallet.advance(1_000)
    await expectCount(a, 1)
    await expect(wallet.details).toHaveCount(0)
    await expect(pendingRows(a).locator('[aria-expanded="true"]')).toHaveCount(0)

    // Back on history the same receipt is under its row once; the tab keeps focus.
    await a.pending.focus()
    await page.keyboard.press('End')
    await expectSelected(a, 'history')
    await expect(d.heading).toHaveText('Transfer 2 demoUSD')
    await expect(d.id).toHaveText(id)
    await expect(d.receipt.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await expect(a.history).toBeFocused()
    await expect(d.heading).not.toBeFocused()
    await expect(opener).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator('.details')).toHaveCount(1)
    expect(await underRow(a, id)).toBe(true)

    // Closing from the receipt returns focus to the row's control.
    await d.heading.focus()
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect(opener).toBeFocused()
    await expect(opener).toHaveAttribute('aria-expanded', 'false')
  })

  test('narrow: clicking tabs never takes focus, and a collapsed receipt stays closed', async ({
    wallet,
    page,
  }) => {
    if (!narrow(page)) await page.setViewportSize(phone)

    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 7.5 demoUSD')
    const opener = wallet.button(id)
    await opener.click()
    const d = details(wallet)
    await expect(d.heading).toBeFocused()

    // WebKit leaves focus on the page body after a click: the receipt still must not take it.
    await a.pending.click()
    await expectSelected(a, 'pending')
    await expect(wallet.details).toHaveCount(0)
    await a.history.click()
    await expectSelected(a, 'history')
    await expect(d.heading).toHaveText('Transfer 7.5 demoUSD')
    await expect(d.heading).not.toBeFocused()
    expect(await underRow(a, id)).toBe(true)

    // The same with focus on the page body in every engine (a click that never focuses).
    await a.pending.click()
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await a.history.dispatchEvent('click')
    await expectSelected(a, 'history')
    await expect(d.heading).toHaveText('Transfer 7.5 demoUSD')
    await expect(d.heading).not.toBeFocused()
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)

    // Collapse by the row's control; switching tabs and polling never bring the receipt back.
    await opener.click()
    await expect(wallet.details).toHaveCount(0)
    await expect(opener).toHaveAttribute('aria-expanded', 'false')
    await a.pending.click()
    await wallet.advance(2_000)
    await a.history.click()
    await expectSelected(a, 'history')
    await expect(wallet.details).toHaveCount(0)
    await expect(page.locator('.activity-inline')).toHaveCount(0)
    await expect(opener).toHaveAttribute('aria-expanded', 'false')
  })

  test('resizing with the receipt on a hidden tab keeps the tab and focus off the page body', async ({
    wallet,
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'Phones do not resize to the wide layout.')
    await page.setViewportSize(desktop)
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    const opener = wallet.button(id)
    await opener.click()
    const d = details(wallet)
    await expect(d.heading).toBeFocused()
    await a.history.focus()
    await page.keyboard.press('Home')
    await expectSelected(a, 'pending')
    await expect(d.heading).toBeVisible()

    // Narrow with focus in the inspector: the receipt belongs under its row on Transaction
    // history, a tab only the user opens (a resize never changes it); focus goes to the list,
    // never the page body. Opening the tab shows the receipt under its row.
    await d.heading.focus()
    await page.setViewportSize(phone)
    await expectSelected(a, 'pending')
    await expect(a.heading).toBeFocused()
    await a.history.click()
    await expectSelected(a, 'history')
    await expect(d.heading).toHaveText('Transfer 2 demoUSD')
    await expect.poll(() => underRow(a, id)).toBe(true)
    await expect(page.locator('.details')).toHaveCount(1)

    // Wide again: beside the list.
    await page.setViewportSize(desktop)
    await expect(page.locator('.inspector .details')).toHaveCount(1)
    await expect(page.locator('.activity-inline')).toHaveCount(0)
    await expectSelected(a, 'history')
    await d.heading.focus()
    await wallet.button('Close details').click()
    await expect(opener).toBeFocused()
  })

  test('the empty inspector takes no room beside or below the list', async ({ wallet, page }) => {
    await wallet.open('funded')
    const a = activity(page)
    const inspector = page.getByRole('region', { name: 'Wallet details' })
    const card = page.locator('.details')
    await expect(card).toHaveCount(0)
    await expect(detailStatus(page)).toHaveText('')

    // Nothing of the empty inspector itself is drawn or focusable beside or below the list.
    const empty = await inspector.evaluate((n) => {
      const r = n.getBoundingClientRect()
      return Math.round(r.width * r.height)
    })
    expect(empty).toBeLessThanOrEqual(1)
    await showHistory(a)
    await wallet.button(await requestId(a, 'Transfer 2 demoUSD')).click()
    await expect(card).toBeVisible()
    await wallet.button('Close details').click()
    await expect(card).toHaveCount(0)
    expect(
      await inspector.evaluate((n) => {
        const r = n.getBoundingClientRect()
        return Math.round(r.width * r.height)
      }),
    ).toBeLessThanOrEqual(1)
  })

  test('wide: the details column is reserved, so the list never moves as details come and go', async ({
    wallet,
    page,
  }) => {
    test.skip(narrow(page), 'Stacked layouts show details inside the list.')
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)

    // Document coordinates: opening details may scroll the page, never move the column.
    const column = () =>
      page.locator('.dashboard > .stack').evaluate((n) => {
        const r = n.getBoundingClientRect()
        return [r.left, r.top + scrollY, r.width, r.height].map(Math.round)
      })
    const before = await column()
    const first = await requestId(a, 'Transfer 2 demoUSD')
    const second = await requestId(a, 'Transfer 7.5 demoUSD')

    await wallet.button(first).click()
    await expect(details(wallet).heading).toBeFocused()
    expect(await column()).toEqual(before)
    const card = (await page.locator('.inspector .details').boundingBox())!
    const list = (await page.locator('.dashboard > .stack').boundingBox())!
    expect(card.x).toBeGreaterThanOrEqual(list.x + list.width)

    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    expect(await column()).toEqual(before)
    await wallet.button(second).click()
    await expect(details(wallet).heading).toHaveText('Transfer 7.5 demoUSD')
    expect(await column()).toEqual(before)
  })
})

test.describe('details in the URL', () => {
  test('opening details pushes ?details on the view; each way of closing goes back', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    const opener = wallet.button(id)
    const length = await historyLength(page)

    for (const close of ['button', 'Escape', 'row'] as const) {
      await opener.click()
      await expect(details(wallet).heading).toBeFocused()
      await expect.poll(() => where(page), close).toBe(`/?details=${id}`)
      expect(await historyLength(page), close).toBe(length + 1)

      if (close === 'button') await wallet.button('Close details').click()
      else if (close === 'Escape') await page.keyboard.press('Escape')
      else await opener.click()

      // Went back to the entry before: the URL drops the details and adds no entry.
      await expect(wallet.details, close).toHaveCount(0)
      await expect.poll(() => where(page), close).toBe('/')
      expect(await historyLength(page), close).toBe(length + 1)
      await expect(opener, close).toHaveAttribute('aria-expanded', 'false')

      if (close !== 'row') await expect(opener, close).toBeFocused()
    }

    // The closed details are one Forward away; Back closes them again, on the same view.
    await page.goForward()
    await expect(details(wallet).id).toHaveText(id)
    await expect(opener).toHaveAttribute('aria-expanded', 'true')
    await page.goBack()
    await expect(wallet.details).toHaveCount(0)
    await expectView(page, 'Overview')
    await expectSelected(a, 'history')
  })

  test('opening other details and closing them leaves no details open', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const first = await requestId(a, 'Transfer 2 demoUSD')
    const second = await requestId(a, 'Transfer 7.5 demoUSD')

    for (const close of ['button', 'Escape'] as const) {
      await wallet.button(first).click()
      await expect(details(wallet).id).toHaveText(first)
      await wallet.button(second).click()
      await expect(details(wallet).id).toHaveText(second)
      await expect.poll(() => where(page), close).toBe(`/?details=${second}`)

      if (close === 'button') await wallet.button('Close details').click()
      else await page.keyboard.press('Escape')

      await expect(wallet.details, close).toHaveCount(0)
      await expect.poll(() => where(page), close).toBe('/')
      await expect(wallet.button(first), close).toHaveAttribute('aria-expanded', 'false')
      await expect(wallet.button(second), close).toBeFocused()
    }
  })

  test('a details link opens them; closing replaces the URL rather than leaving the page', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/activity' })
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 7.5 demoUSD')
    await page.goto(`/activity?details=${id}`)
    await wallet.ready('snapshot')
    const d = details(wallet)
    await expect(d.id).toHaveText(id)
    await expect(d.heading).toHaveText('Transfer 7.5 demoUSD')
    await expect(d.receipt.getByRole('heading', { name: 'Transfer credited' })).toBeVisible()
    await expectView(page, 'Activity')
    const length = await historyLength(page)

    await wallet.button('Close details').click()
    await expect(wallet.details).toHaveCount(0)
    await expect.poll(() => where(page)).toBe('/activity')
    expect(await historyLength(page)).toBe(length)
    await expectView(page, 'Activity')

    // Nothing on this page opened them, so focus lands on the list's heading.
    await expect(a.heading).toBeFocused()
  })

  test('a details link: wide, beside the list on Pending work; narrow, under its row in history', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/activity' })
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await page.goto(`/activity?details=${id}`)
    await wallet.ready('snapshot')
    const d = details(wallet)
    await expect(d.id).toHaveText(id)

    if (narrow(page)) {
      // Not pending: Transaction history opens so the details sit directly after their row.
      await expectSelected(a, 'history')
      await expect.poll(() => underRow(a, id)).toBe(true)
    } else {
      // Beside the list: the tabs keep their own choice.
      await expectSelected(a, 'pending')
      await expect(page.locator('.inspector .details')).toHaveCount(1)
      await showHistory(a)
    }

    await expect(wallet.button(id)).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator('.details')).toHaveCount(1)
  })

  for (const order of ['wallet first', 'details first'] as const)
    test(`narrow: a details link to pending work opens under its row in Pending work (${order})`, async ({
      wallet,
      page,
    }) => {
      if (!narrow(page)) await page.setViewportSize(phone)

      await wallet.open('funded', { path: '/activity' })
      const a = activity(page)
      const { id } = (await wallet.control('pending')) as { id: string }

      // Whichever read lands first, the entry is pending, so Pending work stays selected.
      const held: Route[] = []

      if (order === 'details first')
        await page.route('**/api/wallet', (route) => {
          held.push(route)
        })

      await page.goto(`/activity?details=${id}`)

      if (order === 'details first') {
        await expect.poll(() => held.length).toBeGreaterThan(0)
        await expect(detailStatus(page)).toHaveText('Operation details open.')
        // A read the navigation cancelled is already handled; release the rest.
        await page.unroute('**/api/wallet')
        await Promise.all(held.map((route) => route.continue().catch(() => {})))
      }

      await wallet.ready('snapshot')
      await expect(details(wallet).id).toHaveText(id)
      await expectSelected(a, 'pending')
      const row = pendingRows(a).filter({
        has: page.getByRole('button', { name: id, exact: true }),
      })
      await expect
        .poll(() =>
          row.evaluate((n) => {
            const next = n.nextElementSibling
            return (
              !!next?.classList.contains('activity-inline') &&
              !!next.querySelector(':scope > [aria-label="Operation details"]')
            )
          }),
        )
        .toBe(true)
    })

  test('a details link to an entry on another page opens above the list (narrow) or beside it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('long-history', { path: '/activity' })
    const a = activity(page)
    await showHistory(a)
    await a.historyPanel.getByRole('button', { name: 'Older', exact: true }).click()
    await expect(
      a.historyPanel.getByRole('heading', { name: 'Older entries, page 2' }),
    ).toBeFocused()
    const id = await textOf(a.historyPanel.locator('.activity-id button').first())
    expect(id).toMatch(uuid)

    await page.goto(`/activity?details=${id}`)
    await wallet.ready('snapshot')
    const d = details(wallet)
    await expect(d.id).toHaveText(id)
    await expect(a.historyPanel.getByRole('button', { name: id, exact: true })).toHaveCount(0)

    if (narrow(page)) {
      await expectSelected(a, 'history')
      const inline = a.historyPanel.locator('.activity-inline')
      await expect(inline.getByRole('region', { name: 'Operation details' })).toHaveCount(1)
      expect(
        await inline.evaluate((n) => {
          const first = n.parentElement!.querySelector('.activity-row')
          return !!first && !!(n.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING)
        }),
        'details above the first row',
      ).toBe(true)
    } else {
      await expectSelected(a, 'pending')
      await expect(page.locator('.inspector .details')).toHaveCount(1)
    }
  })

  test('movement details are not in the URL', async ({ wallet, page }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const length = await historyLength(page)
    const toggle = movements(a).filter({ hasText: 'Received 12 demoUSD' }).getByRole('button')
    await toggle.click()
    const movement = page.getByRole('region', { name: 'Movement details' })
    await expect(movement.getByRole('heading', { level: 2 })).toHaveText('Received 12 demoUSD')
    await expect(movement.getByRole('heading', { level: 2 })).toBeFocused()
    expect(where(page)).toBe('/')
    expect(await historyLength(page)).toBe(length)
    await wallet.button('Close details').click()
    await expect(movement).toHaveCount(0)
    await expect(toggle).toBeFocused()
    expect(where(page)).toBe('/')
    expect(await historyLength(page)).toBe(length)
  })

  test('a movement opened over operation details leaves no operation in the URL', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Transfer 2 demoUSD')
    await wallet.button(id).click()
    await expect.poll(() => where(page)).toBe(`/?details=${id}`)
    await movements(a).filter({ hasText: 'Received 12 demoUSD' }).getByRole('button').click()
    await expect(page.getByRole('region', { name: 'Movement details' })).toBeVisible()
    await expect(wallet.details).toHaveCount(0)

    // The URL must not name details that are no longer shown (a reload would open them).
    await expect.poll(() => where(page)).toBe('/')
  })
})

test.describe('Activity view', () => {

  // The first history entry: [title, meta text, status badge or null for an external credit].
  type First = [string, string | RegExp, string | null]
  type Expect = { saved?: string; first?: First }
  const saved = (label: string): Expect => ({ saved: label })
  const first = (...entry: First): Expect => ({ first: entry })

  // What each scenario's Activity view shows first (web/preview/mock.ts). A resolved request
  // with a proven movement reads as that movement; one without stays a request entry.
  const views: [Scenario, Expect][] = [
    ['new-wallet', {}],
    ['funded', first('Sent 2 demoUSD', `To ${peers.ben}`, 'Finalized')],
    ['long-history', first('Sent 3.25 demoUSD', `To ${peers.ada}`, 'Finalized')],
    ['deposit-pending', saved('Deposit 25.00 USD')],
    ['deposit-receipt', first('Received 25 demoUSD', 'Minted by Demo Issuer', 'Finalized')],
    ['send-review', saved('Transfer 5 demoUSD')],
    ['send-hold', saved('Transfer 5 demoUSD')],
    ['send-handed-off', saved('Transfer 5 demoUSD')],
    ['send-submitted', saved('Transfer 5 demoUSD')],
    ['send-receipt', first('Sent 5 demoUSD', `To ${peers.ada}`, 'Finalized')],
    ['send-failed', first('Transfer 5 demoUSD', requested, 'Failed, not settled')],
    ['uncertain', saved('Transfer 5 demoUSD')],
    ['redeem-review', saved('Redemption 20 demoUSD')],
    ['redeem-payout-pending', saved('Redemption 20 demoUSD')],
    ['redeem-paid', first('Sent 20 demoUSD', redeemed, 'Finalized')],
    ['redeem-expired', first('Redemption 20 demoUSD', requested, 'Expired')],
  ]

  /** Scenarios that start with no saved instruction in the journal. */
  const unsaved: Scenario[] = ['new-wallet', 'funded', 'long-history']

  /** Everything the overview stacks in the main column besides Activity. */
  async function expectOnlyActivity(page: Page) {
    await expect(page.getByRole('region', { name: 'Balance' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Saved instruction' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Payment review' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Your Tempo address' })).toHaveCount(0)
    await expect(page.locator('.operation, .composer')).toHaveCount(0)
    await expect(activity(page).region).toBeVisible()
  }

  for (const [scenario, e] of views) {
    test(`${scenario}: choosing Activity shows only Activity, focused on its heading`, async ({
      wallet,
      page,
    }) => {
      // A finished instruction shows only on its own view; work in flight shows on Overview.
      const own = ownView[scenario]
      await wallet.open(scenario, own ? { path: own } : {})
      const a = activity(page)

      // The saved instruction's ID, read before switching views.
      const op = page.locator('.operation > p.mono')
      let savedId: string | null = null

      if (unsaved.includes(scenario)) await expect(wallet.operation).toHaveCount(0)
      else {
        await expect(op).toHaveText(uuid)
        savedId = await textOf(op)
      }

      if (own) await expect(page.locator('.composer')).toHaveCount(0)

      // Looking is never gated: Activity stays a link whatever blocks a new payment.
      await expect(navItem(page, 'Activity')).toHaveAttribute('href', '/activity')
      await expect(navItem(page, 'Activity')).not.toHaveAttribute('aria-disabled', /.*/)
      await wallet.go('Activity')
      await expectView(page, 'Activity')
      await expectOnlyActivity(page)
      await expect(a.heading).toBeFocused()
      await expect(a.tablist).toBeInViewport()
      await expectSelected(a, 'pending')

      // The page title is the visible heading; the section's own heading is for screen readers.
      await expect(a.heading).toHaveClass(/\bsr-only\b/)
      await expect(page.getByRole('heading', { level: 1, name: 'Activity' })).toBeVisible()

      if (e.saved) {
        await expectCount(a, 1)
        await expect(pendingRows(a).first().locator('strong')).toHaveText(e.saved)
        await expect(pendingRows(a).first().locator('code')).toHaveText(savedId ?? '')
      } else {
        await expectCount(a, 0)
        await expect(a.pendingPanel.locator('.activity-empty p')).toHaveText(
          'No pending operations.',
        )
      }

      await showHistory(a)
      const top = a.historyPanel.locator('.activity-row').first()

      if (e.first) {
        await expect(top.locator('strong')).toHaveText(e.first[0])
        await expect(meta(top)).toContainText(e.first[1])
        await expect(top.locator('.badge')).toHaveText(e.first[2] ? [e.first[2]] : [])
      }

      // A resolved saved instruction (closed on leaving its view) is the newest entry, under
      // the same ID, listed once.
      if (e.first && savedId) {
        await expect(idButton(top)).toHaveAccessibleName(savedId)
        await expect(a.historyPanel.getByRole('button', { name: savedId })).toHaveCount(1)
      }

      if (!e.first && !e.saved)
        await expect(a.historyPanel.locator('.activity-empty')).toHaveText(['No activity yet.'])
    })
  }

  test('choosing Activity shows the tabs uncovered on the first screen, in every scenario', async ({
    wallet,
    page,
  }) => {
    test.setTimeout(120_000)
    const hidden: string[] = []

    for (const [scenario] of views) {
      await wallet.open(scenario)
      await wallet.go('Activity')
      await expectView(page, 'Activity')
      const a = activity(page)
      await expect(a.heading).toBeFocused()
      const box = await a.tablist.boundingBox()
      const height = await page.evaluate(() => innerHeight)

      if (!box || box.y < 0 || box.y + box.height > height || !(await uncovered(a.tablist)))
        hidden.push(`${scenario} (tabs at y=${box && Math.round(box.y)}, viewport ${height})`)
    }

    expect(hidden, 'Activity views whose tabs are off screen or covered').toEqual([])
  })

  test('keyboard: Enter on the Activity link opens /activity, and on Overview returns', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const length = await historyLength(page)
    await wallet.openMenu()
    await navItem(page, 'Activity').focus()
    await page.keyboard.press('Enter')
    await expectView(page, 'Activity')
    await expectOnlyActivity(page)
    await expect(activity(page).heading).toBeFocused()
    await expectSelected(activity(page), 'pending')

    // A view is a URL: choosing it adds a history entry, in the same document.
    expect(where(page)).toBe('/activity')
    expect(await historyLength(page)).toBe(length + 1)

    await wallet.openMenu()
    await navItem(page, 'Overview').focus()
    await page.keyboard.press('Enter')
    await expectView(page, 'Overview')
    expect(await historyLength(page)).toBe(length + 2)
    await expect(navItem(page, 'Activity')).not.toHaveAttribute('aria-current', /.*/)
    await expect(page.getByRole('heading', { name: '42.5 demoUSD', exact: true })).toBeVisible()
    await expect(activity(page).region).toBeVisible()
  })

  test('the Activity view keeps the details inspector and its focus behaviour', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Activity')
    const a = activity(page)
    await showHistory(a)
    const id = await requestId(a, 'Redemption 10 demoUSD')
    await wallet.button(id).click()
    await expect(details(wallet).heading).toBeFocused()
    await expect(details(wallet).heading).toBeInViewport()
    await expect.poll(() => where(page)).toBe(`/activity?details=${id}`)
    await expect(
      details(wallet).receipt.getByRole('heading', { name: 'Redemption paid' }),
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(wallet.details).toHaveCount(0)
    await expect.poll(() => where(page)).toBe('/activity')
    await expect(wallet.button(id)).toBeFocused()
    await expect(wallet.button(id)).toBeInViewport()
  })

  test('/#activity becomes /activity on load; Back and Forward then move between views', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review', { hash: '#activity', ready: 'shell' })
    await expectView(page, 'Activity')
    await expect.poll(() => where(page)).toBe('/activity')
    await expectOnlyActivity(page)
    const a = activity(page)
    await expectSelected(a, 'pending')
    await expect(pendingRows(a).locator('strong')).toHaveText('Transfer 5 demoUSD')
    await showHistory(a)
    await expect(movements(a)).toHaveCount(5)

    // Overview is a new entry; the saved review in flight shows there.
    const length = await historyLength(page)
    await wallet.go('Overview')
    await expectView(page, 'Overview')
    expect(where(page)).toBe('/')
    expect(await historyLength(page)).toBe(length + 1)
    await expect(wallet.operation).toHaveCount(1)

    // Back returns to the Activity path (the legacy hash was replaced, never kept as an entry).
    await page.goBack()
    await expectView(page, 'Activity')
    expect(where(page)).toBe('/activity')
    await expectOnlyActivity(page)
    await page.goForward()
    await expectView(page, 'Overview')
    await wallet.reload()
    await expectView(page, 'Overview')
    await expect(wallet.operation).toHaveCount(1)
  })

  test('the Redeem view (/redeem) links to /activity, and Back returns to Redeem', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/redeem' })
    await expectView(page, 'Redeem')
    const redeem = page.getByRole('region', { name: 'Redeem to USD' })
    await expect(redeem).toBeVisible()
    await expect(navItem(page, 'Activity')).toHaveAttribute('href', '/activity')
    await wallet.go('Activity')
    await expectView(page, 'Activity')
    await expectOnlyActivity(page)
    const a = activity(page)
    await expectSelected(a, 'pending')
    await a.history.press('Enter')
    await expectSelected(a, 'history')
    await expect(movements(a).locator('strong')).toHaveText(
      fundedMovements(await head(wallet)).map((e) => e[0]!),
    )
    await page.goBack()
    await expectView(page, 'Redeem')
    await expect(redeem).toBeVisible()
  })
})
