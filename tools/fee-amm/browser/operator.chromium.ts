import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parentPort } from 'node:worker_threads'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { chromium, expect, type Page } from '@playwright/test'
import { keccak256, type Hex } from 'viem'
import { sign } from '../../../chain/fee-amm/fixture.test-support.ts'
import { testDatabase } from '../../../db/test-database.ts'
import { initialize, Journal } from '../../../server/admin/amm-journal.ts'
import { verifyInstruction, type Kind } from '../../../server/admin/amm-policy.ts'
import { adminRoutes } from '../../../server/admin/routes.ts'
import { treasuryRoutes } from '../../../server/admin/treasury.ts'
import { createAdmin } from '../../../server/identity/admin.ts'
import { checkBrowserEnvironment } from '../../local-journey/safety.ts'
import { pin, syntheticRpc } from './rpc.ts'
import { system } from '../../../shared/runtime/index.ts'

const api = '/api/admin/fee-amm'
type Rpc = ReturnType<typeof syntheticRpc>
const el = (page: Page, id: string) => page.locator('#amm-' + id)

// Same cookie jar as Chromium. Only negative and duplicate requests use this port; the original
// login, preview, instruction download, file import, submit and refresh use shipped controls.
function requests(page: Page) {
  const origin = new URL(page.url()).origin
  return async (path: string, data: object, status: number, source = origin) => {
    const response = await page.request.post(origin + api + path, {
      data,
      headers: { Origin: source },
      maxRedirects: 0,
      timeout: 5000,
    })

    try {
      assert.equal(response.status(), status, `${path} response`)
      return await response.json()
    } finally {
      await response.dispose()
    }
  }
}

async function authenticate(page: Page, origin: string, credential: string) {
  assert.equal((await page.goto(origin + '/admin'))?.status(), 401)
  assert.equal((await page.goto(origin + '/admin/treasury'))?.status(), 401)
  await requests(page)('/preview', { id: randomUUID(), amount: '0.01', kind: 'mint' }, 401)
  await page.goto(origin + '/operator')
  await page.getByLabel('Operator credential').fill(credential)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL(origin + '/admin')
  await expect(page.getByRole('button', { name: 'Sign out operator' })).toBeVisible()

  // Treasury operations are parked outside the console; this harness mounts them (as a restore
  // would) and drives their own page.
  await page.goto(origin + '/admin/treasury')
  await expect(page).toHaveURL(origin + '/admin/treasury')
  const admin = (await page.context().cookies()).find((c) => c.name === '__Host-demousd-admin')
  assert.ok(admin?.httpOnly && admin.secure && admin.sameSite === 'Strict')
  await requests(page)(
    '/preview',
    { id: randomUUID(), amount: '0.01', kind: 'mint' },
    403,
    'https://elsewhere.invalid',
  )
}

async function instruction(page: Page, kind: Kind) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    el(page, 'download').click(),
  ])
  const stream = await download.createReadStream()
  let text = ''

  for await (const part of stream) {
    text += part.toString()
    assert.ok(text.length <= 8192)
  }

  await download.delete()
  const digest = createHash('sha256').update(text).digest('hex')
  await expect(el(page, 'review')).toContainText('Compare offline SHA-256: ' + digest)
  const doc = JSON.parse(text)
  assert.equal(doc.intent.kind, kind)
  assert.equal(doc.intent.amountUnits, '10000')
  assert.equal(download.suggestedFilename(), `fee-amm-${doc.intent.id}.json`)
  const tx = verifyInstruction(pin, doc, Date.now() / 1000)
  return { id: String(doc.intent.id), bytes: sign(tx), conflict: sign(tx, undefined, true) }
}

