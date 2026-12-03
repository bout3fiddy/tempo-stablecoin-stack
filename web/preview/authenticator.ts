// Design preview only (imported by toolbar.ts, never by product code): a software passkey so
// "Sign in with passkey", "Create a wallet" and "Sign with passkey" run the wallet's real WebAuthn
// code in any browser, including a phone on the LAN, where an IP-address origin can never hold a
// real passkey. Keys sit in this origin's localStorage and guard nothing but the mock API; they are
// never offered to a real relying party because this module only loads on the preview server.
import * as P256 from 'ox/P256'
import * as PublicKey from 'ox/PublicKey'
import type { Hex } from 'viem'
import { Account } from 'viem/tempo'

type Key = { id: string; privateKey: Hex }

const storageKey = 'demousd-preview:passkeys'

// The mock's fixed passkey (P-256 private key 1, credential "AA"): the wallet of every scenario.
const fixed: Key = { id: 'AA', privateKey: `0x${'1'.padStart(64, '0')}` }

// SubjectPublicKeyInfo header for an uncompressed P-256 key; getPublicKey() returns SPKI DER.
const spkiPrefix = '3059301306072a8648ce3d020106082a8648ce3d030107034200'

const encode = (text: string) => new TextEncoder().encode(text)
const fromHex = (hex: string) =>
  Uint8Array.from(hex.replace(/^0x/, '').match(/../g) ?? [], (byte) => parseInt(byte, 16))
const concat = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((part) => Array.from(part)))
const view = (source: BufferSource) =>
  ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source)
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (ch) =>
    ch.charCodeAt(0),
  )
const sha256 = async (data: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data.slice()))
const buffer = (bytes: Uint8Array) => bytes.slice().buffer

function saved(): Key[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(keys) ? (keys as Key[]) : []
  } catch {
    return []
  }
}

const keys = () => [...saved(), fixed]

function remember(key: Key) {
  try {
    localStorage.setItem(storageKey, JSON.stringify([key, ...saved()].slice(0, 8)))
  } catch {
    /* Without storage the new passkey lasts until this page unloads. */
  }
}

const publicKeyOf = (key: Key) =>
  PublicKey.toHex(P256.getPublicKey({ privateKey: key.privateKey }), { includePrefix: false })

/** Discoverable sign-in picks the passkey of the wallet the mock currently holds. */
async function current() {
  const state = (await fetch('/__preview/state').then((r) => r.json())) as { wallet?: string }
  const wallet = state.wallet?.toLowerCase()
  return (
    keys().find(
      (key) =>
        Account.fromWebAuthnP256(
          { id: key.id, publicKey: publicKeyOf(key) },
          { rpId: location.hostname },
        ).address.toLowerCase() === wallet,
    ) ?? fixed
  )
}

/** ECDSA P-256 over SHA-256, DER-encoded as authenticators return it. */
function sign(key: Key, data: Uint8Array) {
  const { r, s } = P256.sign({ payload: data, privateKey: key.privateKey, hash: true })
  const integer = (value: bigint) => {
    let bytes = fromHex(value.toString(16).padStart(64, '0'))

    while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.slice(1)

    if (bytes[0]! & 0x80) bytes = concat([0], bytes)

    return concat([0x02, bytes.length], bytes)
  }
  const body = concat(integer(BigInt(r)), integer(BigInt(s)))
  return concat([0x30, body.length], body)
}

function credential(id: string, response: Record<string, unknown>) {
  const json = () => ({
    id,
    rawId: id,
    type: 'public-key',
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
    response: Object.fromEntries(
      Object.entries(response)
        .filter((entry): entry is [string, ArrayBuffer] => entry[1] instanceof ArrayBuffer)
        .map(([name, value]) => [name, base64url(new Uint8Array(value))]),
    ),
  })

  // The wallet requires a real PublicKeyCredential; own properties shadow the branded getters.
  return Object.create(PublicKeyCredential.prototype, {
    id: { value: id },
    rawId: { value: buffer(fromBase64url(id)) },
    type: { value: 'public-key' },
    authenticatorAttachment: { value: 'platform' },
    response: { value: response },
    getClientExtensionResults: { value: () => ({}) },
    toJSON: { value: json },
  }) as PublicKeyCredential
}

const clientData = (type: string, challenge: BufferSource) =>
  encode(
    JSON.stringify({
      type,
      challenge: base64url(view(challenge)),
      origin: location.origin,
      crossOrigin: false,
    }),
  )

async function get(options?: CredentialRequestOptions) {
  const o = options?.publicKey

  if (!o) throw new DOMException('Only passkey requests are simulated.', 'NotSupportedError')

  const allowed = (o.allowCredentials ?? []).map((c) => base64url(view(c.id)))
  const key = allowed.length ? keys().find((k) => allowed.includes(k.id)) : await current()

  if (!key)
    throw new DOMException('This preview has no passkey for that wallet.', 'NotAllowedError')

  const clientDataJSON = clientData('webauthn.get', o.challenge)

  // rpIdHash, flags UP|UV, sign count 0.
  const authenticatorData = concat(
    await sha256(encode(o.rpId ?? location.hostname)),
    [0x05, 0, 0, 0, 0],
  )
  const signature = sign(key, concat(authenticatorData, await sha256(clientDataJSON)))
  return credential(key.id, {
    clientDataJSON: buffer(clientDataJSON),
    authenticatorData: buffer(authenticatorData),
    signature: buffer(signature),
    userHandle: null,
  })
}

async function create(options?: CredentialCreationOptions) {
  const o = options?.publicKey

  if (!o) throw new DOMException('Only passkey requests are simulated.', 'NotSupportedError')

  const key: Key = {
    id: base64url(crypto.getRandomValues(new Uint8Array(16))),
    privateKey: P256.randomPrivateKey(),
  }
  remember(key)
  const spki = fromHex(spkiPrefix + '04' + publicKeyOf(key).slice(2))
  return credential(key.id, {
    clientDataJSON: buffer(clientData('webauthn.create', o.challenge)),
    attestationObject: new ArrayBuffer(0),
    getPublicKey: () => buffer(spki),
    getPublicKeyAlgorithm: () => -7,
    getTransports: () => ['internal'],
  })
}

/** Replace the platform authenticator for this page. */
export function install() {
  if (typeof PublicKeyCredential === 'undefined') {

    // Some embedded browsers lack WebAuthn entirely; the preview still needs the type to exist.
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function PublicKeyCredential() {},
    })
  }

  // The wallet checks for JSON serialization support; preview credentials carry their own.
  if (typeof PublicKeyCredential.prototype.toJSON !== 'function') {
    Object.defineProperty(PublicKeyCredential.prototype, 'toJSON', {
      configurable: true,
      value() {
        throw new TypeError('Preview credentials serialize themselves.')
      },
    })
  }

  // Patch the prototype: WebKit ignores own properties assigned to navigator.credentials.
  const methods = { get, create }

  if (typeof CredentialsContainer !== 'undefined') {
    for (const [name, value] of Object.entries(methods))
      Object.defineProperty(CredentialsContainer.prototype, name, {
        configurable: true,
        writable: true,
        value,
      })
  }

  if (!navigator.credentials)
    Object.defineProperty(navigator, 'credentials', { value: methods })
}
