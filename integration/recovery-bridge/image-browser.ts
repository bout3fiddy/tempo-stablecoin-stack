// Real Chromium WebAuthn for every credential in the continuous image journey. Only the HTTPS
// transport is local: same-origin page requests to /api/recovery/* reach the production
// authority's private Unix socket. No assertion, registration or owner signature is synthesized.
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { chromium, type CDPSession, type Page } from '@playwright/test'
import { P256, PublicKey } from 'ox'
import { bytesToHex, type Address, type Hex } from 'viem'
import { Account } from 'viem/tempo'
import { build } from 'vite'
import { system } from '../../shared/runtime/index.ts'
import type { RecoveryRequest } from '../../shared/protocol/recovery-credential.ts'
import type { RecoveryReview } from '../../shared/protocol/recovery-service.ts'
import { rpId, site } from '../../server/recovery-bridge/protocol.ts'
import { authenticator } from '../recovery-credential/site.ts'
import { onSocket } from './image-journey.ts'
import { imageStage } from './image-stage.ts'
import type {} from './browser.ts'

export type Passkey = { id: string; publicKey: Hex; address: Address }
type Transport = 'internal' | 'usb'

const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

async function driverBundle() {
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
  return script.code
}

function passkey(id: string, publicKey: Hex): Passkey {
  return { id, publicKey, address: Account.fromWebAuthnP256({ id, publicKey }).address }
}

// Same-origin page, private socket. Every recovery POST is counted by route name.
async function servePage(page: Page, code: string, posts: Map<string, number>) {
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())

    if (url.origin !== site) return route.abort()

    if (url.pathname === '/' && req.method() === 'GET')
      return route.fulfill({ contentType: 'text/html', body: '<script src="/driver.js"></script>' })

    if (url.pathname === '/driver.js')
      return route.fulfill({ contentType: 'text/javascript', body: code })

    const match = /^\/api\/recovery\/([a-z-]{1,32})$/.exec(url.pathname)

    if (!match || req.method() !== 'POST' || url.search) return route.abort()

    // Refuse rather than throw: a throwing handler would leave the page's fetch hanging.
    const name = match[1]!
    const count = posts.get(name) ?? 0

    if ((await req.headerValue('origin')) !== site || posts.size >= 32 || count >= 256) {
      return route.abort('accessdenied')
    }

    posts.set(name, count + 1)
    const reply = await onSocket(name, req.postDataJSON())
    return route.fulfill({ status: reply.status, json: reply.body })
  })
  await page.goto(site + '/')
}

// Each initialization step records a fixed stage label; no error text leaves the container.
export async function bridgeBrowser() {
  imageStage('browser-bundle')
  const code = await driverBundle()
  imageStage('browser-launch')
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })

  try {

    // The prepared fixture pins Playwright 1.65.1 and its bundled Chromium 159.
    imageStage('browser-version')
    assert.match(browser.version(), /^159\./, 'unexpected Chromium build')
    imageStage('browser-page')
    const page = await browser.newPage()
    page.setDefaultTimeout(15_000)
    const posts = new Map<string, number>()
    await servePage(page, code, posts)
    imageStage('browser-webauthn')
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    return { browser, page, posts, ...credentials(page, cdp) }
  } catch (error) {
    await browser.close()
    throw error
  }
}

function credentials(page: Page, cdp: CDPSession) {
  const exported = async (authenticatorId: string) =>
    (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials
  const held = new Map<string, Awaited<ReturnType<typeof exported>>[number]>()
  let current: string | null = null

  // One authenticator at a time, like a person plugging in one key: detach the current one
  // (keeping its credentials outside the browser) and attach the requested transport.
  async function attach(transport: Transport, id?: string) {
    if (current) {
      for (const c of await exported(current)) {
        held.set(Buffer.from(c.credentialId, 'base64').toString('base64url'), c)
      }

      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: current })
      current = null
    }

    assert.ok(held.size <= 8, 'credential bound')
    current = await authenticator(cdp, transport)

    if (id) {
      const credential = held.get(id)
      assert.ok(credential, 'unknown credential')
      await cdp.send('WebAuthn.addCredential', { authenticatorId: current, credential })
    }
  }

  // A is the wallet's existing daily passkey. Import a fresh P-256 key into Chromium's platform
  // authenticator; every later assertion with it is produced by Chromium.
  async function importOriginal(): Promise<Passkey> {
    let scalar = 0n

    for (let i = 0; i < 4 && (scalar === 0n || scalar >= order); i++) {
      scalar = BigInt(bytesToHex(system.entropy.bytes(32)))
    }

    assert.ok(scalar > 0n && scalar < order)
    const privateKey = `0x${scalar.toString(16).padStart(64, '0')}` as Hex
    const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey }), { includePrefix: false })
    const raw = Buffer.from(system.entropy.bytes(32))
    const encode = (hex: string) => Buffer.from(hex, 'hex').toString('base64url')
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      d: encode(privateKey.slice(2)),
      x: encode(publicKey.slice(2, 66)),
      y: encode(publicKey.slice(66)),
    }
    const pkcs8 = createPrivateKey({ format: 'jwk', key: jwk }).export({
      format: 'der',
      type: 'pkcs8',
    })
    await attach('internal')
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId: current!,
      credential: {
        credentialId: raw.toString('base64'),
        privateKey: pkcs8.toString('base64'),
        rpId,
        signCount: 0,
        isResidentCredential: false,
      },
    })
    return passkey(raw.toString('base64url'), publicKey)
  }

  // Parse the public key Chromium reported for a native registration.
  function registered(proofJSON: string): Passkey {
    const json = JSON.parse(proofJSON)
    const spki = Buffer.from(json.response.publicKey, 'base64url')
    const jwk = createPublicKey({ key: spki, type: 'spki', format: 'der' }).export({
      format: 'jwk',
    })
    assert.ok(jwk.x && jwk.y && jwk.crv === 'P-256')
    const xy = Buffer.concat([Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
    return passkey(json.id, bytesToHex(xy))
  }

  return {
    attach,
    importOriginal,
    registered,
    perform: (request: RecoveryRequest) =>
      page.evaluate((r) => window.bridgeDriver.perform(r), request),

    // Native owner or possession signature with the named credential, through Chromium.
    sign: (key: Pick<Passkey, 'id' | 'publicKey'>, digest: Hex) =>
      page.evaluate((r) => window.bridgeDriver.sign(r as RecoveryReview), {
        credentialId: key.id,
        publicKey: key.publicKey,
        digest,
      }),

    // A wallet login assertion over the identity challenge, from the attached authenticator.
    login: (challenge: string, id: string) =>
      page.evaluate(
        async ({ challenge, id }) => {
          const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON({
            challenge,
            rpId: location.hostname,
            allowCredentials: [{ type: 'public-key', id }],
            userVerification: 'required',
            timeout: 60_000,
          })
          const result = await navigator.credentials.get({ publicKey })

          if (!(result instanceof PublicKeyCredential)) throw new Error('No assertion')

          return result.toJSON()
        },
        { challenge, id },
      ),

    // The same same-origin POST a wallet page or mail landing makes.
    post: <T = Record<string, any>>(name: string, args: object, expected = 200) =>
      page.evaluate(
        async ({ name, args, expected }) => {
          const reply = await fetch('/api/recovery/' + name, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(args),
          })

          if (reply.status !== expected) throw new Error(`Unexpected ${name}: ${reply.status}`)

          return reply.json()
        },
        { name, args, expected },
      ) as Promise<T>,
  }
}