async function confirm(page: Page, rpc: Rpc, journal: Journal, kind: Kind) {
  const mint = kind === 'mint',
    before = rpc.observed(),
    post = requests(page)
  const review = el(page, 'review'),
    submit = el(page, 'submit')
  await el(page, 'kind').selectOption(kind)
  await el(page, 'amount').fill('0.01')
  await el(page, 'preview').click()
  await expect(review).toContainText(
    mint
      ? 'treasury receives 5000 LP shares'
      : 'spend 0.009990 validator token; treasury receives 0.010000 demousd',
  )
  await expect(submit).toBeDisabled()
  const { id, bytes, conflict } = await instruction(page, kind)
  const terms = { id, kind, amount: '0.01' }
  assert.equal((await post('/preview', terms, 200)).intent.id, id)
  await post('/preview', { ...terms, amount: '0.02' }, 409)
  await post('/preview', { ...terms, id: randomUUID() }, 409)
  await post(`/${id}/retry`, {}, 409)

  const upload = () =>
    el(page, 'file').setInputFiles({
      name: 'signed.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(bytes),
    })
  await upload()
  await expect(submit).toBeEnabled()
  await post(`/${id}/submit`, { bytes }, 403, 'https://elsewhere.invalid')
  assert.equal(journal.find(id)?.hash, null)
  assert.deepEqual(rpc.observed(), before, 'Preview/download/import must not submit')

  if (mint) {
    rpc.faults.wrongRoute = true
    await submit.click()
    await expect(el(page, 'message')).toContainText('Fee route unavailable')
    assert.deepEqual(rpc.observed(), before)
    assert.equal(journal.find(id)?.state, 'preview')
    rpc.faults.wrongRoute = false

    // The download link is already visible after refusal. Wait for this refresh's last GET.
    await Promise.all([
      page.waitForResponse((r) => r.url() === new URL(api + '/pool', page.url()).href && r.ok()),
      el(page, 'refresh').click(),
    ])
    await upload()
  }

  await submit.click()
  await expect(review).toContainText(`${kind} · pending · ${id}`)
  return { id, bytes, conflict, before }
}

async function runOperation(page: Page, rpc: Rpc, journal: Journal, kind: Kind) {
  const { id, bytes, conflict, before } = await confirm(page, rpc, journal, kind)
  const mint = kind === 'mint',
    post = requests(page)
  const hash = keccak256(bytes),
    included = rpc.observed()
  assert.equal(journal.find(id)?.hash, hash)
  assert.deepEqual(included, {
    user: before.user - (mint ? 0n : 10_000n),
    validator: before.validator + (mint ? 10_000n : 9_990n),
    shares: before.shares + (mint ? 5_000n : 0n),
    supply: before.supply + (mint ? 5_000n : 0n),
    treasuryUser: before.treasuryUser + (mint ? 0n : 10_000n),
    treasuryValidator: before.treasuryValidator - (mint ? 10_001n : 9_991n),
    nonce: before.nonce + 1,
    sends: before.sends + 1,
  })
  await post(`/${id}/submit`, { bytes: conflict }, 409)
  await el(page, 'retry').click()
  await expect(el(page, 'retry')).toBeEnabled()
  assert.equal(journal.find(id)?.state, 'pending')
  assert.deepEqual(rpc.observed(), included, 'Retry known pending hash must not send')

  await verifyReceipt(page, journal, kind, id, hash, rpc.finalize())
  const proof = journal.find(id)?.proof

  for (const replay of [
    await post(`/${id}/submit`, { bytes }, 200),
    await post(`/${id}/retry`, {}, 200),
  ]) {
    assert.equal(replay.hash, hash)
    assert.deepEqual(replay.proof, proof)
  }

  await post(`/${id}/submit`, { bytes: conflict }, 409)
  assert.deepEqual(rpc.observed(), included, 'Reload, terminal replay and refusal must not send')
}

async function verifyReceipt(
  page: Page,
  journal: Journal,
  kind: Kind,
  id: string,
  hash: Hex,
  height: bigint,
) {
  const mint = kind === 'mint',
    review = el(page, 'review'),
    pool = el(page, 'pool')
  await el(page, 'refresh').click()
  await expect(review).toContainText(`${kind} · finalized · ${id}`)
  await page.reload()
  const reserves = mint
    ? '0.020000 demousd / 5.010000 validator'
    : '0.010000 demousd / 5.019990 validator'
  await expect(review).toContainText(`${kind} · finalized · ${id}`)
  await expect(review).toContainText(`Receipt-block reserves ${reserves}; treasury LP 14000/15000`)
  await expect(review).toContainText(`Finalized evidence at block ${height}`)
  await expect(review).toContainText('Actual fee 0.000001 validator')
  await expect(el(page, 'receipt')).toHaveAttribute('href', pin.explorerBase + '/tx/' + hash)
  await expect(pool).toContainText(`Finalized ${height}`)
  await expect(pool).toContainText(mint ? '5.010000 validator token' : '5.019990 validator token')
  await expect(pool).toContainText(mint ? 'Accumulated 0.020000' : 'Accumulated 0.010000')
  const proof = journal.find(id)?.proof
  assert.ok(proof?.state === 'finalized' && proof.previewMatch)
  assert.equal(proof.validatorSpendUnits, mint ? '10000' : '9990')
  assert.equal(proof.lpReceiveShares, mint ? '5000' : '0')
}

