// Run: node --import tsx integration/demo-management/dashboard.chromium.ts (Playwright Chromium).
// The anonymous visitor's journeys on the hosted demo origin. First: the landing page's one Admin
// dashboard link, the dashboard without any sign-in, an issuer gas top-up proposed, confirmed
// once in the page and settled from its original faucet receipt, an exact HTTP 429 for a repeat
// inside the cooldown, and a cancelled review that writes nothing; without a pool broker the Fee
// AMM pool is listed as not configured. Second: the Fee AMM pool through the production host
// path (relay socket and pinned relay.json, the app's availability check and capability, the real
// broker and its journal), to its final receipt, then a broker refusal and a lost broker answer
// as the page shows them. The browser runs at https://demousd.example itself, so its real Origin
// header meets the server's exact origin check; Playwright hands each request to the same
// application and database as top-ups.database.test.ts, with every other network destination
// unreachable. The landing page is the Landing component rendered to static HTML; the live event
// stream answers with a retry hint only.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { expect, type Route } from '@playwright/test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { launch } from '../../tools/local-journey/browser.ts'
import { Landing } from '../../web/ui/Landing.tsx'
import {
  controlledWorld,
  demoOrigin,
  explorerBase,
  faucetHash,
  feePins,
  migratedDatabase,
  p,
  poolBroker,
  serve,
} from './fixture.test-support.ts'

const landing = `<!doctype html><html lang="en"><meta charset="utf-8"><title>demoUSD</title>
${renderToStaticMarkup(
  createElement(Landing, { busy: false, supported: true, note: '', authenticate: () => {} }),
)}</html>`

const confirmPath = /^\/api\/demo\/top-ups\/[0-9a-f-]{36}\/confirm$/

/** One browser page whose requests to the demo origin reach `s`; nothing else is reachable. */
async function visit(t: TestContext, s: Awaited<ReturnType<typeof serve>>) {
  const browser = await launch('http://localhost:4173')
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const seen: string[] = []
  const problems: string[] = []
  const consoleErrors: { url: string; text: string }[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push({ url: m.location().url, text: m.text() })
  })
  page.on('pageerror', (e) => void problems.push(e.message))

  await page.route('**/*', async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())

    if (url.origin !== demoOrigin) return route.abort()

    seen.push(`${request.method()} ${url.pathname}`)

    if (url.pathname === '/') return route.fulfill({ body: landing, contentType: 'text/html' })

    if (url.pathname === '/admin/events')
      return route.fulfill({ body: 'retry: 600000\n\n', contentType: 'text/event-stream' })

    const posted = request.postDataBuffer()
    const response = await s.handle(
      new Request(url, {
        method: request.method(),
        headers: request.headers(),
        body: posted ? new Uint8Array(posted) : null,
      }),
    )
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  })
  return { page, seen, problems, consoleErrors }
}

