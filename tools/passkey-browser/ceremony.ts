import assert from 'node:assert/strict'
import type { Browser, Page, Response, Route } from '@playwright/test'
import type { Database } from '../../db/index.ts'
import { button } from '../local-journey/browser.ts'
import { counts, type Assets } from './site.ts'
import type { Stage } from './supervise.mjs'

type Report = (value: Stage) => void

const session = '/api/identity/session'
const challenge = '/api/identity/challenge'
const posts = new Set([
  session,
  challenge,
  '/api/identity/logout',
  '/api/diagnostics/wallet-failure',
])
const reads = new Set([session, '/api/wallet', '/api/deployment', '/favicon.ico'])

export function allowed(method: string, raw: string, origin: string, assets: Assets) {
  const url = new URL(raw)

  if (raw !== origin + url.pathname) return false

  return method === 'GET'
    ? reads.has(url.pathname) || assets.has(url.pathname)
    : method === 'POST' && posts.has(url.pathname)
}

async function unauthorized(page: Page, db: Database, credentials: number) {
  await button(page, 'Sign in with passkey').waitFor()

  for (const path of [session, '/api/wallet']) {
    assert.equal(await page.evaluate(async (p) => (await fetch(p)).status, path), 401)
  }

  assert.equal((await page.context().cookies()).length, 0)
  assert.deepEqual(await counts(db), { credentials, sessions: 0 })
}

async function connected(page: Page, db: Database) {
  await page.getByRole('heading', { name: '0 demoUSD', exact: true }).waitFor()
  const address = (await page.locator('p.address').innerText()).toLowerCase()
  const identity = await page.evaluate(async (p) => {
    const r = await fetch(p)

    if (!r.ok) throw Error('Session missing')

    const { wallet, credentialId, publicKey } = await r.json()
    return { wallet, credentialId, publicKey }
  }, session)
  assert.ok(/^0x[\da-f]{40}$/.test(address) && identity.wallet === address)
  assert.ok(typeof identity.credentialId === 'string' && identity.credentialId.length > 0)
  assert.ok(/^0x[\da-f]{128}$/.test(identity.publicKey))
  assert.deepEqual(await counts(db), { credentials: 1, sessions: 1 })
  return identity
}

async function logout(page: Page, db: Database) {
  const cookies = await page.context().cookies()
  assert.ok(cookies.length === 1 && cookies[0]?.httpOnly && cookies[0].secure)
  await button(page, 'Sign out').click()
  await unauthorized(page, db, 1)

  // Distinguish revocation from merely deleting the browser's copy of the cookie.
  await page.context().addCookies(cookies)
  assert.equal((await page.context().cookies()).length, 1)
  const [response, status] = await Promise.all([
    page.waitForResponse(
      (r) => r.url() === new URL(session, page.url()).href && r.request().method() === 'GET',
    ),
    page.evaluate(async (p) => (await fetch(p)).status, session),
  ])
  const sent = await response.request().headerValue('cookie')
  assert.ok(sent === `${cookies[0].name}=${cookies[0].value}`)
  assert.equal(status, 401)
  await page.context().clearCookies()
}

// A 401 alone can also mean a spent challenge. Never forward status text, JSON or header values.
export async function checkRejectionResponse(
  response: Pick<Response, 'status' | 'json' | 'headerValue'>,
  stage: Report,
) {
  const status = response.status()

  if (status !== 401) {
    if (status >= 200 && status < 300) stage('reject-status-2xx')
    else if (status === 400) stage('reject-status-400')
    else if (status === 403) stage('reject-status-403')
    else if (status === 429) stage('reject-status-429')
    else if (status >= 500 && status < 600) stage('reject-status-5xx')
    else stage('reject-status-other')

    throw Error('Unexpected rejection status')
  }

  stage('reject-401-body')
  const body = await response.json()
  stage('reject-401-invalid-proof')
  assert.ok(body?.error === 'Invalid passkey proof')
  stage('reject-no-cookie')
  assert.ok((await response.headerValue('set-cookie')) === null)
}

const challengePattern = /^[A-Za-z0-9_-]{64}$/

