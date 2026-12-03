import type { Browser, Page } from '@playwright/test'
import type { Address } from 'viem'
import { deployment } from '../../web/deployment.ts'
import { uuid } from '../../web/values.ts'
import type { Kind } from './chain.ts'
import { check, localOrigin, Refusal, type Journal, type Pins } from './safety.ts'

export const inputAmount = { deposit: '10.00', transfer: '1', redemption: '3.00' } as const
export type InputAmounts = Readonly<Record<Kind, string>>
export const alias = 'fake:checking'

// Even the application's background recovery poll may not send a second create or signature.
// Inspect only creation terms and the public operation key; never collect assertion/signature data.
export class PaymentPermit {
  private used = new Set<string>()
  private pending:
    { path: string; kind: Kind; recipient: Address; owner: Address; sign: boolean } | undefined
  constructor(
    private journal: Journal,
    readonly amounts: InputAmounts = inputAmount,
  ) {}
  arm(kind: Kind, owner: Address, recipient: Address, id?: string) {
    const path = id ? `/api/operations/${uuid(id)}/signature` : `/api/${kind}s`
    check(!this.pending && !this.used.has(path), 'Duplicate submission')
    this.journal.append('before-click', { kind, action: id ? 'sign' : 'create', id })
    this.pending = { path, kind, owner, recipient, sign: !!id }
    this.used.add(path)
  }
  consume(path: string, headers: Record<string, string>, body?: string) {
    const p = this.pending
    this.pending = undefined
    check(p && p.path === path, 'Unarmed write')
    const header = (name: string) =>
      Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
    check(header('x-expected-wallet')?.toLowerCase() === p.owner.toLowerCase(), 'Wrong session')

    if (p.sign) return

    check(body && body.length <= 256, 'Invalid create body')
    const terms = JSON.parse(body)
    check(
      Object.keys(terms).length === 2 &&
        terms.amount === this.amounts[p.kind] &&
        (p.kind === 'transfer' ? terms.recipient === p.recipient : terms.alias === alias),
      'Unexpected payment terms',
    )
    this.journal.append('before-request', { kind: p.kind, key: uuid(header('idempotency-key')) })
  }
}

export function sameSite(raw: string, origin: string) {
  const url = new URL(raw)
  check(
    url.protocol === new URL(origin).protocol &&
      url.origin === origin &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    'Outside application origin',
  )
  return url.pathname
}

export function chromiumArgs(origin: string) {
  const url = new URL(localOrigin(origin))
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return [
    '--no-first-run',
    '--disable-extensions',
    '--disable-background-networking',
    '--proxy-server=http://127.0.0.1:1',
    `--proxy-bypass-list=<-loopback>;${url.protocol}//localhost:${port}`,
    '--host-resolver-rules=MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ^NOTFOUND',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ]
}

export async function launch(origin: string) {
  const { chromium } = await import('@playwright/test')
  return chromium.launch({
    chromiumSandbox: true,
    headless: true,
    timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', LANG: 'en_US.UTF-8' },
    args: chromiumArgs(origin),
  })
}