test('an anonymous visitor reaches the admin dashboard and tops up issuer gas', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  world.seconds = Math.floor(Date.now() / 1000)
  const s = await serve(t, db, world, true)
  const { page, seen, problems, consoleErrors } = await visit(t, s)
  const rows = async () =>
    (
      await db.transaction((tx) =>
        tx.query(`SELECT id::text, target, state, confirmed_at, reference FROM demo_top_ups
          ORDER BY id`),
      )
    ).rows
  const writes = () => seen.filter((line) => line.startsWith('POST ')).length

  // The one landing link opens the dashboard without a credential prompt.
  await page.goto(demoOrigin + '/')
  const cta = page.getByRole('link', { name: 'Operator sign in', exact: true })
  await expect(cta).toHaveCount(1)
  await expect(cta).toHaveAttribute('href', '/admin')
  await expect(page.locator('a[href="/operator"]')).toHaveCount(0)
  await cta.click()
  await page.waitForURL(demoOrigin + '/admin')

  // The whole dashboard, anonymous: balances, drill-down tabs and top-ups; nothing to sign in to.
  await expect(page.locator('.sidebar .brand')).toContainText('Admin dashboard')
  await expect(page.locator('.sidebar').getByText(/Operator sign in|Read-only/)).toHaveCount(0)
  await expect(page.locator('form')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Holders' }).click()
  await expect(page.locator('#holders')).toBeVisible()
  await page.getByRole('tab', { name: 'Top ups' }).click()
  const issuer = page.getByRole('button', { name: 'Top up Issuer gas' })
  await expect(issuer).toBeVisible()

  // Without a pool broker on this deployment the pool is listed, never offered.
  const pool = page.locator('#top-up-targets li[data-target="pool"]')
  await expect(pool).toContainText('Not configured on this deployment')
  await expect(pool.getByRole('button')).toHaveCount(0)

  // Proposal: the review shows the fixed issuer wallet and the faucet grant.
  await issuer.click()
  const review = page.locator('#top-up-terms')
  await expect(review).toContainText(p.issuer)
  await expect(review).toContainText(`Faucet grant of ${p.feeSymbol}`)
  const proposed = await rows()
  assert.deepEqual(
    proposed.map((row) => [row.target, row.state]),
    [['issuer', 'proposed']],
  )

  // Confirm once: one faucet request, submitted with its transaction.
  const [confirmed] = await Promise.all([
    page.waitForResponse((r) => confirmPath.test(new URL(r.url()).pathname)),
    page.getByRole('button', { name: 'Confirm top-up' }).click(),
  ])
  assert.equal(confirmed.status(), 200)
  const message = page.locator('#top-up-message')
  await expect(message).toHaveAttribute('data-state', 'submitted')
  const hash = faucetHash(1)
  await expect(message.getByRole('link')).toHaveAttribute('href', `${explorerBase}/tx/${hash}`)
  assert.deepEqual(world.faucet, [p.issuer])

  // The page's own status reads observe the original receipt to finality; nothing repeats.
  world.included = true
  await expect(message).toHaveAttribute('data-state', 'settled', { timeout: 15_000 })
  await expect(message).toContainText('Issuer gas: Done.')
  await expect(message.getByRole('link')).toHaveAttribute('href', `${explorerBase}/tx/${hash}`)
  const settled = await rows()
  assert.equal(settled.length, 1)
  assert.equal(settled[0]!.state, 'settled')
  assert.deepEqual(JSON.parse(settled[0]!.reference), { hashes: [hash] })
  assert.deepEqual(world.faucet, [p.issuer])

  // Inside the cooldown the shared limit answers exactly 429, and the page says why.
  await issuer.click()
  const [limited] = await Promise.all([
    page.waitForResponse((r) => {
      const url = new URL(r.url())
      return (
        url.origin === demoOrigin &&
        r.request().method() === 'POST' &&
        confirmPath.test(url.pathname)
      )
    }),
    page.getByRole('button', { name: 'Confirm top-up' }).click(),
  ])
  assert.equal(limited.status(), 429)
  await expect(message).toHaveText(/just topped up/)
  assert.deepEqual(world.faucet, [p.issuer])

  // A cancelled review sends nothing and writes nothing.
  await page.getByRole('button', { name: 'Top up Sponsor float' }).click()
  await expect(review).toContainText(p.sponsor)
  const beforeCancel = { rows: await rows(), writes: writes() }
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(message).toHaveText('Top-up cancelled. Nothing was sent.')
  await expect(page.locator('#top-up-review')).toBeHidden()
  assert.deepEqual({ rows: await rows(), writes: writes() }, beforeCancel)
  assert.equal(beforeCancel.rows.filter((row) => row.confirmed_at !== null).length, 1)
  const deposits = await db.transaction((tx) =>
    tx.query(`SELECT 1 FROM operations WHERE kind = 'corporate_deposit'`),
  )
  assert.equal(deposits.rows.length, 0)
  assert.equal(world.deposits, 0)

  // Recent top-ups list the settled grant with its transaction.
  await expect(page.locator('#top-up-recent [data-state="settled"]')).toHaveCount(1)
  assert.deepEqual(
    seen.filter((line) => /\/operator|\/api\/admin|\/api\/operator/.test(line)),
    [],
  )
  const beforeExit = writes()
  await page.getByRole('link', { name: 'Sign out', exact: true }).click()
  await expect(cta).toBeVisible()
  await expect(page).toHaveURL(demoOrigin + '/')
  assert.equal(writes(), beforeExit)
  assert.deepEqual(consoleErrors, [
    {
      url: limited.url(),
      text:
        'Failed to load resource: the server responded with a status of 429 ' +
        '(Too Many Requests)',
    },
  ])
  assert.deepEqual(problems, [])

  // Typed by hand, the operator sign-in page and its assets do not exist on the demo.
  for (const path of ['/operator', '/operator/page.css', '/operator/sign-in.js'])
    assert.equal((await page.goto(demoOrigin + path))?.status(), 404, path)
})

