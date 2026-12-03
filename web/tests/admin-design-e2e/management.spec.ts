// The hosted demo's management panel (web/admin/TopUps.ts) as a visitor uses it: a disclosure,
// each target with its limit state, a review that cancels without sending, one confirmation, the
// receipt and the recent list, and a refused confirmation. /api/demo/top-ups is answered inside
// the browser by a fixture: no signer, chain, journal or funds exist behind it.
import { expect, test, type Page } from '@playwright/test'
import { layoutIssues } from '../ui/fixtures'
import {
  expectPublicExit,
  openDashboard,
  openMenu,
  selectPanel,
  smallTargets,
  tab,
  watchProblems,
} from './journey'

const explorer = 'https://explore.testnet.tempo.xyz'
const hash = `0x${'7e'.repeat(32)}`

type Item = {
  id: string
  target: string
  label: string
  method: string
  recipient: string
  token: string
  amount: string | null
  state: string
  confirmation: string | null
  expiresAt: string | null
  transactions: { hash: string; url: string }[]
  notice: string | null
}

const targets = [
  ['sponsor', 'Sponsor float', 'corporate deposit', 'demoUSD', '5.00', true, 3],
  ['issuer', 'Issuer gas', 'testnet faucet', 'pathUSD', null, true, 0],
  ['treasury', 'Treasury', 'testnet faucet', 'pathUSD', null, false, 2],
  ['pool', 'Fee AMM pool', 'fee amm mint', 'pathUSD', '0.10', true, 4],
] as const

/** A fixture top-up service. `refuse` makes the next confirmation fail as a shared limit. */
async function topUpService(page: Page) {
  const calls: string[] = []
  const recent: Item[] = []
  const state = { refuse: false }
  const catalog = targets.map(([target, label, method, token, amount, available, left], i) => ({
    target,
    label,
    method,
    recipient: `0x${(0x2003 + i).toString(16).padStart(40, '0')}`,
    token,
    amount,
    available,
    remainingToday: left,
  }))

  await page.route('**/api/demo/top-ups**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice('/api/demo/top-ups'.length) || '/'
    calls.push(`${request.method()} ${path}`)
    const body = request.postDataJSON() as { id?: string; target?: string } | null
    const known = recent.find((item) => path.startsWith(`/${item.id}`))

    if (request.method() === 'GET' && path === '/')
      return route.fulfill({ json: { chainId: 42431, targets: catalog, recent } })

    if (request.method() === 'POST' && path === '/') {
      const t = catalog.find((c) => c.target === body?.target)!
      const item: Item = {
        ...t,
        id: body!.id!,
        state: 'proposed',
        confirmation: 'ab'.repeat(32),
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        transactions: [],
        notice: null,
      }
      recent.unshift(item)
      return route.fulfill({ json: item })
    }

    if (request.method() === 'POST' && known && path.endsWith('/confirm')) {
      if (state.refuse) {
        recent.splice(recent.indexOf(known), 1)
        return route.fulfill({
          status: 429,
          json: { error: 'Shared daily limit reached. Try again tomorrow.' },
        })
      }

      Object.assign(known, {
        state: 'submitted',
        confirmation: null,
        transactions: [{ hash, url: `${explorer}/tx/${hash}` }],
      })
      return route.fulfill({ json: known })
    }

    if (request.method() === 'GET' && known) {
      known.state = 'settled'
      return route.fulfill({ json: known })
    }

    return route.fulfill({ status: 404, json: { error: 'Not found' } })
  })

  return {
    calls,
    state,
    proposals: () => calls.filter((c) => c === 'POST /').length,
    confirmations: () => calls.filter((c) => c.endsWith('/confirm')).length,
    writes: () => calls.filter((c) => c.startsWith('POST')).length,
  }
}

async function openTopUps(page: Page) {
  await openDashboard(page, { audience: 'demo' })
  await tab(page, 'Top ups').click()
  await expect(page.getByRole('button', { name: 'Top up Fee AMM pool' })).toBeVisible()
}

test('the demo dashboard has management, a Sign out link and no operator surface', async ({
  page,
}) => {
  const problems = await watchProblems(page)
  const service = await topUpService(page)
  await openDashboard(page, { audience: 'demo' })

  await expect(page.locator('.sidebar .brand')).toContainText('Admin dashboard')
  await expect(page.locator('.sidebar').getByText(/Operator|Read-only/)).toHaveCount(0)
  await expect(page.locator('form')).toHaveCount(0)
  await expect(page.getByRole('tab')).toHaveText([
    'Overview',
    'Balance sheet',
    'Holders',
    'Fee AMM',
    'Top ups',
  ])
  await openMenu(page)
  await expect(page.getByRole('switch', { name: 'Dark mode' })).toBeVisible()

  // The Top ups region exists once but stays out of the accessibility tree until its tab is
  // selected; then it is the visible, named region.
  const region = page.getByRole('region', { name: 'Top ups', exact: true })
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
  await expect(
    page.getByRole('region', { name: 'Top ups', exact: true, includeHidden: true }),
  ).toHaveCount(1)
  await expect(region).toHaveCount(0)
  await expect(page.locator('#top-ups')).toBeHidden()
  await selectPanel(page, 'Top ups', 'top-ups')
  await expect(region).toBeVisible()
  await expect(page.getByRole('button', { name: 'Top up Fee AMM pool' })).toBeVisible()

  // The visitor's only account control: one Sign out link to the landing page, nothing sent.
  await expectPublicExit(page, { audience: 'demo' })
  expect(service.calls.filter((call) => call.startsWith('POST'))).toEqual([])
  problems.expectNone()
})