async function verifyOperatorFlows(
  page: Parameters<typeof authenticate>[0],
  origin: string,
  credential: string,
  rpc: ReturnType<typeof syntheticRpc>,
  openJournal: () => Journal,
) {
  const now = Date.now()
  await page.clock.install({ time: now - 60_000 })
  await page.clock.pauseAt(now)
  await authenticate(page, origin, credential)
  const pool = el(page, 'pool')
  const preview = el(page, 'preview')
  await expect(pool).toContainText(`Ordered route ${pin.token} → ${pin.validatorToken}`)
  await expect(pool).toContainText(`Finalized ${pin.anchor + 1n}`)
  await expect(pool).toContainText('Read only:')
  await expect(preview).toBeDisabled()
  await requests(page)('/preview', { id: randomUUID(), kind: 'mint', amount: '0.01' }, 409)
  const journal = openJournal()
  rpc.faults.stale = true
  await el(page, 'refresh').click()
  await expect(pool).toContainText('Stale or unavailable')
  await expect(preview).toBeDisabled()
  await requests(page)('/preview', { id: randomUUID(), kind: 'mint', amount: '0.01' }, 503)
  assert.equal(journal.find(), null)
  assert.equal(rpc.observed().sends, 0)
  rpc.faults.stale = false
  await el(page, 'refresh').click()
  await expect(preview).toBeEnabled()
  await runOperation(page, rpc, journal, 'mint')
  await runOperation(page, rpc, journal, 'rebalance')
  await page.goto(origin + '/admin')
  await page.getByRole('button', { name: 'Sign out operator' }).click()
  await page.waitForURL(origin + '/operator')
  assert.equal((await page.goto(origin + api + '/latest'))?.status(), 401)
}

function mountOperatorApp(
  operator: ReturnType<typeof createAdmin>,
  rpc: ReturnType<typeof syntheticRpc>,
  journal: Journal | null,
) {
  return new Hono()
    .route(
      '/',
      adminRoutes(
        operator,
        async () => ({
          state: 'chain unavailable',
          pin: { number: String(pin.anchor), hash: pin.anchorHash },
        }),
        system.scheduler,
        rpc.operations(journal),
      ),
    )
    .route('/', treasuryRoutes(operator, rpc.operations(journal)))
}

async function exercise() {
  assert.ok(parentPort, 'Run via the browser supervisor')
  checkBrowserEnvironment(process.env)
  assert.ok(!process.env.DATABASE_URL, 'Unset DATABASE_URL: only in-memory PGlite is permitted')
  const rpc = syntheticRpc()
  const credential = randomBytes(32).toString('hex')
  let app: Hono | undefined
  const server = createServer(
    getRequestListener((req) => app?.fetch(req) ?? new Response(null, { status: 503 })),
  )
  let journal = null as Journal | null
  let dir: string | undefined
  let close: (() => Promise<void>) | undefined

  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    assert.ok(addr)
    assert.ok(typeof addr !== 'string')
    assert.equal(addr.address, '127.0.0.1')
    const origin = `http://localhost:${addr.port}`
    const endpoint = once(parentPort, 'message')
    parentPort.postMessage(origin)
    const database = await testDatabase()
    close = database.close
    const operator = createAdmin({ db: database.db, origin, credential, runtime: system })
    app = mountOperatorApp(operator, rpc, journal)
    const [url] = await endpoint
    const browser = await chromium.connect(url, { timeout: 20_000 })

    try {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      context.setDefaultTimeout(6000)
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      )
      const page = await context.newPage()
      await verifyOperatorFlows(page, origin, credential, rpc, () => {
        dir = realpathSync(mkdtempSync(join(tmpdir(), 'amm-browser-')))
        initialize(dir)
        journal = new Journal(dir)
        app = mountOperatorApp(operator, rpc, journal)
        return journal
      })
    } finally {
      await browser.close()
    }
  } finally {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await stopped
    journal?.close()

    if (dir) rmSync(dir, { recursive: true, force: true })

    await close?.()
  }
}

await exercise()
parentPort!.postMessage('passed')
