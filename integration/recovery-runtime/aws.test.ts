import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, createHmac } from 'node:crypto'
import { rootCertificates } from 'node:tls'
import fc from 'fast-check'
import { recoveryCredentials } from '../../server/recovery-runtime/role.ts'
import { recoveryRds } from '../../server/recovery-runtime/rds.ts'
import { recoveryFence } from '../../server/recovery-runtime/fence.ts'
import { journalMail, noticeDeliveries } from '../../server/recovery-runtime/mail.ts'
import type { PrivateTransport } from '../../server/recovery-runtime/transport.ts'

import { deferred } from '../recovery-store/world.ts'

const host = 'authority.abcdef123456.eu-north-1.rds.amazonaws.com'
const env = {
  PGHOST: host,
  PGPORT: '5432',
  PGUSER: 'recovery_service',
  PGDATABASE: 'demousd_recovery',
  AWS_REGION: 'eu-north-1',
  PGSSLMODE: 'verify-full',
  PGSSLROOTCERT: '/etc/recovery/rds-ca.pem',
}
const start = Date.UTC(2026, 0, 1)

function transport(remote: PrivateTransport['fetch']) {
  const state = { now: start, monotonic: 0, exchanges: 0, metadataFault: false }
  const io: PrivateTransport = {
    clock: { now: () => state.now, monotonic: () => state.monotonic },
    scheduler: { timeout: () => new AbortController().signal },
    async fetch(url, init) {
      assert.equal(init.redirect, 'error')
      assert.ok(init.signal && !init.signal.aborted)
      const endpoint = new URL(url)

      if (endpoint.origin !== 'http://169.254.169.254') return remote(url, init)

      if (endpoint.pathname === '/latest/api/token') {
        assert.equal(init.method, 'PUT')
        state.exchanges++
        return new Response('imds-session')
      }

      assert.equal(new Headers(init.headers).get('x-aws-ec2-metadata-token'), 'imds-session')

      if (endpoint.pathname === '/latest/meta-data/iam/security-credentials/') {
        return new Response('dedicated-role\n')
      }

      assert.equal(endpoint.pathname, '/latest/meta-data/iam/security-credentials/dedicated-role')

      if (state.metadataFault) return new Response('x'.repeat(8193))

      return Response.json({
        Code: 'Success',
        AccessKeyId: 'ASIA1234567890123456',
        SecretAccessKey: 'a'.repeat(40),
        Token: 'abc+/==',
        Expiration: new Date(state.now + 3600000).toISOString(),
      })
    },
  }
  return { io, state, credentials: recoveryCredentials(io) }
}

test('fresh RDS tokens never fall back to stale IMDS credentials', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 16 }),
      fc.integer({ min: 1000, max: 299999 }),
      async (connections, elapsedMs) => {
        const { credentials, io, state } = transport(async () =>
          assert.fail('Unexpected network I/O'),
        )
        const files = { list: () => [], read: () => Buffer.from(rootCertificates[0]!) }
        const db = recoveryRds({ env, clock: io.clock, files }, credentials)
        const tokens = await Promise.all(Array.from({ length: connections }, () => db.password()))
        const token = tokens[0]!
        assert.equal(new Set(tokens).size, 1)
        assert.equal(state.exchanges, 1)
        const url = new URL('https://' + token)
        assert.equal(url.host, host + ':5432')

        // Independent SigV4 query vector, computed with Python hashlib + urllib.parse.quote.
        assert.equal(
          url.searchParams.get('X-Amz-Signature'),
          '8c51de912b3e6f8d718df275008581b914af36b6a8d917a3c2d8020710c3e2e3',
        )
        assert.equal(url.searchParams.get('X-Amz-Security-Token'), 'abc+/==')
        assert.equal(db.ssl.rejectUnauthorized, true)
        assert.equal(db.ssl.servername, host)
        assert.equal(db.ssl.ca, rootCertificates[0])
        state.now += elapsedMs
        state.monotonic += elapsedMs
        assert.notEqual(await db.password(), token)
        assert.equal(state.exchanges, 1)
        state.metadataFault = true
        state.monotonic = 300000
        await assert.rejects(db.password(), /Recovery role unavailable/)
        state.metadataFault = false
        assert.notEqual(await db.password(), token)
        assert.equal(state.exchanges, 3)

        for (const bad of [
          { PGDATABASE: 'demousd' },
          { PGHOST: 'localhost' },
          { PGSSLMODE: 'require' },
          { PGUSER: 'postgres' },
        ]) {
          assert.throws(() =>
            recoveryRds({ env: { ...env, ...bad }, clock: io.clock, files }, credentials),
          )
        }
      },
    ),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 8 },
  )
})

