// RECOVERY_DATABASE_URL=.../demousd_recovery; requires native PostgreSQL and Playwright Chromium.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createPublicKey } from 'node:crypto'
import { Account } from 'viem/tempo'
import { chromium, type Page } from '@playwright/test'
import { build } from 'vite'
import { bytesToHex, zeroHash, type Address } from 'viem'
import { verifiedUpdate } from '../../server/recovery-service/packet.ts'
import type { RecoveryRequest } from '../../shared/protocol/recovery-credential.ts'
import type {
  RecoveryReview,
  RecoveryRouteOutputs,
} from '../../shared/protocol/recovery-service.ts'
import { authenticator } from '../recovery-credential/site.ts'
import { world } from '../recovery-service/world.ts'
import type {} from './browser.ts'

type World = Awaited<ReturnType<typeof world>>
const origin = 'https://localhost'

async function site(page: Page, w: World) {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: 'integration/recovery-bridge/browser.ts', name: 'Bridge', formats: ['iife'] },
    },
  })
  const result = Array.isArray(bundle) ? bundle[0] : bundle
  assert.ok(result && 'output' in result)
  const script = result.output.find((file) => file.type === 'chunk' && file.isEntry)
  assert.ok(script && script.type === 'chunk')
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())

    if (url.origin !== origin) return route.abort()

    if (url.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<script src="/driver.js"></script>' })

    if (url.pathname === '/driver.js')
      return route.fulfill({ contentType: 'text/javascript', body: script.code })

    const match = /^\/api\/recovery\/([a-z-]+)$/.exec(url.pathname)
    assert.ok(match && req.method() === 'POST')
    const headers = await req.allHeaders()
    assert.equal(headers.origin, origin)
    const reply = await w.http(match[1]!, req.postDataJSON(), req.method(), headers.origin)
    return route.fulfill({ status: reply.code, json: reply.body })
  })
  await page.goto(origin)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const platform = await authenticator(cdp, 'internal')
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId: platform,
    credential: w.a.browserCredential(),
  })
  return async () => {
    const {
      credentials: [daily],
    } = await cdp.send('WebAuthn.getCredentials', {
      authenticatorId: platform,
    })
    assert.ok(daily)
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: platform })
    const usb = await authenticator(cdp, 'usb')
    return async () => {
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: usb })
      const restored = await authenticator(cdp, 'internal')
      await cdp.send('WebAuthn.addCredential', { authenticatorId: restored, credential: daily })
    }
  }
}

function post(page: Page, name: string, args: object, expected = 200) {
  return page.evaluate(
    async ({ name, args, expected }) => {
      const reply = await fetch('/api/recovery/' + name, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
      })

      if (reply.status !== expected) throw new Error(`Unexpected ${name} status: ${reply.status}`)

      return reply.json()
    },
    { name, args, expected },
  )
}

async function setup(page: Page, w: World) {
  const connectBackup = await site(page, w)
  const { operation } = await post(page, 'enroll', {
    bridge: w.bridge(),
    inbox: 'person@example.invalid',
  })
  const mail = w.state.mail
  assert.ok(mail?.purpose === 'verify-inbox')
  await post(page, 'verify-inbox', { id: mail.id, token: mail.token })
  const reconnectDaily = await connectBackup()
  const registration: RecoveryRequest = await post(page, 'begin', { operation })
  const birth = await page.evaluate((r) => window.bridgeDriver.perform(r), registration)
  const registered = JSON.parse(birth)
  const spki = Buffer.from(registered.response.publicKey, 'base64url')
  const point = createPublicKey({ key: spki, type: 'spki', format: 'der' }).export({
    format: 'jwk',
  })
  assert.ok(point.x && point.y && point.crv === 'P-256')
  const xy = Buffer.concat([Buffer.from(point.x, 'base64url'), Buffer.from(point.y, 'base64url')])
  w.owners.h = Account.fromWebAuthnP256({
    id: registered.id,
    publicKey: bytesToHex(xy),
  }).address.toLowerCase() as Address
  await post(page, 'finish', { operation, proofJSON: birth })

  // On the original service this incorrectly issued a non-specific H challenge (HTTP 200).
  await post(page, 'begin', { operation }, 400)
  const review: RecoveryReview = await post(page, 'prepare', { operation })
  assert.equal(review.wallet, w.a.key.wallet)
  assert.equal(review.backup, w.owners.h)
  assert.equal(review.currentConfig, zeroHash)
  assert.notEqual(review.digest, review.intent)
  const signature = await w.a.account.sign({ hash: review.digest })
  await post(page, 'approve', { operation, signature }, 400)
  const request: RecoveryRouteOutputs['begin'] = await post(page, 'begin', { operation })
  assert.deepEqual(request.review, review)
  assert.equal(request.role, 'H')
  // An assertion over an earlier step's challenge (the registration's), not this bound one.
  const earlier = registration.options.challenge
  const legacy = { ...request, options: { ...request.options, challenge: earlier } }
  const earlyProof = await page.evaluate(
    (r) => window.bridgeDriver.perform(r),
    legacy as RecoveryRequest,
  )
  const holder = await page.evaluate((r) => window.bridgeDriver.perform(r), request)
  await post(page, 'finish', { operation, proofJSON: holder })
  await post(page, 'finish', { operation, proofJSON: holder }, 400)
  assert.deepEqual(await post(page, 'prepare', { operation }), review)
  await reconnectDaily()
  return { operation, review, earlyProof }
}

