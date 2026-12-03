import { limitedExpiry, recoveryPeriod } from '../../chain/recovery/plan.ts'
import { reviewedVetoSeconds } from '../../shared/protocol/recovery-service.ts'
import { awsJson, authorization, type CredentialSource } from '../pool-funding/aws.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import type { Ports } from '../recovery-service/model.ts'
import { boundedText, type PrivateTransport } from './transport.ts'

const region = 'eu-north-1'
const host = `email.${region}.amazonaws.com`
const outbound = '/v2/email/outbound-emails'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// A strict RFC 3986 path segment: SigV4 signs only unreserved characters and escapes, and a
// mailbox may hold ! and ' that encodeURIComponent leaves bare.
const pathSegment = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )

// Event types a notice configuration set may publish. OPEN and CLICK would add tracking pixels
// and rewrite the veto link through a third-party redirect, so they disqualify the set.
const quietEvents = new Set([
  'SEND',
  'REJECT',
  'BOUNCE',
  'COMPLAINT',
  'DELIVERY',
  'DELIVERY_DELAY',
  'RENDERING_FAILURE',
])

// One signed SES v2 call with the recovery role. A non-200 reply is refused without its body.
function sesRequests(io: PrivateTransport, credentials: CredentialSource) {
  return async function request(path: string, body: string, signal: AbortSignal) {
    const role = await credentials()
    const now = io.clock.now()

    if (!role.sessionToken || !role.expiresAt || role.expiresAt <= now) throw new Error('SES role')

    const method = path === outbound ? 'POST' : 'GET'
    const headers: Record<string, string> = {
      host,
      'x-amz-date': new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, ''),
      'x-amz-security-token': role.sessionToken,
      ...(body && { 'content-type': 'application/json' }),
    }
    headers.authorization = authorization({
      method,
      path,
      query: '',
      headers,
      body,
      service: 'ses',
      region,
      credentials: role,
    })
    signal.throwIfAborted()
    const res = await io.fetch(`https://${host}${path}`, {
      method,
      headers,
      signal,
      redirect: 'error',
      ...(body && { body }),
    })

    if (res.status !== 200) {
      await res.body?.cancel()
      throw new Error('Recovery SES unavailable')
    }

    return JSON.parse(await boundedText(res, 16384))
  }
}

/**
 * SES GetEmailIdentity for the sender, exactly as the runtime signs and reads it before every
 * send. Throws unless SES reports it verified for sending with no default configuration set.
 * Read-only: deploy/recovery/probe-ses-signing runs it with operator credentials.
 */
export function sesSenderCheck(
  io: PrivateTransport,
  credentials: CredentialSource,
  sender: string,
) {
  if (!validMailbox(sender)) throw new Error('Recovery sender')

  const request = sesRequests(io, credentials)
  const identity = `/v2/email/identities/${pathSegment(sender)}`

  return async function check(signal: AbortSignal) {
    const verified = await request(identity, '', signal)

    if (verified.VerifiedForSendingStatus !== true || verified.ConfigurationSetName) {
      throw new Error('Unverified recovery sender')
    }
  }
}

// The journal commits each veto hash before this runs. A failed write or lost reply must not
// mint another veto token or retry SES: the message may already have been delivered.
function sesSubmission(io: PrivateTransport, credentials: CredentialSource, sender: string) {
  const senderVerified = sesSenderCheck(io, credentials, sender)
  const request = sesRequests(io, credentials)

  // A notice goes out only through a configuration set that publishes delivery events and
  // has no open or click tracking. Verification mail uses no configuration set at all.
  async function quietSet(name: string, signal: AbortSignal) {
    const path = `/v2/email/configuration-sets/${pathSegment(name)}/event-destinations`
    const reply = await request(path, '', signal)
    const destinations = reply.EventDestinations

    if (!Array.isArray(destinations) || destinations.length < 1 || destinations.length > 4) {
      throw new Error('Recovery notice events')
    }

    let delivery = false

    for (const d of destinations) {
      const types = d?.MatchingEventTypes

      if (!Array.isArray(types) || types.length > quietEvents.size) {
        throw new Error('Recovery notice events')
      }

      if (types.some((t) => !quietEvents.has(t))) throw new Error('Tracked recovery notice')

      if (d.Enabled === true && types.includes('DELIVERY')) delivery = true
    }

    if (!delivery) throw new Error('Recovery notice delivery events disabled')
  }

  return async function submit(
    inbox: string,
    content: object,
    caller: AbortSignal,
    notice?: { configurationSet: string; intentId: string },
  ) {
    try {
      if (!validMailbox(inbox)) throw new Error('Invalid recipient')

      const signal = AbortSignal.any([caller, io.scheduler.timeout(3000)])
      await senderVerified(signal)

      if (notice) await quietSet(notice.configurationSet, signal)

      const body = JSON.stringify({
        FromEmailAddress: sender,
        Destination: {
          ToAddresses: [inbox],
        },
        Content: content,
        ...(notice && {
          ConfigurationSetName: notice.configurationSet,
          EmailTags: [{ Name: 'recovery-intent', Value: notice.intentId }],
        }),
      })
      const reply = await request(outbound, body, signal)

      if (typeof reply.MessageId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(reply.MessageId)) {
        throw new Error('Missing SES acceptance')
      }

      signal.throwIfAborted()
    } catch {

      // Even a timeout may have delivered the message. Preserve the journal's delivering state.
      throw new Error('Recovery mail acceptance unconfirmed')
    }
  }
}

