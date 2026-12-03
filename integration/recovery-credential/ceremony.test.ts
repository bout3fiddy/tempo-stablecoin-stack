import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { chromium, type Page } from '@playwright/test'
import {
  InvalidRecoveryProof,
  recoveryKey,
  type RecoveryOperation,
} from '../../server/recovery-credential/index.ts'
import {
  recoveryTimeoutMs,
  type RecoveryKey,
  type RecoveryRequest,
  type VerifiedRecoveryCredential,
} from '../../shared/protocol/recovery-credential.ts'
import { authenticator, headers, origin, serveBrowser, service } from './site.ts'
import type {} from './browser.tsx'

// Playwright serves the RP's HTTPS document locally. The browser never visits the live site.
// The driver uses WebAuthn, not a software signer. Test the display only after real verification.
async function visibleStep(page: Page, api: ReturnType<typeof service>, op: RecoveryOperation) {
  const request = await api.begin(headers, op)
  let verified: VerifiedRecoveryCredential | undefined
  await page.route(
    '**/finish',
    async (route) => {
      const post = route.request()
      const received = new Headers(await post.allHeaders())
      received.set('Host', new URL(post.url()).host)

      try {
        verified = await api.finish(received, op, post.postData() ?? '')
        await route.fulfill({ status: 204 })
      } catch {
        await route.fulfill({ status: 403 })
      }
    },
    { times: 1 },
  )
  await page.evaluate((request) => window.recoveryDriver.show(request), request)
  const button = page.getByRole('button', { name: /^(Add|Create|Confirm)/ })
  await button.click()
  const status = op.kind === 'register' ? 'Credential created.' : 'Credential verified.'
  await page.getByRole('status').filter({ hasText: status }).waitFor({ timeout: 10_000 })
  assert.ok(verified)
  assert.equal(verified.kind, op.kind === 'register' ? 'registered' : 'possession-verified')
  assert.equal(verified.role, op.role)
  assert.equal(verified.wallet, op.wallet)
  return verified.credential
}

function perform(page: Page, request: RecoveryRequest) {
  return page.evaluate((request) => window.recoveryDriver.perform(request), request)
}