test('a caller cancellation is not a Dynamo generation fault', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 1n, max: 9223372036854775807n }),
      fc.boolean(),
      async (generation, alreadyCanceled) => {
        const controller = new AbortController()

        if (alreadyCanceled) controller.abort()

        const item = {
          scope: { S: 'wallet-recovery' },
          db_id: { S: 'db-CURRENT' },
          generation: { N: String(generation) },
        }
        const { io, credentials } = transport(async () => {
          controller.abort()
          return Response.json({ Item: item })
        })
        const guard = recoveryFence(io, credentials, {
          table: 'authority',
          resourceId: 'db-CURRENT',
          generation,
        })
        await assert.rejects(guard.check(controller.signal))
        assert.equal(await guard.check(), generation)
      },
    ),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 8 },
  )
})

test('a Dynamo generation fault fences outstanding reads', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('timeout', 'restored', 'missing', 'rotated'),
      fc.integer({ min: 1, max: 12 }),
      async (fault, readers) => {
        let fail = false
        let calls = 0
        const release = deferred()
        const waiting = deferred()
        const { io, credentials } = transport(async (url, init) => {
          assert.equal(url, 'https://dynamodb.eu-north-1.amazonaws.com/')
          const headers = new Headers(init.headers)
          assert.equal(headers.get('x-amz-target'), 'DynamoDB_20120810.GetItem')
          assert.ok(headers.get('authorization')?.includes('/eu-north-1/dynamodb/aws4_request'))
          assert.deepEqual(JSON.parse(String(init.body)), {
            ConsistentRead: true,
            Key: { scope: { S: 'wallet-recovery' } },
            TableName: 'authority',
          })
          calls++
          const item = {
            scope: { S: 'wallet-recovery' },
            db_id: { S: 'db-CURRENT' },
            generation: { N: '7' },
          }

          if (fail) {
            if (fault === 'timeout') throw new Error('lost response')

            if (fault === 'missing') return Response.json({})

            if (fault === 'restored') item.db_id.S = 'db-OLD'

            if (fault === 'rotated') item.generation.N = '8'
          } else if (calls > 1) {
            if (calls === readers + 1) waiting.release()

            await release.done
          }

          return Response.json({ Item: item })
        })
        const guard = recoveryFence(io, credentials, {
          table: 'authority',
          resourceId: 'db-CURRENT',
          generation: 7n,
        })
        assert.equal(await guard.check(), 7n)
        const outstanding = Promise.allSettled(Array.from({ length: readers }, () => guard.check()))
        await waiting.done
        fail = true
        await assert.rejects(guard.check(), /fenced/)
        release.release()
        assert.ok((await outstanding).every((r) => r.status === 'rejected'))
        await assert.rejects(guard.check(), /fenced/)
        assert.equal(calls, readers + 2)
      },
    ),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 12 },
  )
})

const quiet = [{ Enabled: true, MatchingEventTypes: ['DELIVERY', 'BOUNCE'] }]
let events: object[] = quiet