type MailAction = 'verify-inbox' | 'veto'
export type LandingLink = (action: MailAction, id: string, token: string) => URL
type ServiceMail = Parameters<Ports['mail']>[0]

export function noticeText(mail: Extract<ServiceMail, { purpose: 'notice' }>, veto: string) {
  const r = mail.review

  if (
    ![r.wallet, r.replacement, r.token].every(
      (v) => typeof v === 'string' && /^0x[0-9a-f]{40}$/i.test(v),
    ) ||
    !/^0x[0-9a-f]{64}$/i.test(r.digest) ||
    !/^[1-9][0-9]{0,8}$/.test(r.capUnits) ||
    !Number.isSafeInteger(r.validAfter) ||
    !Number.isSafeInteger(r.validBefore) ||
    r.validBefore <= r.validAfter
  )
    throw new Error('Invalid recovery review')

  return [
    `Request: ${mail.id}`,
    'Someone asked to replace the passkey on your demoUSD wallet with a new one.',
    `Wallet: ${r.wallet}`,
    `Replacement: ${r.replacement}`,
    `Token: ${r.token}`,
    `Cumulative transfer limit (base units): ${r.capUnits}`,
    `Limited access expires (UTC): ${new Date(limitedExpiry(r) * 1000).toISOString()}`,
    `Full access requires a separate request after expiry and at least ` +
      `${recoveryPeriod(r.recoveryPeriodSeconds)} seconds after finalized replacement.`,
    `Approval digest: ${r.digest}`,
    `Signing window (Unix seconds): ${r.validAfter} to ${r.validBefore}`,
    `You do not need to reply. Once delivery is confirmed, the veto period lasts at least ` +
      `${reviewedVetoSeconds(r.vetoSeconds)} seconds. Release also requires the signing window ` +
      'to be open. Check recovery status for the exact time.',
    'If you did not ask for this, stop it now. The link works until the replacement is released:',
    veto,
  ]
}

// The service creates and hashes each single-use value BEFORE submission. Do not invent new
// proofs, claim delivery, or put an action in a GET URL. The wallet owns its fragment codec.
export function journalMail(
  io: PrivateTransport,
  credentials: CredentialSource,
  sender: string,
  landing: LandingLink,
  configurationSet: string,
) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(configurationSet)) throw new Error('Recovery notice set')

  const submit = sesSubmission(io, credentials, sender)
  return async (mail: ServiceMail, signal: AbortSignal): Promise<void> => {
    if (!uuid.test(mail.id)) throw new Error('Invalid recovery operation')

    function link(action: MailAction, token: string) {
      if (!/^0x[0-9a-f]{64}$/.test(token)) throw new Error('Invalid mail proof')

      const url = landing(action, mail.id, token)

      if (
        url.origin !== 'https://demousd.example' ||
        url.search ||
        url.username ||
        url.password ||
        url.pathname.includes(token.slice(2)) ||
        !url.hash ||
        url.href.length > 2048
      ) {
        throw new Error('Invalid recovery landing link')
      }

      return url.href
    }

    // Plain text only: no tracking pixels, remote assets, forms or link rewriting configuration.
    const text = (subject: string, lines: string[]) => ({
      Simple: { Subject: { Data: subject }, Body: { Text: { Data: lines.join('\n\n') } } },
    })

    if (mail.purpose === 'verify-inbox') {
      const lines = [
        `Request: ${mail.id}`,
        'Opening a link does not change your wallet.',
        'Review inbox verification:',
        link('verify-inbox', mail.token),
      ]
      return submit(mail.inbox, text('Verify your demoUSD recovery email', lines), signal)
    }

    const lines = noticeText(mail, link('veto', mail.vetoToken))
    await submit(mail.inbox, text('A recovery request for your demoUSD wallet', lines), signal, {
      configurationSet,
      intentId: mail.id,
    })
  }
}

