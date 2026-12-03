import assert from 'node:assert/strict'
import { createECDH, createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import type { TestContext } from 'node:test'
import { P256 } from 'ox'

const origin = 'http://localhost'
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest()

/** ASN.1 DER ECDSA-Sig-Value, as an authenticator returns it. */
function der(r: bigint, s: bigint) {
  const integer = (n: bigint) => {
    let bytes = Buffer.from(n.toString(16).padStart(64, '0'), 'hex')

    while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.subarray(1)

    if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])

    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
  }
  const body = Buffer.concat([integer(r), integer(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

export interface Browser {
  /** The browser's fetch: same-origin requests with its cookie jar, answered by `fetchApp`. */
  fetch(path: string, init?: RequestInit): Promise<Response>
  /** Removes the browser globals installed by `installBrowser`. */
  uninstall(): void
}

// A counterless, discoverable test authenticator and the browser globals the wallet code reads
// (window.navigator.credentials and locks, PublicKeyCredential, location, localStorage). Only
// the browser hardware boundary is replaced: the session verifier and the Tempo SDK consume
// genuine ES256 signatures. Signing is RFC 6979 deterministic, so the same key and the same
// challenge give the same bytes. `privateKey` (32 bytes, a valid P-256 scalar) defaults to a fixed
// integration key; the simulator derives one from the seed. The caller routes `fetch`.
export function installBrowser(
  fetchApp: (req: Request) => Promise<Response>,
  privateKey: Uint8Array = sha('integration-only deterministic authenticator'),
): Browser {
  const d = Buffer.from(privateKey)
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(d)
  const point = ecdh.getPublicKey()
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: d.toString('base64url'),
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  })
  const id = sha(point).toString('base64url')
  class Credential {
    readonly id = id
    constructor(readonly response: Record<string, unknown>) {}
    toJSON() {
      return {
        id,
        rawId: id,
        type: 'public-key',
        clientExtensionResults: {},
        response: Object.fromEntries(
          Object.entries(this.response).map(([k, v]) => [
            k,
            Buffer.isBuffer(v) ? v.toString('base64url') : v,
          ]),
        ),
      }
    }
  }
  const credentials = {
    async create({ publicKey: o }: { publicKey: PublicKeyCredentialCreationOptions }) {
      assert.equal(o.rp.id, 'localhost')
      assert.equal(o.authenticatorSelection?.residentKey, 'required')
      return new Credential({
        getPublicKey: () => createPublicKey(key).export({ type: 'spki', format: 'der' }),
      })
    },
    async get({ publicKey: o }: { publicKey: PublicKeyCredentialRequestOptions }) {
      assert.equal(o.rpId, 'localhost')
      assert.equal(o.userVerification, 'required')
      const challenge = Buffer.from(o.challenge as Uint8Array).toString('base64url')
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
      )
      const authenticatorData = Buffer.concat([sha('localhost'), Buffer.from([5, 0, 0, 0, 0])])
      const { r, s } = P256.sign({
        payload: Buffer.concat([authenticatorData, sha(clientDataJSON)]),
        privateKey: d,
        hash: true,
      })
      return new Credential({
        authenticatorData,
        clientDataJSON,
        signature: der(BigInt(r), BigInt(s)),
      })
    },
  }
  const data = new Map<string, string>()
  Object.assign(globalThis, {
    PublicKeyCredential: Credential,
    location: new URL(origin),
    window: {
      navigator: {
        credentials,
        locks: { request: (_: string, __: unknown, run: (l: object) => unknown) => run({}) },
      },
    },
    localStorage: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => data.delete(k),
    },
  })
  const cookies = new Map<string, string>()
  return {
    async fetch(path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers)
      headers.set('origin', origin)
      headers.set('cookie', [...cookies.values()].join('; '))
      const res = await fetchApp(new Request(new URL(path, origin), { ...init, headers }))

      for (const set of res.headers.getSetCookie()) {
        const pair = set.split(';')[0]!
        cookies.set(pair.split('=')[0]!, pair)
      }

      return res
    },
    uninstall() {
      for (const k of ['window', 'PublicKeyCredential', 'location', 'localStorage'])
        Reflect.deleteProperty(globalThis, k)
    },
  }
}

// The browser of an in-process integration test: globals for the test's lifetime, and the
// global fetch answered by `fetchApp`.
export function loopbackBrowser(t: TestContext, fetchApp: (req: Request) => Promise<Response>) {
  const browser = installBrowser(fetchApp)
  t.after(() => browser.uninstall())
  t.mock.method(globalThis, 'fetch', browser.fetch)
}