test('a recovery notice carries one veto link and no acknowledgement', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uuid(),
      fc.uint8Array({ minLength: 32, maxLength: 32 }),
      fc.integer({ min: 0, max: 255 }),
      async (id, bytes, bit) => {
        const inbox = 'user@example.org'
        const token = '0x' + Buffer.from(bytes).toString('hex')
        const vetoBytes = Buffer.from(bytes)
        vetoBytes[bit >>> 3] = vetoBytes[bit >>> 3]! ^ (1 << (bit % 8))
        const vetoToken = '0x' + vetoBytes.toString('hex')
        const text: string[] = []
        const sets: { set: string; tags: string[][] }[] = []
        const { io, credentials } = transport(async (url, init) => {
          const path = new URL(url).pathname

          if (path.endsWith('/event-destinations')) {
            assert.equal(path, '/v2/email/configuration-sets/recovery-notice/event-destinations')
            return Response.json({ EventDestinations: events })
          }

          if (init.method === 'GET') return Response.json({ VerifiedForSendingStatus: true })

          const mail = JSON.parse(String(init.body))
          assert.deepEqual(mail.Destination, { ToAddresses: [inbox] })
          text.push(mail.Content.Simple.Body.Text.Data)

          if (mail.ConfigurationSetName) {
            sets.push({
              set: mail.ConfigurationSetName,
              tags: mail.EmailTags.map((t: { Name: string; Value: string }) => [t.Name, t.Value]),
            })
          }

          return Response.json({ MessageId: 'accepted' })
        })
        const submit = journalMail(
          io,
          credentials,
          'recovery@demousd.example',
          (action, op, proof) => new URL(`https://demousd.example/recovery#${action}:${op}:${proof}`),
          'recovery-notice',
        )
        const signal = new AbortController().signal
        await submit({ purpose: 'verify-inbox', id, token, inbox }, signal)
        assert.ok(text[0]?.includes('#verify-inbox:' + id + ':' + token))
        assert.equal(sets.length, 0, 'verification mail publishes no events')
        const wallet = '0x' + '01'.repeat(20)
        const review = {
          wallet,
          replacement: '0x' + '02'.repeat(20),
          token: '0x' + '03'.repeat(20),
          digest: '0x' + '09'.repeat(32),
          capUnits: '1000000',
          vetoSeconds: 20,
          validAfter: 1,
          validBefore: 301,
        }
        const notice = { purpose: 'notice', id, inbox, vetoToken, review } as unknown as Parameters<
          typeof submit
        >[0]
        assert.equal(await submit(notice, signal), undefined)
        assert.ok(text[1]?.includes('#veto:' + id + ':' + vetoToken))
        assert.ok(text[1]?.includes(review.digest))
        assert.ok(text[1]?.includes('You do not need to reply.'))
        assert.ok(text[1]?.includes('at least 20 seconds'))
        assert.ok(!/acknowledge|confirm receipt/i.test(text[1]!), 'no acknowledgement in a notice')
        assert.equal(text[1]?.match(/https:\/\//g)?.length, 1, 'exactly one link: the veto')
        assert.deepEqual(sets, [{ set: 'recovery-notice', tags: [['recovery-intent', id]] }])

        // Tracking would rewrite the veto link; a set without delivery events cannot prove
        // delivery. Either refuses before anything is submitted.
        for (const destinations of [
          [{ Enabled: true, MatchingEventTypes: ['DELIVERY', 'CLICK'] }],
          [{ Enabled: true, MatchingEventTypes: ['SEND', 'BOUNCE'] }],
          [{ Enabled: false, MatchingEventTypes: ['DELIVERY'] }],
          [],
        ]) {
          events = destinations
          await assert.rejects(submit(notice, signal), /unconfirmed/)
        }

        events = quiet
        await assert.rejects(
          submit({ ...notice, inbox: 'user@example.org,other@example.org' }, signal),
        )
        assert.equal(text.length, 2)
      },
    ),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 8 },
  )
})

// Independent vectors: the botocore 1.44.18 SigV4Auth signer, offline, for exactly these
// requests (ses, eu-north-1, 20260101T000000Z, the IMDS fixture role). For a non-S3 service AWS
// encodes each path segment again: the sender's '@' is signed as %2540, not %40. A signature
// over another canonical request is SignatureDoesNotMatch, which refused hosted enrollment.
const recordedSender = 'recovery@demousd.example'
const identityGet = 'GET /v2/email/identities/recovery%40demousd.example'
const identitySignature = 'b9617b13501c30eddf77b6033d1607d076d4dded10e8890262f72af7090ae399'
const sesSignatures = [
  [identityGet, identitySignature],
  [
    'POST /v2/email/outbound-emails',
    '9367d722b6af84f667992c303b3efa6b1ef1cf2dd49b60c5c51692ab2fba1369',
  ],
  [identityGet, identitySignature],
  [
    'GET /v2/email/configuration-sets/recovery-notice/event-destinations',
    '8bc3cd8fa74f8f274f284ab99261534f3ba501d5dbe126cb86f1230cebd5a121',
  ],
  [
    'POST /v2/email/outbound-emails',
    'af359dfb039e2163c1ac30671f3a4c65d241d58a48b877dc50a24fe5d02321af',
  ],
]

// The botocore rule, written independently of the signer under test: quote(path, safe='/~')
// over the wire path, so every byte outside the unreserved set and '/' is escaped again.
function awsCanonicalPath(path: string) {
  let canonical = ''

  for (const byte of Buffer.from(path, 'utf8')) {
    const c = String.fromCharCode(byte)
    const escape = '%' + byte.toString(16).toUpperCase().padStart(2, '0')
    canonical += /[A-Za-z0-9_.~/-]/.test(c) ? c : escape
  }

  return canonical
}