export type DeliveryEvidence = {
  intentId: string
  messageId: string
  recipient: string
  deliveredMs: number
}

// Durable side of the evidence: record before deleting the provider event, look up by intent.
export interface DeliveryJournal {
  record(evidence: DeliveryEvidence): Promise<void>
  find(intentId: string, inbox: string): Promise<{ messageId: string } | null>
}

const queuePattern = /^https:\/\/sqs\.eu-north-1\.amazonaws\.com\/\d{12}\/[A-Za-z0-9_-]{1,80}$/
const receiveBatch = 4

function single(value: unknown) {
  return Array.isArray(value) && value.length === 1 && typeof value[0] === 'string'
    ? (value[0] as string)
    : null
}

// One SES Delivery event, published by the pinned configuration set for a notice this sender
// tagged with its intent. Anything else is not evidence. Returns null rather than throwing so
// an unrelated or malformed event can be discarded without blocking the queue.
export function deliveryEvent(
  body: string,
  pins: { sender: string; configurationSet: string },
): DeliveryEvidence | null {
  let event: Record<string, unknown>

  try {
    event = JSON.parse(body)
  } catch {
    return null
  }

  const mail = event?.mail as Record<string, unknown> | undefined
  const delivery = event?.delivery as Record<string, unknown> | undefined

  if (event?.eventType !== 'Delivery' || !mail || !delivery) return null

  const tags = (mail.tags ?? {}) as Record<string, unknown>
  const intentId = single(tags['recovery-intent'])
  const recipient = single(delivery.recipients)
  const deliveredMs = Date.parse(String(delivery.timestamp))

  if (
    mail.source !== pins.sender ||
    single(tags['ses:configuration-set']) !== pins.configurationSet ||
    intentId === null ||
    !uuid.test(intentId) ||
    typeof mail.messageId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,255}$/.test(mail.messageId) ||
    recipient === null ||
    single(mail.destination)?.toLowerCase() !== recipient.toLowerCase() ||
    !validMailbox(recipient) ||
    !Number.isSafeInteger(deliveredMs) ||
    deliveredMs <= 0
  )
    return null

  return { intentId, messageId: mail.messageId, recipient: recipient.toLowerCase(), deliveredMs }
}

// Authenticated delivery evidence from a private queue that only the notice configuration set's
// event destination may write (IAM-signed reads; the queue policy pins the publisher). Each call
// drains at most `receiveBatch` events: verified evidence is recorded durably, then the event is
// deleted. A failed record keeps the event for redelivery. Nothing here sends or resends mail.
export function noticeDeliveries(
  io: PrivateTransport,
  credentials: CredentialSource,
  pins: { queueUrl: string; sender: string; configurationSet: string },
  journal: DeliveryJournal,
): Ports['delivered'] {
  if (!queuePattern.test(pins.queueUrl)) throw new Error('Recovery delivery queue')

  if (!validMailbox(pins.sender)) throw new Error('Recovery sender')

  function sqs(target: string, body: object, signal: AbortSignal) {
    return awsJson(
      {
        credentials,
        region,
        now: () => io.clock.now(),
        timeout: () => signal,
        async fetch(url, init) {
          const r = await io.fetch(url, { ...init, signal, redirect: 'error' })
          return { status: r.status, headers: r.headers, text: () => boundedText(r, 262144) }
        },
      },
      'sqs',
      'AmazonSQS.' + target,
      { QueueUrl: pins.queueUrl, ...body },
    )
  }

  return async (notice, signal) => {
    if (!uuid.test(notice.id) || !validMailbox(notice.inbox)) throw new Error('Recovery notice')

    const reply = await sqs(
      'ReceiveMessage',
      { MaxNumberOfMessages: receiveBatch, VisibilityTimeout: 30, WaitTimeSeconds: 0 },
      signal,
    )
    const messages = reply.Messages ?? []

    if (!Array.isArray(messages) || messages.length > receiveBatch) {
      throw new Error('Recovery delivery queue reply')
    }

    for (const m of messages) {
      if (typeof m?.Body !== 'string' || typeof m.ReceiptHandle !== 'string') {
        throw new Error('Recovery delivery queue reply')
      }

      const evidence = deliveryEvent(m.Body, pins)

      if (evidence) await journal.record(evidence)

      signal.throwIfAborted()
      await sqs('DeleteMessage', { ReceiptHandle: m.ReceiptHandle }, signal)
    }

    const found = await journal.find(notice.id, notice.inbox)
    return found && { deliveryId: found.messageId }
  }
}
