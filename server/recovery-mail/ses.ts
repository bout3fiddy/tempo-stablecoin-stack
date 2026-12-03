import { authorization, type AwsDeps, type Credentials } from '../pool-funding/aws.ts'

import { mailProofs, requireThat, validMailbox, type MailBinding } from './proof.ts'
import { recoveryMime } from './message.ts'

const host = 'email.eu-north-1.amazonaws.com'
const identityPath = '/v2/email/identities/demousd.example'
const sendPath = '/v2/email/outbound-emails'
const maxReplyBytes = 16_384

export type SesDeps = Pick<AwsDeps, 'credentials' | 'now' | 'timeout'> & {
  fetch: (url: string, init: RequestInit) => Promise<Response>
}

/** Read before decoding, with a hard bound even when Content-Length is absent or incorrect. */
async function readReply(response: Response): Promise<Record<string, unknown>> {
  requireThat(response.body, 'Missing SES reply')

  const bytes = Buffer.alloc(maxReplyBytes)
  const reader = response.body.getReader()
  let length = 0

  try {
    for (let i = 0; i < 256; i++) {
      const { done, value } = await reader.read()

      if (done) {
        const reply: unknown = JSON.parse(bytes.toString('utf8', 0, length))

        if (!reply || typeof reply !== 'object' || Array.isArray(reply)) break

        return reply as Record<string, unknown>
      }

      if (value.byteLength > maxReplyBytes - length) break

      bytes.set(value, length)
      length += value.byteLength
    }

    throw new Error('Invalid SES reply')
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

function request(
  deps: SesDeps,
  credentials: Credentials,
  path: typeof identityPath | typeof sendPath,
  body: string,
  signal: AbortSignal,
) {
  const method = path === sendPath ? 'POST' : 'GET'
  const now = deps.now()
  requireThat(Number.isSafeInteger(now), 'Invalid SES clock')
  requireThat(credentials.accessKeyId, 'Unavailable SES credentials')
  requireThat(credentials.secretAccessKey, 'Unavailable SES credentials')
  requireThat(
    credentials.expiresAt === null || credentials.expiresAt > now,
    'Unavailable SES credentials',
  )

  const headers: Record<string, string> = {
    host,
    'x-amz-date': new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, ''),
    ...(credentials.sessionToken && { 'x-amz-security-token': credentials.sessionToken }),
    ...(method === 'POST' && { 'content-type': 'application/json' }),
  }
  headers.authorization = authorization({
    method,
    path,
    query: '',
    headers,
    body,
    service: 'ses',
    region: 'eu-north-1',
    credentials,
  })

  return deps.fetch(`https://${host}${path}`, {
    method,
    headers,
    ...(method === 'POST' && { body }),
    signal,
    redirect: 'error',
  })
}

/**
 * A single attempt. Only SES can attest acceptance; even a valid MessageId is not inbox receipt.
 * On disconnect or an invalid success reply, the service must keep the original journal binding.
 */
async function sendSes(deps: SesDeps, sender: string, recipient: string, mime: string) {
  let submitted = false

  try {
    const signal = deps.timeout(10_000)
    const credentials = await deps.credentials()
    signal.throwIfAborted()
    const identity = await request(deps, credentials, identityPath, '', signal)

    if (identity.status !== 200) {
      await identity.body?.cancel()
      return 'unavailable'
    }

    const verified = await readReply(identity)

    if (verified.VerifiedForSendingStatus !== true || verified.ConfigurationSetName) {
      return 'unavailable'
    }

    const body = JSON.stringify({
      FromEmailAddress: sender,
      Destination: { ToAddresses: [recipient] },
      Content: { Raw: { Data: Buffer.from(mime, 'ascii').toString('base64') } },
    })
    signal.throwIfAborted()
    submitted = true
    const result = await request(deps, credentials, sendPath, body, signal)

    if (result.status !== 200) {
      await result.body?.cancel()
      return result.status >= 400 && result.status < 500 && result.status !== 408
        ? 'refused'
        : 'unknown'
    }

    const reply = await readReply(result)

    return typeof reply.MessageId === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(reply.MessageId)
      ? 'accepted'
      : 'unknown'
  } catch {

    // Transport, credential and upstream diagnostic messages can contain secrets. Never propagate.
    return submitted ? 'unknown' : 'unavailable'
  }
}

/**
 * Construct once per service. Reserve digest(binding) in the journal before sending. Send only
 * a claimed, still-live row; bound attempts in that journal across processes and restarts. The
 * digest mismatch on a changed key or row is terminal: never silently issue a second proof.
 * The credentials provider must itself be bounded (e.g. the existing IMDSv2 provider).
 */
export function createRecoveryMailer(deps: SesDeps, sender: string, proofKey: Uint8Array) {
  requireThat(validMailbox(sender), 'Expected a sender at the Stockholm SES identity')
  requireThat(sender.endsWith('@demousd.example'), 'Expected a sender at the Stockholm SES identity')

  const proof = mailProofs(proofKey)
  let active = 0

  return {
    digest(binding: MailBinding) {
      return proof(binding).digest
    },

    async send(binding: MailBinding, expectedDigest: string) {
      requireThat(typeof expectedDigest === 'string', 'Invalid expected mail digest')
      requireThat(expectedDigest.length === 64, 'Invalid expected mail digest')

      if (active >= 4) return 'busy' as const

      const { token, digest } = proof(binding)

      if (digest !== expectedDigest) return 'mismatch' as const

      const mime = recoveryMime(sender, binding, token)
      active++

      try {
        return await sendSes(deps, sender, binding.recipient, mime)
      } finally {
        active--
      }
    },
  }
}