// The signature AWS expects for one SES request from the IMDS fixture role.
function awsSignature(method: string, path: string, sent: Headers, body: string) {
  const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
  const mac = (key: Buffer | string, text: string) =>
    createHmac('sha256', key).update(text, 'utf8').digest()
  const headers = [...sent].filter(([name]) => name !== 'authorization').sort()
  const amzDate = sent.get('x-amz-date')!
  const day = amzDate.slice(0, 8)
  const canonical = [
    method,
    awsCanonicalPath(path),
    '',
    headers.map(([name, value]) => `${name}:${value.trim()}\n`).join(''),
    headers.map(([name]) => name).join(';'),
    digest(body),
  ].join('\n')
  const scope = `${day}/eu-north-1/ses/aws4_request`
  let key = mac('AWS4' + 'a'.repeat(40), day)

  for (const part of ['eu-north-1', 'ses', 'aws4_request']) key = mac(key, part)

  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, digest(canonical)].join('\n')
  return { scope, signature: createHmac('sha256', key).update(toSign, 'utf8').digest('hex') }
}

// One enrollment verification and one notice through the production mail path. AWS refuses a
// request whose signature differs from its own, as it refused hosted enrollment.
async function signedSes(sender: string, now: number) {
  const signed: { request: string; sent: string; expected: string }[] = []
  const { io, state, credentials } = transport(async (url, init) => {
    const { pathname } = new URL(url)
    const headers = new Headers(init.headers)
    const authorization = headers.get('authorization') ?? ''
    const { scope, signature } = awsSignature(
      init.method!,
      pathname,
      headers,
      String(init.body ?? ''),
    )
    const scoped = authorization.startsWith(
      `AWS4-HMAC-SHA256 Credential=ASIA1234567890123456/${scope}, `,
    )
    const sent = scoped ? /, Signature=([0-9a-f]{64})$/.exec(authorization)?.[1] : undefined
    signed.push({ request: `${init.method} ${pathname}`, sent: String(sent), expected: signature })

    if (sent !== signature) {
      return Response.json({ __type: 'SignatureDoesNotMatchException' }, { status: 403 })
    }

    if (pathname.endsWith('/event-destinations')) {
      return Response.json({
        EventDestinations: [{ Enabled: true, MatchingEventTypes: ['DELIVERY'] }],
      })
    }

    if (init.method === 'GET') return Response.json({ VerifiedForSendingStatus: true })

    return Response.json({ MessageId: 'accepted' })
  })
  state.now = now
  const submit = journalMail(
    io,
    credentials,
    sender,
    (action, op, proof) => new URL(`https://demousd.example/recovery#${action}:${op}:${proof}`),
    'recovery-notice',
  )
  const id = '00000000-0000-4000-8000-000000000000'
  const inbox = 'user@example.org'
  const signal = new AbortController().signal
  await submit({ purpose: 'verify-inbox', id, token: '0x' + '07'.repeat(32), inbox }, signal)
  const review = {
    wallet: '0x' + '01'.repeat(20),
    replacement: '0x' + '02'.repeat(20),
    token: '0x' + '03'.repeat(20),
    digest: '0x' + '09'.repeat(32),
    capUnits: '1000000',
    vetoSeconds: 20,
    validAfter: 1,
    validBefore: 301,
  }
  const notice = { purpose: 'notice', id, inbox, vetoToken: '0x' + '08'.repeat(32), review }
  await submit(notice as unknown as Parameters<typeof submit>[0], signal)
  return signed
}

