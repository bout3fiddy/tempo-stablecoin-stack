import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import type { TestContext } from 'node:test'
import { chromium, type CDPSession } from '@playwright/test'
import { hexToBytes, zeroHash } from 'viem'
import { testDatabase } from '../../db/test-database.ts'
import { system } from '../../shared/runtime/index.ts'
import { parseSeed, Random } from '../../sim/random.ts'
import { authenticator } from '../recovery-credential/site.ts'
import type { Fixture } from '../recovery-promotion-service/fixture.ts'
import { paymentService } from './payment-service.ts'
import { walletPayment, walletSite } from './payment-journey.ts'
import { promotionService } from './promotion-service.ts'
import { audit, onlyOpenRequest, origin, phonePage, reopen, site } from './site.ts'

// Load only disposable fixture credentials into independent Chromium authenticators. All
// promotion assertions come from navigator.credentials.get, never from the fixture's signer.
async function attach(
  cdp: CDPSession,
  transport: 'internal' | 'usb',
  seed: bigint,
  key: Fixture['b']['key'],
  resident = false,
) {
  const bytes = Buffer.from(hexToBytes(key.publicKey))
  const privateKey = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: bytes.subarray(0, 32).toString('base64url'),
      y: bytes.subarray(32).toString('base64url'),
      d: Buffer.from(new Random(seed).bytes(32)).toString('base64url'),
    },
  })
  const authenticatorId = await authenticator(cdp, transport)
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: {
      credentialId: Buffer.from(key.id, 'base64url').toString('base64'),
      rpId: 'localhost',
      isResidentCredential: resident,
      ...(resident && { userHandle: Buffer.from(key.id, 'base64url').toString('base64') }),
      privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      signCount: 2,
    },
  })
  return authenticatorId
}