// Inspect only the planned submission, up to the real identity handler's body limit.
export function rejectionPostData(data: Buffer | null, other: string) {
  if (!data || data.length > 32_768) return null

  try {
    const body = JSON.parse(data.toString('utf8'))

    if (
      !body?.assertion?.response ||
      typeof body.challenge !== 'string' ||
      !challengePattern.test(body.challenge) ||
      body.challenge === other
    )
      return null

    return JSON.stringify({ ...body, challenge: other })
  } catch {
    return null
  }
}

async function rejectMismatchedProof(page: Page, origin: string, db: Database, stage: Report) {

  // Let the UI sign its own fresh challenge. At submission only, select a DIFFERENT real,
  // unspent challenge. The real verifier (not the request parser) must reject that proof.
  stage('reject-challenge')
  const other = await page.evaluate(async (path) => {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })

    if (!r.ok) throw Error('Challenge unavailable')

    return (await r.json()).challenge
  }, challenge)
  assert.ok(typeof other === 'string' && challengePattern.test(other))
  let postsSeen = 0
  let changed = false
  const intercept = async (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback()

    stage('reject-post-shape')

    if (++postsSeen !== 1) return route.abort()

    const postData = rejectionPostData(route.request().postDataBuffer(), other)

    if (!postData) return route.abort()

    changed = true
    stage('reject-await-response')

    // Inspect the real loopback response before delivering it to Chromium. CDP may not
    // retain a body for an intercepted HTTP 401. Never follow redirects with test headers.
    const reply = await route.fetch({ postData, maxRedirects: 0, timeout: 8_000 })

    try {
      await checkRejectionResponse({
        status: () => reply.status(),
        json: () => reply.json(),
        headerValue: async (name) => reply.headers()[name] ?? null,
      }, stage)
      await route.fulfill({ response: reply })
    } finally {
      await reply.dispose()
    }
  }
  stage('reject-route')
  await page.route(origin + session, intercept)

  stage('reject-await-post')
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === origin + session && r.request().method() === 'POST'),
    button(page, 'Sign in with passkey').click(),
  ])
  stage('reject-post-shape')
  assert.ok(changed && postsSeen === 1)
  assert.equal(response.status(), 401)
  stage('reject-ui-notice')
  await page
    .getByRole('main')
    .getByRole('status')
    .filter({
      hasText: 'Could not verify the session. Check your connection and use the same passkey.',
    })
    .waitFor()
  stage('reject-unauthorized')
  await unauthorized(page, db, 1)

  // Unarm only for the next intentional sign-in. On failure the context closes with the guard on.
  stage('reject-post-shape')
  assert.ok(postsSeen === 1)
  stage('reject-unroute')
  await page.unroute(origin + session, intercept)
}

export async function ceremony(
  browser: Browser,
  origin: string,
  ticket: string,
  assets: Assets,
  db: Database,
  stage: Report,
) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    acceptDownloads: false,
    extraHTTPHeaders: { 'x-test-run': ticket },
  })
  let refused = false

  try {
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)
    context.on('page', () => {
      refused = true
    })
    page.on('pageerror', () => {
      refused = true
    })
    await context.routeWebSocket('**/*', (socket) => {
      refused = true
      socket.close()
    })
    await context.route('**/*', (route) => {
      const req = route.request()

      if (!allowed(req.method(), req.url(), origin, assets)) {
        refused = true
        return route.abort()
      }

      return route.continue()
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    await page.goto(origin)
    await unauthorized(page, db, 0)
    stage('registration')
    await button(page, 'Create a wallet').click()
    const first = await connected(page, db)
    stage('revocation')
    await logout(page, db)

    // No browser binding or in-memory account may assist discoverable return.
    await page.evaluate(() => localStorage.clear())
    await page.reload()
    await unauthorized(page, db, 1)
    await rejectMismatchedProof(page, origin, db, stage)
    stage('return')
    await button(page, 'Sign in with passkey').click()
    const recovered = await connected(page, db)
    assert.ok(
      first.credentialId === recovered.credentialId &&
        first.publicKey === recovered.publicKey &&
        first.wallet === recovered.wallet,
    )
    assert.ok(!refused)
  } finally {
    await context.close()
  }
}