test('every SES request carries the signature AWS computes for it', async () => {

  // The oracle and the production signer both reproduce the recorded botocore signatures.
  const recorded = await signedSes(recordedSender, start)
  assert.deepEqual(
    recorded.map((r) => [r.request, r.sent]),
    sesSignatures,
  )
  assert.deepEqual(
    recorded.map((r) => [r.request, r.expected]),
    sesSignatures,
  )

  // Any valid sender, including escapes and ! or ', at any signing time.
  await fc.assert(
    fc.asyncProperty(
      fc.stringMatching(/^[A-Za-z0-9_+%'!-]{1,24}$/),
      fc.integer({ min: 0, max: 3650 * 86400 }),
      async (local, offsetSeconds) => {
        const sender = `${local}@demousd.example`
        const signed = await signedSes(sender, start + offsetSeconds * 1000)
        assert.equal(signed.length, 5)

        for (const { sent, expected } of signed) assert.equal(sent, expected)

        const identity = signed[0]!.request.slice('GET /v2/email/identities/'.length)
        assert.match(identity, /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+$/)
        assert.equal(decodeURIComponent(identity), sender)
      },
    ),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 32 },
  )
})

// The production evidence reader against a scripted SQS queue. Only a Delivery event published
// by the pinned configuration set for this sender's tagged notice is evidence; every message is
// deleted only after its evidence (if any) is durably recorded.
test('only authenticated SES delivery events become notice evidence', async () => {
  const sender = 'recovery@demousd.example'
  const queueUrl = 'https://sqs.eu-north-1.amazonaws.com/123456789012/recovery-notice-events'
  const pins = { queueUrl, sender, configurationSet: 'recovery-notice' }
  await fc.assert(
    fc.asyncProperty(
      fc.uuid(),
      fc.integer({ min: 0, max: 7 }),
      fc.boolean(),
      async (id, forgery, failRecord) => {
        const inbox = 'Person@Example.org'
        const event = (over: (e: Record<string, any>) => void = () => {}) => {
          const e: Record<string, any> = {
            eventType: 'Delivery',
            mail: {
              source: sender,
              messageId: 'msg-' + id,
              destination: [inbox],
              tags: { 'ses:configuration-set': ['recovery-notice'], 'recovery-intent': [id] },
            },
            delivery: { timestamp: new Date(start).toISOString(), recipients: [inbox] },
          }
          over(e)
          return JSON.stringify(e)
        }
        const forged = [
          event((e) => (e.eventType = 'Send')), // acceptance is not delivery
          event((e) => (e.eventType = 'Bounce')),
          event((e) => (e.mail.tags['ses:configuration-set'] = ['other-set'])),
          event((e) => (e.mail.source = 'attacker@example.org')),
          event((e) => (e.delivery.recipients = ['other@example.org'])),
          event((e) => delete e.mail.tags['recovery-intent']),
          event((e) => (e.mail.tags['recovery-intent'] = [id, id])),
          '{not json',
        ]
        const queue = [forged[forgery]!, event()]
        const deleted: string[] = []
        const recorded = new Map<string, string>()
        const { io, credentials } = transport(async (url, init) => {
          assert.equal(url, 'https://sqs.eu-north-1.amazonaws.com/')
          const headers = new Headers(init.headers)
          const body = JSON.parse(String(init.body))
          assert.equal(body.QueueUrl, queueUrl)
          assert.ok(headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 '))

          if (headers.get('x-amz-target') === 'AmazonSQS.ReceiveMessage') {
            assert.ok(body.MaxNumberOfMessages <= 4)
            const batch = queue.map((Body, i) => ({ Body, ReceiptHandle: 'r' + i }))
            return Response.json({ Messages: batch })
          }

          assert.equal(headers.get('x-amz-target'), 'AmazonSQS.DeleteMessage')
          deleted.push(body.ReceiptHandle)
          return Response.json({})
        })
        const delivered = noticeDeliveries(io, credentials, pins, {
          async record(evidence) {
            if (failRecord) throw new Error('journal unavailable')

            assert.equal(evidence.recipient, inbox.toLowerCase())
            recorded.set(evidence.intentId, evidence.messageId)
          },
          async find(intentId, recipient) {
            assert.equal(recipient, inbox)
            const messageId = recorded.get(intentId)
            return messageId ? { messageId } : null
          },
        })
        const signal = new AbortController().signal

        if (failRecord) {

          // An unrecorded event stays queued for redelivery; it is never deleted or trusted.
          await assert.rejects(delivered({ id, inbox }, signal), /journal unavailable/)
          assert.deepEqual(deleted, ['r0'])
          assert.equal(recorded.size, 0)
          return
        }

        assert.deepEqual(await delivered({ id, inbox }, signal), { deliveryId: 'msg-' + id })
        assert.deepEqual(deleted, ['r0', 'r1'])
        assert.deepEqual([...recorded], [[id, 'msg-' + id]])
        queue.splice(0, 2, forged[forgery]!)
        const other = '00000000-0000-4000-8000-000000000000'
        assert.equal(await delivered({ id: other, inbox }, signal), null)
      },
    ),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 16 },
  )
})
