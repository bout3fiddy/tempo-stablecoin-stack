import assert from 'node:assert/strict'
import type { CDPSession, Page } from '@playwright/test'
import type { Fixture } from '../recovery-promotion-service/fixture.ts'
import { intentFormatVersion } from '../../shared/protocol/intent.ts'
import type { paymentService } from './payment-service.ts'
import { origin, site } from './site.ts'

type Wallet = Awaited<ReturnType<typeof paymentService>>

export async function walletSite(page: Page, service: Wallet) {
  await site(page, service.pin)
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    assert.equal(url.origin, origin)

    // Browser-facing TLS origin, unmodified cookie and payload. No session or payment mocks.
    const response = await route.fetch({
      url: `http://127.0.0.1:${service.port}${url.pathname}${url.search}`,
      headers: { ...(await req.allHeaders()), host: 'localhost' },
      maxRedirects: 0,
    })
    await route.fulfill({ response })
  })
}

export async function walletPayment(
  page: Page,
  f: Fixture,
  service: Wallet,
  cdp: CDPSession,
  authenticatorId: string,
  phase: 'limited' | 'promoted',
) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const count = async () =>
    (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials[0]!.signCount
  const clock = new Date(Number(f.chain.state.time) * 1000)
  await page.clock.setFixedTime(clock)
  await page.goto(origin + '/send')
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/api/identity/session') && r.request().method() === 'POST',
    ),
    button('Sign in with passkey').click(),
  ])
  assert.equal(response.status(), 200)
  const identity = await response.json()
  assert.equal(identity.credentialId, f.b.key.id)
  assert.equal(identity.wallet, f.op.wallet)
  assert.equal(identity.signing.phase, phase)
  assert.equal(identity.signing.signer.toLowerCase(), f.b.key.address)

  // Wait for the verified login assertion to be pinned locally before exercising restoration.
  await page.locator('#amount').waitFor()
  await page.reload()

  // Restoration settles only when the wallet view returns: until then the in-flight session
  // read re-pins the local binding (remember) after any storage change made here. Clearing it
  // earlier raced that write (PROMOTION_UI_SEED=107352504862025 replays the slow read).
  await page.locator('#amount').waitFor()
  const before = await count()

  if (phase === 'limited') {
    assert.equal(identity.signing.remainingUnits, '1')
    assert.equal(identity.signing.capUnits, String(f.settings.capUnits))

    // A real cookie without the bound credential is not permission to enter the payment UI.
    const binding = 'demousd:last-passkey:v1'
    const saved = await page.evaluate((key) => {
      const value = localStorage.getItem(key)
      localStorage.removeItem(key)
      return value
    }, binding)
    assert.ok(saved)
    await page.reload()
    await button('Sign in with passkey').waitFor()
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), binding), null)
    assert.equal(await count(), before)
    await page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [binding, saved])
    await page.goto(origin + '/redeem')
    await page.getByText('Only sponsored sends are available during recovery.').waitFor()
    assert.ok(await button('Prepare for review').isDisabled())
    await page.goto(origin + '/send')
    await page.locator('#amount').fill('0.000002')
    await button('Prepare for review').click()
    await page
      .getByText('Only sponsored transfers within your remaining recovery allowance are available.')
      .waitFor()
    assert.equal(await count(), before)
  }

  await page.locator('#amount').fill('0.000001')
  await page.getByLabel('Recipient address').fill(service.recipient)
  const [prepared] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/api/transfers') && r.request().method() === 'POST',
    ),
    button('Prepare for review').click(),
  ])
  assert.equal(prepared.status(), 200)
  const op = await prepared.json()
  assert.equal(op.quote.formatVersion, intentFormatVersion)
  assert.equal(op.quote.signing.version, 1)
  assert.equal(op.quote.signing.phase, phase)
  assert.equal(op.quote.from, identity.wallet)
  await page.getByRole('region', { name: 'Payment review' }).waitFor()
  const [handoff] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith(`/operations/${op.id}/signature`)),
    button('Sign with passkey').click(),
  ])
  assert.equal(handoff.status(), 200)
  assert.equal(await count(), before + 1)
  const final = await service.reconcile(op.id, phase)
  const [receipt] = await Promise.all([
    page.waitForResponse(
      async (r) =>
        r.url().endsWith(`/operations/${op.id}`) &&
        r.ok() &&
        (await r.json()).state === 'finalized',
    ),
    page.reload(),
  ])
  const dto = await receipt.json()
  assert.equal(dto.owner, identity.wallet)
  assert.equal(dto.receipt.hash, final.hash)
  assert.equal(dto.receipt.blockHash, final.blockHash)
  assert.equal(dto.receipt.block, final.block)
  assert.equal(dto.receipt.units, '1')
  assert.equal(dto.receipt.feeUnits, '1')
  assert.equal(dto.receipt.payer.toLowerCase(), service.pin.sponsor.toLowerCase())
  assert.equal(dto.receipt.delivery.actualAddress, service.recipient)
  const explorer = page.getByRole('link', { name: 'View on Tempo Explorer', exact: true })
  await explorer.waitFor()
  assert.equal(await explorer.getAttribute('href'), `${service.pin.explorer}/tx/${final.hash}`)
  await button('Dismiss receipt').click()
  await page.locator('#amount').waitFor()
}
