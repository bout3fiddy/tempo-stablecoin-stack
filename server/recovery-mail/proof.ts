import { createHash, createHmac, createSecretKey } from 'node:crypto'

export const recoveryMailOrigin = 'https://demousd.example'
export type MailPurpose = 'verify' | 'cancel'

/** requestId names one immutable journal row; never recycle it, even after expiry. */
export type MailBinding = Readonly<{
  purpose: MailPurpose
  requestId: string
  recipient: string
}>

/** One ASCII mailbox only. No display names, header folding, lists, or normalization on retry. */
export function validMailbox(value: string) {
  if (typeof value !== 'string' || value.length > 254 || /[^!-~]/.test(value)) return false

  const [local, domain, extra] = value.split('@')

  if (!local || local.length > 64 || !domain || extra !== undefined) return false

  const labels = domain.split('.')

  return (
    /^[A-Za-z0-9_+%'!-]+(?:\.[A-Za-z0-9_+%'!-]+)*$/.test(local) &&
    labels.length >= 2 &&
    labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
  )
}

const validPurpose = (purpose: unknown) => purpose === 'verify' || purpose === 'cancel'

export function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** A dedicated random 256-bit server secret, not a wallet, signing or session key. */
export function mailProofs(keyBytes: Uint8Array) {
  requireThat(keyBytes instanceof Uint8Array, 'Expected a dedicated 32-byte mail proof key')
  requireThat(keyBytes.byteLength === 32, 'Expected a dedicated 32-byte mail proof key')

  const key = createSecretKey(keyBytes)

  return (binding: MailBinding) => {
    const { purpose, requestId, recipient } = binding
    requireThat(validPurpose(purpose), 'Invalid mail binding')
    requireThat(validMailbox(recipient), 'Invalid mail binding')
    requireThat(typeof requestId === 'string', 'Invalid mail request ID')
    requireThat(/^[A-Za-z0-9_-]{1,128}$/.test(requestId), 'Invalid mail request ID')

    const fields = ['demousd-recovery-mail-v1', recoveryMailOrigin, purpose, requestId, recipient]
    const token = createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex')
    const digest = proofDigest(purpose, token)
    requireThat(token.length === 64, 'Invalid mail proof token')
    requireThat(digest.length === 64, 'Invalid mail proof digest')

    return { token, digest }
  }
}

function proofDigest(purpose: MailPurpose, token: string) {
  requireThat(validPurpose(purpose), 'Invalid mail purpose')
  requireThat(token.length === 64, 'Invalid mail proof token')
  return createHash('sha256').update(`recovery-mail-proof-v1:${purpose}:${token}`).digest('hex')
}

/**
 * Only for an explicit user action. The route supplies the actual HTTP method and Origin header,
 * and takes the token only from a bounded POST body. Never consume from a URL or on page load.
 * The journal callback must atomically match this digest, purpose, pending state and expiry and
 * apply exactly its bound transition. It must never accept a client-selected target or signer.
 */
export async function consumeMailPost(
  method: string,
  origin: string | null,
  purpose: MailPurpose,
  token: unknown,
  consumeOnce: (purpose: MailPurpose, digest: string) => Promise<boolean>,
) {
  if (method !== 'POST' || origin !== recoveryMailOrigin || !validPurpose(purpose)) return false

  if (typeof token !== 'string' || token.length !== 64 || !/^[a-f0-9]+$/.test(token)) return false

  return consumeOnce(purpose, proofDigest(purpose, token))
}
