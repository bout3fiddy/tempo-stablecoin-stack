import {
  backupHandlePrefix,
  backupStartDomain,
  recoveryChallengeDomain,
  recoveryNonceBytes,
  recoveryProofLimitBytes,
  recoveryTimeoutMs,
  type RecoveryRequest,
} from '../../shared/protocol/recovery-credential.ts'
import { address } from '../values'
import { askBrowser } from '../wallet/prompt'

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unexpected recovery request. Reopen recovery settings.')
}

/** Why a passkey prompt produced nothing, in the terms the screen explains. */
export type PromptFailure = 'closed' | 'held' | 'other-key' | 'failed'

export class PromptRefused extends Error {
  readonly reason: PromptFailure

  constructor(reason: PromptFailure) {
    super('Passkey prompt not completed.')
    this.reason = reason
  }
}

const named = (error: unknown, name: string) => error instanceof DOMException && error.name === name

// A fallback frame (see askBrowser) has its own PublicKeyCredential class, so `instanceof`
// cannot be used here.
type Native = Credential & {
  toJSON(): { response?: { userHandle?: string } }
}

function native(result: Credential | null): asserts result is Native {
  check(result)
  check(result.type === 'public-key')
  check('toJSON' in result)
}

function refused(error: unknown): never {
  if (error instanceof PromptRefused) throw error

  // InvalidStateError: the chosen authenticator already holds one of this wallet's passkeys.
  if (named(error, 'InvalidStateError')) throw new PromptRefused('held')

  if (named(error, 'NotAllowedError') || named(error, 'AbortError'))
    throw new PromptRefused('closed')

  throw new PromptRefused('failed')
}

const b64 = (text: string) => atob(text.replaceAll('-', '+').replaceAll('_', '/'))

function verifyRegistrationRequest(request: Extract<RecoveryRequest, { kind: 'register' }>) {
  const { options, role } = request
  const { rp, user, authenticatorSelection, pubKeyCredParams, excludeCredentials } = options
  check(rp.id === location.hostname)

  if (role === 'H') {
    check(/^[\w-]{1,100}$/.test(user.id))
    check(b64(user.id).startsWith(backupHandlePrefix))
  } else {
    check(user.id === options.challenge)
  }

  check(authenticatorSelection?.userVerification === 'required')
  check(authenticatorSelection.residentKey === 'required')
  check(pubKeyCredParams.length === 1)
  check(pubKeyCredParams[0]?.alg === -7)
  check(excludeCredentials)
  check(excludeCredentials.length >= 1)
  check(excludeCredentials.length <= 2)
  check(excludeCredentials.every((key) => /^[\w-]{1,1366}$/.test(key.id)))
}

// Call from a user gesture, with a request from the authenticated recovery endpoint. Return only
// the native public proof JSON. No transaction signer, private key or session is created here.
export async function performRecoveryCeremony(request: RecoveryRequest, signal?: AbortSignal) {
  const { origin, options } = request
  check(window.isSecureContext)
  check(window.top === window)
  check(origin === location.origin)
  check(origin === 'https://demousd.example' || location.hostname === 'localhost')
  check(options.timeout === recoveryTimeoutMs)
  check(typeof options.challenge === 'string')
  check(/^[\w-]{1,100}$/.test(options.challenge))
  const decoded = b64(options.challenge)
  check(decoded.startsWith(recoveryChallengeDomain))
  check(decoded.length === recoveryChallengeDomain.length + recoveryNonceBytes)
  const abort = signal ? { signal } : {}
  let result: Credential | null

  try {
    if (request.kind === 'register') {
      verifyRegistrationRequest(request)
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(request.options)
      result = await askBrowser(
        (credentials) => credentials.create({ publicKey, ...abort }),
        signal,
      )
    } else {
      const { rpId, allowCredentials, userVerification } = request.options
      check(rpId === location.hostname)
      check(userVerification === 'required')
      check(allowCredentials?.length === 1)
      check(/^[\w-]{1,1366}$/.test(allowCredentials[0]!.id))
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(request.options)
      result = await askBrowser(
        (credentials) => credentials.get({ publicKey, ...abort }),
        signal,
        allowCredentials[0]!.id,
      )
      check(result?.id === allowCredentials[0]!.id)
    }
  } catch (error) {
    refused(error)
  }

  native(result)
  const json = JSON.stringify(result.toJSON())
  check(json.length <= recoveryProofLimitBytes)
  return json
}

// Signed out, recovery starts from the backup key alone: the browser offers the passkeys it can
// reach for this site, and the chosen one names its wallet in its user handle. The assertion is
// not sent anywhere. It only selects the wallet; the service asks the key to prove itself next.
export async function findBackupKey(signal?: AbortSignal) {
  check(window.isSecureContext)
  check(window.top === window)
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rpId: location.hostname,
    timeout: recoveryTimeoutMs,
    userVerification: 'required',
  }
  let result: Credential | null

  try {
    result = await askBrowser(
      (credentials) => credentials.get({ publicKey, ...(signal ? { signal } : {}) }),
      signal,
    )
  } catch (error) {
    refused(error)
  }

  native(result)
  const handle = result.toJSON().response?.userHandle
  let owner = ''

  try {
    owner = b64(handle ?? '')
  } catch {
    // Not base64url: not a handle this wallet wrote.
  }

  if (!owner.startsWith(backupHandlePrefix)) throw new PromptRefused('other-key')

  const wallet = address(owner.slice(backupHandlePrefix.length))
  return { wallet, start: await backupStart(result.id) }
}

/** The start handle of a backup key: public-derived, it selects the wallet and proves nothing. */
export async function backupStart(credentialId: string) {
  check(/^[\w-]{1,1366}$/.test(credentialId))
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(backupStartDomain + credentialId),
  )
  return `0x${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')}`
}