export async function screen(
  browser: Browser,
  origin: string,
  p: Pins,
  journal: Journal,
  role: 'viewer' | 'operator' | 'sender' | 'recipient',
  amounts: InputAmounts = inputAmount,
) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false })
  const page = await context.newPage()
  page.setDefaultTimeout(12_000)
  page.setDefaultNavigationTimeout(15_000)
  const cdp = await context.newCDPSession(page)
  const permit = new PaymentPermit(journal, amounts)
  let stopped = false
  const stop = () => {
    if (stopped) return

    stopped = true
    void context.close().catch(() => {})
  }
  context.on('page', stop)
  await context.routeWebSocket('**/*', (socket) => socket.close())
  let requests = 0,
    bytes = 0,
    pinned = false
  await cdp.send('Network.enable', {
    maxPostDataSize: 1024,
    maxResourceBufferSize: 6_000_000,
    maxTotalBufferSize: 8_000_000,
  })
  cdp.on('Network.dataReceived', (e) => {
    if ((bytes += e.dataLength) > 20_000_000) stop()
  })
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  const identityPaths = ['/api/identity/session', '/api/identity/challenge', '/api/identity/logout']
  async function handleResponse(
    e: {
      requestId: string
      responseStatusCode?: number
      responseHeaders?: { name: string; value: string }[]
    },
    path: string,
  ) {
    const status = e.responseStatusCode!
    check(status < 300 || status >= 400, 'Redirect refused')
    const length = e.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-length')
    check(!length || Number(length.value) <= 6_000_000, 'Resource too large')

    if (path === '/api/deployment') {
      check(status === 200, 'Deployment response must be 200')
      check(Boolean(length) && Number(length!.value) <= 2048, 'Deployment response too large')
      check(
        !e.responseHeaders?.some((h) => h.name.toLowerCase() === 'content-encoding'),
        'Require uncompressed deployment projection',
      )
      const r = await cdp.send('Fetch.getResponseBody', { requestId: e.requestId })
      check(r.body.length <= 4096, 'Deployment too large')
      const raw = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body
      const m = deployment(JSON.parse(raw))
      check(m.token === p.token, 'Live token differs from reviewed pin')
      check(m.controller === p.controller, 'Live controller differs from reviewed pin')
      check(m.sponsor === p.sponsor, 'Live sponsor differs from reviewed pin')
      check(m.maxFeeUnits === 100_000n, 'Live fee cap differs from reviewed pin')
      pinned = true
    }

    await cdp.send('Fetch.continueResponse', { requestId: e.requestId })
  }

  function checkRequest(
    e: {
      request: {
        method: string
        headers: Record<string, string>
        postData?: string
        postDataEntries?: { bytes?: string }[]
      }
    },
    path: string,
  ) {
    if (e.request.method === 'POST') {
      check(role !== 'viewer', 'The public dashboard must be read-only')

      if (role === 'operator') check(path === '/api/operator/session', 'Wrong operator route')
      else if (!identityPaths.includes(path)) {
        check(role === 'sender', 'Only sender may post payment writes')
        check(pinned, 'Not the pinned sender page')
        const entry = e.request.postDataEntries?.[0]?.bytes
        const data =
          e.request.postData ??
          (entry && entry.length <= 512
            ? Buffer.from(entry, 'base64').toString('utf8')
            : undefined)
        permit.consume(path, e.request.headers, data)
      }
    } else check(e.request.method === 'GET', 'Unexpected HTTP method')
  }

  cdp.on('Fetch.requestPaused', async (e) => {
    try {
      const path = sameSite(e.request.url, origin)
      check(++requests <= 1200, 'Request budget exceeded')
      check(!e.redirectedRequestId, 'Redirect refused')
      check(!e.responseErrorReason, 'Network error refused')

      if (e.responseStatusCode !== undefined) {
        await handleResponse(e, path)
      } else {
        checkRequest(e, path)
        const stream =
          (role === 'operator' && path === '/api/admin/events') ||
          (role === 'viewer' && path === '/admin/events')
        await cdp.send('Fetch.continueRequest', {
          requestId: e.requestId,
          interceptResponse: !stream,
        })
      }
    } catch (error) {
      // Cancel, never continue, the rejected request. Closing the context is the last resort.
      try {
        await cdp.send('Fetch.failRequest', {
          requestId: e.requestId,
          errorReason: 'BlockedByClient',
        })
      } catch {
        // The target may already be gone.
      } finally {
        if (!stopped && error instanceof Refusal)
          journal.append('request-refused', { role, reason: error.message })

        stop()
      }
    }
  })
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
  })

  if (role === 'sender' || role === 'recipient') {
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
  }

  return { page, permit, isPinned: () => pinned }
}

// The wallet's destinations are links (each view has its own URL); everything else a button.
const destinations = new Set(['Overview', 'Activity', 'Deposit', 'Send', 'Receive', 'Redeem'])

export function button(page: Page, name: string) {
  return page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
}