test('review, cancel without sending, then confirm once and read the receipt', async ({
  page,
}, info) => {
  const problems = await watchProblems(page)
  const service = await topUpService(page)
  await openTopUps(page)
  const panel = page.locator('#top-ups')
  const review = page.locator('#top-up-review')
  const message = page.locator('#top-up-message')

  // The disclosure comes first and stays; each target shows its terms or why it is unavailable.
  await expect(panel.locator('.note').first()).toContainText('Testnet demo.')
  await expect(panel.locator('.note').first()).toContainText('Shared daily limits apply')
  await expect(page.locator('[data-target="issuer"]')).toContainText('Daily limit reached')
  await expect(page.locator('[data-target="treasury"]')).toContainText(
    'Not configured on this deployment',
  )
  expect(await layoutIssues(page), 'targets').toEqual([])
  expect(await smallTargets(page)).toEqual([])

  // Review: fixed terms, focus on Confirm, both actions at touch size.
  await page.getByRole('button', { name: 'Top up Fee AMM pool' }).click()
  await expect(review).toBeVisible()
  await expect(page.locator('#top-up-terms')).toContainText('0.10 pathUSD')
  await expect(page.locator('#top-up-terms')).toContainText('Tempo Moderato testnet')
  await expect(page.getByRole('button', { name: 'Confirm top-up' })).toBeFocused()
  expect(await layoutIssues(page), 'review').toEqual([])
  expect(await smallTargets(page)).toEqual([])

  // Cancel sends nothing and returns focus to the target that opened the review.
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(message).toHaveText('Top-up cancelled. Nothing was sent.')
  await expect(review).toBeHidden()
  await expect(page.getByRole('button', { name: 'Top up Fee AMM pool' })).toBeFocused()
  expect(service.proposals()).toBe(1)
  expect(service.confirmations()).toBe(0)
  expect(service.writes()).toBe(1)

  // Confirm once: submitted with its transaction, then settled by the page's status reads.
  await page.getByRole('button', { name: 'Top up Fee AMM pool' }).click()
  await expect(page.getByRole('button', { name: 'Confirm top-up' })).toBeFocused()
  await page.getByRole('button', { name: 'Confirm top-up' }).click()
  await expect(review).toBeHidden()
  await expect(page.getByRole('button', { name: 'Top up Fee AMM pool' })).toBeFocused()
  await expect(message.getByRole('link')).toHaveAttribute('href', `${explorer}/tx/${hash}`)
  await expect(message).toHaveAttribute('data-state', 'settled')
  await expect(message).toContainText('Fee AMM pool: Done.')
  const receipt = page.locator('#top-up-recent [data-state="settled"]')
  await expect(receipt).toHaveCount(1)
  await expect(receipt.getByRole('link')).toHaveAttribute('href', `${explorer}/tx/${hash}`)
  expect(service.proposals()).toBe(2)
  expect(service.confirmations()).toBe(1)
  expect(service.writes()).toBe(3)
  expect(await layoutIssues(page), 'receipt').toEqual([])

  // The status words and the transaction link are separate boxes: the hash never wraps, and the
  // link is a whole touch target beside or below the words, never across them.
  const [words, anchor] = await Promise.all([
    message.locator('span').boundingBox(),
    message.getByRole('link').boundingBox(),
  ])
  expect(words && anchor).toBeTruthy()
  expect(await message.getByRole('link').evaluate((a) => a.getClientRects().length)).toBe(1)
  expect(anchor!.height).toBeGreaterThanOrEqual(44)
  const apart =
    anchor!.x >= words!.x + words!.width ||
    anchor!.x + anchor!.width <= words!.x ||
    anchor!.y >= words!.y + words!.height ||
    anchor!.y + anchor!.height <= words!.y
  expect(apart, 'receipt link clear of the status words').toBe(true)
  problems.expectNone()

  // Screens for review come after the CSP check. Before every WebKit screenshot, Playwright
  // inserts and removes a <style>body {}</style> to sync animations
  // (shouldToggleStyleSheetToSyncAnimations), and the strict CSP rightly reports it. Caret
  // hiding sets caret-color through CSSOM, which CSP does not govern, so caret: 'initial' would
  // change nothing. The page is not at fault and the production CSP stays as served.
  await info.attach('top-up receipt', { body: await page.screenshot(), contentType: 'image/png' })
  await page.getByRole('button', { name: 'Top up Fee AMM pool' }).click()
  await expect(page.getByRole('button', { name: 'Confirm top-up' })).toBeFocused()
  await info.attach('top-up review', { body: await page.screenshot(), contentType: 'image/png' })
})

test('a refused confirmation says why and leaves the review usable', async ({ page }) => {
  const problems = await watchProblems(page, [/\b429\b/])
  const service = await topUpService(page)
  service.state.refuse = true
  await openTopUps(page)

  await page.getByRole('button', { name: 'Top up Sponsor float' }).click()
  await page.getByRole('button', { name: 'Confirm top-up' }).click()
  await expect(page.locator('#top-up-message')).toHaveText(
    'Shared daily limit reached. Try again tomorrow.',
  )

  // The refused request hands focus back to Confirm, which works again; nothing is listed.
  await expect(page.getByRole('button', { name: 'Confirm top-up' })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Confirm top-up' })).toBeFocused()
  await expect(page.locator('#top-up-recent [data-state]')).toHaveCount(0)

  // Cancel sends nothing more and returns focus to the target that opened the review.
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.locator('#top-up-review')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Top up Sponsor float' })).toBeFocused()
  expect(service.proposals()).toBe(1)
  expect(service.confirmations()).toBe(1)
  expect(service.writes()).toBe(2)
  problems.expectNone()
})