export async function promotionJourney(t: TestContext, schedule: 'expire' | 'finalize') {
  const url = URL.parse(process.env.DATABASE_URL ?? '')
  assert.ok(
    url &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      url.pathname === '/demousd_test',
  )
  const { db, close } = await testDatabase()
  t.after(close)
  const base = parseSeed(process.env.PROMOTION_UI_SEED ?? '0x' + system.entropy.uuid().slice(-12))
  const seed = base + (schedule === 'expire' ? 4n : 1n)
  t.diagnostic(`Replay ${schedule} on fresh databases: PROMOTION_UI_SEED=${base}`)
  const w = await promotionService(db, seed)
  t.after(w.close)
  const { f, operation } = w
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })
  t.after(() => browser.close())
  const page = await phonePage(browser, 720)
  await site(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const press = (name: string) => page.getByRole('button', { name, exact: true }).press('Enter')
  const seen = (text: string) => page.getByText(text, { exact: true }).waitFor()
  const confirmed = 'Replacement passkey confirmed. Now approve with your backup key.'
  const pending = 'Submitted, not final yet. Check again in a minute. Do not approve again.'
  let corrupt = false
  let opens = 0
  let approvals = 0
  await page.route('**/api/recovery/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    assert.equal(req.method(), 'POST')
    assert.equal(req.headers().origin, origin)
    assert.ok(!(await req.allHeaders()).cookie)

    if (path.endsWith('/promotion-open')) opens++

    if (path.endsWith('/promotion-approve')) approvals++

    const response = await route.fetch({
      url: `http://127.0.0.1:${w.port}${path}`,
      maxRedirects: 0,
      headers: { host: 'localhost', origin, 'content-type': 'application/json' },
    })

    if (corrupt && path.endsWith('/promotion-open') && response.ok()) {
      return route.fulfill({ response, json: { ...(await response.json()), possession: zeroHash } })
    }

    return route.fulfill({ response })
  })

  const resume = () => reopen(page, f.op.wallet, operation)

  async function time(seconds: bigint) {
    f.chain.state.time = seconds
    await page.clock.setFixedTime(new Date(Number(seconds) * 1000))
  }

  const eligible = BigInt(f.intent.window.validAfter)

  if (schedule === 'expire') {
    await time(eligible)
    await resume()
    await press('Check full access status')
    await press('Request full access')
    await attach(cdp, 'internal', seed + 2n, f.b.key)
    await press('Verify replacement passkey')
    await seen(confirmed)
    await time(BigInt(f.intent.window.validBefore))
    await resume()
    await press('Check full access status')
    await seen('That review timed out. Request full access again to review and approve both steps.')
    assert.equal(approvals, 0)
    assert.equal(opens, 1)
    assert.equal(await w.advance(), false)
    const result = await db.transaction((tx) => tx.query('SELECT id FROM recovery_promotions'))
    assert.deepEqual(result.rows, [])
    return
  }

  const service = await paymentService(db, f)
  t.after(service.close)
  const wallet = await browser.newPage()
  await walletSite(wallet, service)
  const walletCdp = await wallet.context().newCDPSession(wallet)
  await walletCdp.send('WebAuthn.enable')
  const daily = await attach(walletCdp, 'internal', seed + 2n, f.b.key, true)
  await time(f.intent.original.finalizedAt + 1n)
  await walletPayment(wallet, f, service, walletCdp, daily, 'limited')

  // Stop polling while the recovery service crosses the expiry and invalidates the session.
  await wallet.goto('about:blank')
  await time(f.intent.original.expiry - 1n)
  await resume()

  // While limited, the page says when to return instead of offering a disabled action.
  await page.getByText(/^Full access never happens automatically\./).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Request full access' }).count(), 0)
  assert.equal(opens, 0)
  await time(eligible - 1n)
  await press('Check status')
  await press('Check full access status')
  await seen('Ready when you are. Nothing has been requested yet.')
  await audit(page, '[data-testid="recovery-panel"]', 'full access offered')
  await press('Request full access')
  const refused =
    'No valid full access review. It opens only after limited access expires ' +
    'and the recovery wait ends. Nothing was signed.'
  await seen(refused)
  await time(eligible)
  assert.equal(await w.advance(), false)
  assert.equal(opens, 1)
  await press('Check full access status')
  corrupt = true
  await press('Request full access')
  await seen(refused)
  assert.equal(await page.getByRole('button', { name: 'Verify replacement passkey' }).count(), 0)
  corrupt = false
  await press('Check full access status')
  const card = page.getByRole('region', { name: 'Full access review' })
  const details = card.getByText('Transaction details', { exact: true })
  await details.press('Enter')
  await card.getByText(f.plan.digest, { exact: true }).waitFor()
  await card.getByText(f.plan.possession, { exact: true }).waitFor()
  await audit(page, '[data-testid="recovery-panel"]', 'full access review')
  const before = await card.innerText()
  await press('Decline')
  await seen('Declined. Nothing was sent.')
  assert.equal(approvals, 0)
  await press('Check full access status')
  await details.press('Enter')
  assert.equal(await card.innerText(), before)

  const b = await attach(cdp, 'internal', seed + 2n, f.b.key)
  await press('Verify replacement passkey')
  await seen(confirmed)
  assert.equal(await card.innerText(), before)
  assert.equal(approvals, 0)
  const counter = async (authenticatorId: string) =>
    (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials[0]?.signCount
  assert.equal(await counter(b), 3)
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: b })
  const h = await attach(cdp, 'usb', seed + 1n, f.h.key)
  await press('Approve with backup key')
  await seen(pending)
  assert.equal(await counter(h), 3)
  assert.equal(approvals, 1)
  assert.equal(await w.advance(), true)
  await resume()
  await press('Check full access status')
  await seen(pending)
  const rows = async () =>
    (await db.transaction((tx) => tx.query('SELECT id,transaction_hash FROM recovery_promotions')))
      .rows
  assert.deepEqual(await rows(), [])
  const hash = w.finalize()
  assert.equal(await w.advance(), true)
  await press('Check full access status')
  await seen('Done. Your replacement passkey now has full access to this wallet.')
  assert.deepEqual(await rows(), [{ id: f.b.key.id, transaction_hash: hash }])
  assert.equal(approvals, 1)
  await onlyOpenRequest(page, operation)
  await walletPayment(wallet, f, service, walletCdp, daily, 'promoted')
}