test('a visitor funds the Fee AMM pool to its final receipt; refusal and loss show', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  world.seconds = Math.floor(Date.now() / 1000)
  const pool = await poolBroker(t, db, world)
  const s = await serve(t, db, world, true, pool.port)
  const { page, problems, consoleErrors } = await visit(t, s)
  const poolRows = async () =>
    (
      await db.transaction((tx) =>
        tx.query<{ id: string; state: string; reference: string | null }>(
          `SELECT id::text, state, reference FROM demo_top_ups WHERE target = 'pool'
          ORDER BY confirmed_at`,
        ),
      )
    ).rows
  const funds = () => pool.received.filter((r) => r.action === 'fund').map((r) => r.requestId)
  const message = page.locator('#top-up-message')
  const button = page.getByRole('button', { name: 'Top up Fee AMM pool' })
  const confirm = async () => {
    const [response] = await Promise.all([
      page.waitForResponse((r) => confirmPath.test(new URL(r.url()).pathname)),
      page.getByRole('button', { name: 'Confirm top-up' }).click(),
    ])
    assert.equal(response.status(), 200)
  }

  await page.goto(demoOrigin + '/admin')
  await page.getByRole('tab', { name: 'Top ups' }).click()

  // The pinned broker is reachable, so the pool is offered; the review shows its fixed terms.
  await button.click()
  const review = page.locator('#top-up-terms')
  await expect(review).toContainText(feePins.poolId)
  await expect(review).toContainText(`0.10 ${p.feeSymbol}`)
  await expect(review).toContainText('fee amm mint')
  assert.deepEqual(pool.received, [], 'reviewing invokes nothing')

  // Confirm once: the broker signs and sends one mint; the page links its transaction.
  await confirm()
  await expect(message).toHaveAttribute('data-state', 'submitted')
  const [first] = await poolRows()
  const hash = (await pool.record(first!.id))!.hash!
  await expect(message.getByRole('link')).toHaveAttribute('href', `${explorerBase}/tx/${hash}`)

  // The page's own status reads ask the broker about this ID until the receipt is final.
  pool.chain.mine()
  pool.chain.advance(1)
  await expect(message).toHaveAttribute('data-state', 'settled', { timeout: 15_000 })
  await expect(message).toContainText('Fee AMM pool: Done.')
  await expect(message.getByRole('link')).toHaveAttribute('href', `${explorerBase}/tx/${hash}`)
  assert.equal((await pool.record(first!.id))!.stage, 'final')
  assert.equal(pool.chain.world.included.get(hash)!.status, 'success')
  assert.deepEqual(JSON.parse((await poolRows())[0]!.reference!), { pool: 'final', hashes: [hash] })
  assert.deepEqual(funds(), [first!.id])

  // A broker refusal: nothing signed, the page says why and links nothing.
  world.seconds += 61
  pool.chain.advance(61)
  pool.chain.world.tip = 6_000_000_000n
  await button.click()
  await confirm()
  await expect(message).toHaveAttribute('data-state', 'failed')
  await expect(message).toContainText('Fee AMM pool: Failed. Network fees are above the cap.')
  await expect(message.getByRole('link')).toHaveCount(0)
  pool.chain.world.tip = 1_000_000_000n
  assert.equal(pool.chain.world.signatures, 1)

  // A lost broker answer: the page shows the request still sending, and its status reads find
  // the broker's own outcome; the request is never funded twice.
  pool.faults.loseNextReply = true
  await button.click()
  await confirm()
  await expect(message).toHaveAttribute('data-state', 'executing')
  await expect(message).toHaveAttribute('data-state', 'submitted', { timeout: 15_000 })
  pool.chain.mine()
  pool.chain.advance(1)
  await expect(message).toHaveAttribute('data-state', 'settled', { timeout: 15_000 })
  const rows = await poolRows()
  assert.deepEqual(
    rows.map((row) => row.state),
    ['settled', 'failed', 'settled'],
  )
  assert.deepEqual(funds(), [rows[0]!.id, rows[1]!.id, rows[2]!.id])
  assert.equal(pool.chain.world.signatures, 2)
  assert.equal(pool.chain.world.included.size, 2)
  await expect(page.locator('#top-up-recent [data-state="settled"]')).toHaveCount(2)
  await expect(page.locator('#top-up-recent [data-state="failed"]')).toHaveCount(1)
  assert.deepEqual(consoleErrors, [])
  assert.deepEqual(problems, [])
})