test(
  'external backup and replacement passkey from Chromium to recovery verifier',
  { timeout: 100_000 },
  async (t) => {
    const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })
    t.after(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    await serveBrowser(page)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    const platform = await authenticator(cdp, 'internal')
    const daily = await page.evaluate(() => window.recoveryDriver.daily())
    const A = recoveryKey(daily.id, daily.publicKey, daily.rpId, 0)
    assert.equal(A.address, daily.address.toLowerCase())
    const keys: { A: RecoveryKey; H: RecoveryKey | null; B: RecoveryKey | null } = {
      A,
      H: null,
      B: null,
    }
    const context = {
      operationId: 'recovery-1',
      wallet: A.address,
      intent: 'replace-daily-root',
      configCommitment: `0x${'ab'.repeat(32)}`,
    }
    let step = 0

    function next(
      action: { kind: 'register'; role: 'H' | 'B' } | { kind: 'possess'; role: 'A' | 'H' | 'B' },
    ): RecoveryOperation {
      return { ...context, ...action, keys: { ...keys }, replayContext: String(++step) }
    }

    const api = service()
    await visibleStep(page, api, next({ kind: 'possess', role: 'A' }))
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: platform })
    const usb = await authenticator(cdp, 'usb')
    keys.H = await visibleStep(page, api, next({ kind: 'register', role: 'H' }))
    keys.H = await visibleStep(page, api, next({ kind: 'possess', role: 'H' }))
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: usb })
    await authenticator(cdp, 'internal')
    keys.B = await visibleStep(page, api, next({ kind: 'register', role: 'B' }))

    // Expire a genuine browser assertion in verification. Do not retry the uncertain submission;
    // the next authorized step must mint a new challenge before the UI can succeed.
    const stale = next({ kind: 'possess', role: 'B' })
    const staleRequest = await api.begin(headers, stale)
    api.advanceDuringVerification(recoveryTimeoutMs)
    await page.route(
      '**/finish',
      async (route) => {
        await assert.rejects(
          api.finish(headers, stale, route.request().postData() ?? ''),
          InvalidRecoveryProof,
        )
        await route.fulfill({ status: 403 })
      },
      { times: 1 },
    )
    await page.evaluate((request) => window.recoveryDriver.show(request), staleRequest)
    const verify = page.getByRole('button', { name: 'Confirm with new passkey' })
    await verify.click()
    await page.getByRole('status').filter({ hasText: 'Reopen recovery' }).waitFor()
    assert.ok(await verify.isDisabled())
    api.advanceDuringVerification(0)
    keys.B = await visibleStep(page, api, next({ kind: 'possess', role: 'B' }))

    for (const field of ['id', 'publicKey', 'address'] as const) {
      assert.equal(new Set([A[field], keys.H[field], keys.B[field]]).size, 3)
    }

    async function wrongKey() {
      const op = next({ kind: 'possess', role: 'H' })
      const request = await api.begin(headers, op)
      assert.ok(request.kind === 'possess')
      request.role = 'B'
      request.options.allowCredentials = [{ id: keys.B!.id, type: 'public-key' }]
      const proof = JSON.parse(await perform(page, request))
      proof.id = proof.rawId = keys.H!.id
      proof.authenticatorAttachment = 'cross-platform'
      await assert.rejects(api.finish(headers, op, JSON.stringify(proof)), InvalidRecoveryProof)
    }

    async function staleContext() {
      for (const change of [
        { role: 'H' as const },
        { intent: 'remove-backup' },
        { configCommitment: `0x${'cd'.repeat(32)}` },
      ]) {
        const op = next({ kind: 'possess', role: 'B' })
        const proof = await perform(page, await api.begin(headers, op))
        await assert.rejects(api.finish(headers, { ...op, ...change }, proof), InvalidRecoveryProof)
      }
    }

    async function wrongOrigin() {
      const op = next({ kind: 'possess', role: 'B' })
      const request = await api.begin(headers, op)
      assert.ok(request.kind === 'possess')
      await page.goto('https://other.demousd.example')
      const proof = await page.evaluate(async (options) => {
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options)
        const response = await navigator.credentials.get({ publicKey })

        if (!(response instanceof PublicKeyCredential)) throw Error('No assertion')

        return JSON.stringify(response.toJSON())
      }, request.options)
      await assert.rejects(api.finish(headers, op, proof), InvalidRecoveryProof)
      await page.goto(origin)
      const wrongHost = new Headers(headers)
      wrongHost.set('Host', 'other.demousd.example')
      await assert.rejects(
        api.begin(wrongHost, next({ kind: 'possess', role: 'B' })),
        InvalidRecoveryProof,
      )
    }

    async function expiryRace() {
      for (const elapsedMs of [recoveryTimeoutMs - 1, recoveryTimeoutMs, recoveryTimeoutMs + 1]) {
        const op = next({ kind: 'possess', role: 'B' })
        const request = await api.begin(headers, op)
        const proof = await perform(page, request)
        api.advanceDuringVerification(elapsedMs)
        const attempts = await Promise.allSettled([
          api.finish(headers, op, proof),
          api.finish(headers, op, proof),
        ])
        const successes = attempts.filter((result) => result.status === 'fulfilled')
        assert.equal(successes.length, Number(elapsedMs < recoveryTimeoutMs))

        // Asking again mints a new challenge; the proof of the earlier one stays spent.
        await api.begin(headers, op)
        await assert.rejects(api.finish(headers, op, proof), InvalidRecoveryProof)
      }

      api.advanceDuringVerification(0)
    }

    const scenarios = [wrongKey, staleContext, wrongOrigin, expiryRace]
    const order = fc.shuffledSubarray(scenarios, { minLength: 4, maxLength: 4 })
    await fc.assert(
      fc.asyncProperty(order, async (schedule) => {
        for (const scenario of schedule) await scenario()
      }),
      { seed: 74681, numRuns: 2, endOnFailure: true },
    )
  },
)
