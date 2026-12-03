import type { Browser, CDPSession, Locator, Page, Response } from '@playwright/test'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { publicKeyToAddress } from 'viem/accounts'
import { toHex, type Address } from 'viem'
import type { RecoveryRouteInputs } from '../../../shared/protocol/recovery-service.ts'
import { deployment } from '../../../web/deployment.ts'
import { address, record } from '../../../web/values.ts'
import { PaymentPermit, sameSite, button } from '../../local-journey/browser.ts'
import { check, Refusal, type Journal, type Pins } from '../../local-journey/safety.ts'
import { origin } from '../config.ts'

async function credentials(cdp: CDPSession, authenticatorId: string) {
  return (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials
}

export type Credential = Awaited<ReturnType<typeof credentials>>[number]
export type Role = 'A' | 'H' | 'B'

export function publicPoint(key: Credential) {
  check(key.rpId === new URL(origin).hostname, 'Credential from another relying party')
  const privateKey = createPrivateKey({
    key: Buffer.from(key.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const { crv, x, y } = createPublicKey(privateKey).export({ format: 'jwk' })
  check(crv === 'P-256' && x && y, 'Expected P-256 credential')
  return toHex(
    Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
  )
}

export const keyAddress = (key: Credential) => address(publicKeyToAddress(publicPoint(key)))

export interface Post {
  path:
    | `/api/recovery/${keyof RecoveryRouteInputs}`
    | '/api/identity/recovery-bridge'
    | '/api/identity/recovery-inbox'
  fields: Readonly<Record<string, string>>
  extra?: 'bridge' | 'signature' | 'proofJSON' | 'promotionProofs'
  owner?: Address
}

function validate(post: Post, headers: Record<string, string>, body: string | undefined) {
  if (post.owner) check(address(headers['x-expected-wallet']) === post.owner, 'Wrong session')

  check(body && body.length <= 32_768, 'Invalid recovery body')
  const fields = record(JSON.parse(body))
  check(
    Object.keys(fields).length ===
      Object.keys(post.fields).length +
        (post.extra === 'promotionProofs' ? 2 : Number(!!post.extra)) &&
      Object.entries(post.fields).every(([key, value]) => fields[key] === value),
    'Unreviewed recovery target',
  )

  if (post.extra === 'promotionProofs') {
    check(post.path === '/api/recovery/promotion-approve', 'Unexpected promotion proofs')

    for (const key of ['b', 'h']) {
      const proof = fields[key]
      check(typeof proof === 'string' && /^0x(?:[a-fA-F0-9]{2})+$/.test(proof), 'Missing proof')
    }
  } else if (post.extra) {
    const value = fields[post.extra]
    check(typeof value === 'string' && value.length > 0, 'Missing credential response')
  }
}

// Failure evidence only: a short lowercase code from a small non-2xx JSON reply. Success bodies
// carry codes and are never read here; prose, HTML and longer values are dropped.
const refusalCode = /^[a-z][a-z0-9_]{0,47}$/

async function refusedCode(response: Response) {
  if (response.ok()) return undefined

  try {
    const type = (await response.allHeaders())['content-type']?.split(';')[0]
    const body = await response.body()

    if (type !== 'application/json' || body.length > 256) return undefined

    const { error } = record(JSON.parse(body.toString('utf8')))
    return typeof error === 'string' && refusalCode.test(error) ? error : undefined
  } catch {
    return undefined
  }
}

// One bounded, nonsecret line per answered POST: fixed route, HTTP status, refusal code and time
// to the response headers. It says which write refused and how, never what was sent or issued.
async function refusal(posts: readonly Post[], responses: readonly Response[]) {
  check(posts.length >= 1 && posts.length <= 3, 'Unexpected recovery gesture')
  check(responses.length >= 1 && responses.length <= posts.length, 'Missing recovery reply')
  const answered = await Promise.all(
    responses.map(async (response, index) => {
      const { responseStart } = response.request().timing()
      const elapsed =
        Number.isFinite(responseStart) && responseStart >= 0
          ? `${Math.min(Math.round(responseStart), 999_999)} ms`
          : 'time unknown'
      const route = posts[index]!.path.slice('/api/'.length)
      const code = await refusedCode(response)
      return [route, response.status(), code, elapsed].filter((part) => part !== undefined)
    }),
  )
  const unsent = posts.length - responses.length
  const detail = answered.map((parts) => parts.join(' ')).join('; ')
  return `Recovery POST not accepted (${detail}${unsent ? `; ${unsent} unsent` : ''})`
}

// Status reads change nothing. Every other recovery POST is a write.
const reads: ReadonlySet<Post['path']> = new Set([
  '/api/recovery/status',
  '/api/recovery/promotion-status',
])

// At most three ordered POSTs for a gesture (issue/enroll, witness/verify, or a passkey step:
// begin, finish and the review the page then opens by itself). A status read needs no gesture:
// the page reads it when it opens a request and while it waits. Everything else goes through
// the payment fence. Mail URLs and raw bodies are never logged.
// `fence` runs right before the first recovery write is sent, never before a status read.
export async function actor(browser: Browser, p: Pins, journal: Journal, fence: () => void) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const cdp = await context.newCDPSession(page)
  const permit = new PaymentPermit(journal)
  let pending: Post[] = []
  let pinned = false
  let stopped = false
  let requests = 0
  let bytes = 0
  const stop = () => {
    stopped = true
    void context.close().catch(() => {})
  }
  context.on('page', stop)
  await context.routeWebSocket('**/*', (socket) => socket.close())
  await cdp.send('Network.enable', {
    maxPostDataSize: 32_768,
    maxResourceBufferSize: 6_000_000,
    maxTotalBufferSize: 8_000_000,
  })
  cdp.on('Network.dataReceived', (e) => {
    if ((bytes += e.dataLength) > 20_000_000 && !stopped) stop()
  })
  async function handleDeploymentResponse(
    e: {
      requestId: string
      responseStatusCode?: number | undefined
      responseHeaders?: { name: string; value: string }[] | undefined
    },
    path: string,
  ) {
    check(path === '/api/deployment', 'Unexpected intercepted response path')
    check(e.responseStatusCode === 200, 'Deployment unavailable')
    const length = Number(
      e.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-length')?.value,
    )
    check(length > 0 && length <= 2048, 'Invalid deployment response length')
    check(
      !e.responseHeaders?.some((h) => h.name.toLowerCase() === 'content-encoding'),
      'Unexpected deployment content encoding',
    )
    const raw = await cdp.send('Fetch.getResponseBody', { requestId: e.requestId })
    check(raw.body.length <= 4096, 'Deployment too large')
    const live = deployment(
      JSON.parse(raw.base64Encoded ? Buffer.from(raw.body, 'base64').toString() : raw.body),
    )
    check(live.token === p.token, 'Deployment token mismatch')
    check(live.sponsor === p.sponsor, 'Deployment sponsor mismatch')
    check(live.controller === p.controller, 'Deployment controller mismatch')
    check(live.maxFeeUnits === 100_000n, 'Deployment fee cap mismatch')
    pinned = true
    await cdp.send('Fetch.continueResponse', { requestId: e.requestId })
  }

  function validatePostRequest(
    path: string,
    req: {
      headers: Record<string, string>
      postData?: string
      postDataEntries?: { bytes?: string }[]
    },
  ) {
    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
    )
    check(pinned, 'Unpinned write')
    check(headers.origin === origin, 'Cross-origin write')
    const encoded = req.postDataEntries?.[0]?.bytes
    const body =
      req.postData ??
      (encoded && encoded.length <= 44_000
        ? Buffer.from(encoded, 'base64').toString('utf8')
        : undefined)

    if (pending[0]?.path === path) validate(pending.shift()!, headers, body)
    else if (reads.has(path as Post['path'])) check(body && body.length <= 256, 'Invalid read')
    else if (
      ![
        '/api/identity/session',
        '/api/identity/challenge',
        '/api/identity/logout',
        '/api/diagnostics/wallet-failure',
      ].includes(path)
    )
      permit.consume(path, headers, body)
  }

  cdp.on('Fetch.requestPaused', async (e) => {
    try {
      const path = sameSite(e.request.url, origin)
      check(!stopped, 'Unsafe navigation after stop')
      check(!e.redirectedRequestId, 'Unsafe redirected navigation')
      check(++requests <= 1200, 'Request budget exceeded')

      if (e.responseStatusCode !== undefined) {
        await handleDeploymentResponse(e, path)
        return
      }

      if (e.request.method === 'POST') validatePostRequest(path, e.request)
      else check(e.request.method === 'GET', 'Unexpected method')

      await cdp.send('Fetch.continueRequest', {
        requestId: e.requestId,
        interceptResponse: path === '/api/deployment',
      })
    } catch (error) {
      // Name what was blocked: method, same-site path (sameSite refuses a query or fragment) and
      // the guard's own fixed refusal. Never a body, header or other error text.
      if (!stopped) {
        const reason = error instanceof Refusal ? error.message : 'unexpected request'
        let where = 'another site'

        try {
          where = sameSite(e.request.url, origin)
        } catch {
          // Cross-origin or malformed URLs keep the fixed redacted label 'another site'.
        }

        const kind = e.request.method === 'POST' ? 'POST' : 'request'
        console.error(`Blocked ${kind} ${where}: ${reason}`)
      }

      await cdp
        .send('Fetch.failRequest', {
          requestId: e.requestId,
          errorReason: 'BlockedByClient',
        })
        .catch(() => {})
      stop()
    }
  })
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await cdp.send('WebAuthn.enable')
  let id: string | undefined

  async function use(role: Role, saved?: Credential) {
    if (id) await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: id })

    const result = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: role === 'H' ? 'usb' : 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,

        // The backup key signs as a synced passkey does (backup-eligible, backed up).
        defaultBackupEligibility: role === 'H',
        defaultBackupState: role === 'H',
      },
    })
    id = result.authenticatorId

    if (saved) await cdp.send('WebAuthn.addCredential', { authenticatorId: id, credential: saved })
  }

  async function key() {
    check(id, 'No authenticator')
    const all = await credentials(cdp, id)
    check(all.length === 1 && all[0], 'Expected one credential for this role')
    keyAddress(all[0])
    return all[0]
  }

  // Returns the replies in POST order so callers read typed JSON, never displayed prose.
  async function press(control: Locator, first: Post, ...rest: Post[]) {
    check(!pending.length, 'Pending recovery write')
    const posts = [first, ...rest]

    if (rest.length) {
      check(
        [
          '/api/identity/recovery-bridge /api/recovery/enroll',
          '/api/identity/recovery-inbox /api/recovery/verify-inbox',
          '/api/recovery/begin /api/recovery/finish',
          '/api/recovery/begin /api/recovery/finish /api/recovery/prepare',
        ].includes(posts.map((post) => post.path).join(' ')),
        'Unexpected grouped writes',
      )
    }

    await control.waitFor()

    // The click below sends the write. Fence first: from here on the service may accept it, and a
    // crash must leave the checkpoint busy so that nothing ever replays it.
    if (posts.some(({ path }) => !reads.has(path))) fence()

    pending = [...posts]
    const replies = posts.map(({ path }) =>
      page.waitForResponse((r) => r.url() === origin + path && r.request().method() === 'POST'),
    )

    // The page sends no paired write after a refusal, so that wait may time out unobserved.
    for (const answer of replies) answer.catch(() => {})

    async function answered() {
      const responses: Response[] = []

      for (const answer of replies) {
        const response = await answer
        responses.push(response)

        if (!response.ok()) break
      }

      return responses
    }

    const [responses] = await Promise.all([answered(), control.click()])

    if (pending.length || responses.length < posts.length || !responses.every((r) => r.ok())) {

      // A refused first write disarms its pair: any later paired POST is blocked as unarmed.
      pending = []
      throw new Refusal(await refusal(posts, responses))
    }

    return Promise.all(responses.map(reply))
  }

  function click(label: string, first: Post, ...rest: Post[]) {
    const root = label === 'Check status' ? page.getByTestId('recovery-panel') : page
    return press(root.getByRole('button', { name: label, exact: true }), first, ...rest)
  }

  return { page, permit, isPinned: () => pinned && !stopped, key, use, click, press }
}

export type Actor = Awaited<ReturnType<typeof actor>>

// Recovery replies are small JSON objects. A larger or non-JSON reply is a contract change.
// Playwright's body() waits for the page to read the reply; it has no timeout of its own.
export async function reply(response: Response) {
  const type = (await response.allHeaders())['content-type']?.split(';')[0]
  let timer: NodeJS.Timeout | undefined
  const unread = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Refusal('Recovery reply never finished loading')), 15_000)
  })
  const body = await Promise.race([response.body(), unread]).finally(() => clearTimeout(timer))
  check(
    type === 'application/json' && body.length > 0 && body.length <= 65_536,
    'Unexpected recovery reply',
  )
  return record(JSON.parse(body.toString('utf8')))
}

export async function signIn(page: Page, owner: Address) {
  await button(page, 'Sign in with passkey').click()
  check(address(await page.locator('p.address').innerText()) === owner, 'Session owner mismatch')
}