type Schedule = 'accepted' | 'legacy 300s' | 'expiring'

async function runSchedule(schedule: Schedule, offsetMs: number) {
  await using resources = new AsyncDisposableStack()
  const w = await world(42431n)
  resources.defer(() => w.close())
  w.set(w.now() + offsetMs)
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })
  resources.defer(() => browser.close())
  const page = await browser.newPage()

  // Fault injection: all proofs and native signatures genuinely cover the obsolete window.
  // The sponsor still uses the unmodified production policy; no journal seal is possible.

  if (schedule === 'legacy 300s') w.issuePolicy.quoteSeconds = 300

  const { operation, review, earlyProof } = await setup(page, w)
  const op = await w.stored(review.operationId)
  assert.ok(op.possession)
  assert.equal(review.validAfter, Math.floor(w.now() / 1000))
  const work = await verifiedUpdate(op, w.settings)
  assert.equal(work.possession.intent, review.intent)
  assert.equal(work.reviewed, review.intent)
  assert.equal(work.possession.role, 'H')
  assert.equal(work.ceremony.keys.H?.counter, op.possession.previousCounter)
  await assert.rejects(verifiedUpdate({ ...op, epoch: op.epoch + 1 }, w.settings))
  const { pending } = op.possession
  const shifted = {
    ...pending,
    issuedAtMs: pending.issuedAtMs - 1,
    expiresAtMs: pending.expiresAtMs - 1,
  }
  await assert.rejects(
    verifiedUpdate({ ...op, possession: { ...op.possession, pending: shifted } }, w.settings),
  )
  await assert.rejects(
    verifiedUpdate({ ...op, possession: { ...op.possession, proofJSON: earlyProof } }, w.settings),
  )
  await assert.rejects(
    verifiedUpdate({ ...op, review: { ...review, sponsor: review.wallet } }, w.settings),
  )
  const signed = await page.evaluate((r) => window.bridgeDriver.sign(r), review)

  if (schedule === 'expiring') {
    w.set((review.validBefore - w.policy.minSigningSeconds + 1) * 1000 + offsetMs)
    await post(page, 'approve', { operation, signature: signed }, 400)
    w.set(review.validBefore * 1000)
    assert.equal((await post(page, 'status', { operation })).phase, 'expired')
    assert.equal((await w.stored(review.operationId)).approval, null)
    return
  }

  await post(page, 'approve', { operation, signature: signed })
  await w.restart()

  if (schedule === 'legacy 300s') {
    assert.equal(review.validBefore - review.validAfter, 300)
    await assert.rejects(w.advance(), /Rejected recovery sponsorship/)
    assert.equal((await w.stored(review.operationId)).final_bytes, null)
    assert.equal(await w.boundPacket(review.operationId), null)
    return
  }

  assert.equal(review.validBefore - review.validAfter, w.policy.quoteSeconds)
  await w.advance()
  const sealed = await w.stored(review.operationId)
  assert.equal(sealed.phase, 'sealed')
  const bound = await w.boundPacket(review.operationId)
  assert.ok(bound && sealed.final_bytes && sealed.tx_hash)
  assert.equal(sealed.final_bytes, bound.bytes)
  assert.equal(sealed.tx_hash, bound.hash)
  await post(page, 'approve', { operation, signature: signed }, 400)
}

for (const schedule of ['accepted', 'legacy 300s', 'expiring'] as const) {
  test(`Chromium, native PostgreSQL and sponsor: ${schedule}`, { timeout: 90000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 999 }), (offsetMs) =>
        runSchedule(schedule, offsetMs),
      ),
      { seed: 42431, numRuns: 3, examples: [[0], [999]], endOnFailure: true },
    )
  })
}
