import { createHash, createHmac } from 'node:crypto'
import { BrokerBusy, BrokerRefusedInvoke, type BrokerInvoke } from './contract.ts'
import type { RecordStore } from './journal.ts'

/**
 * The AWS calls the pool funding broker and its host relay make, signed with Signature Version 4
 * over an injected fetch and clock, without an SDK dependency: KMS GetPublicKey and Sign for the
 * float key, DynamoDB transactions for the journal, Lambda Invoke for the pinned broker version,
 * and credentials from the Lambda environment or the EC2 instance metadata service.
 */

export type Credentials = {
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string | null

  /** Wall-clock milliseconds after which the credentials must be refreshed; null: never. */
  expiresAt: number | null
}

export type CredentialSource = () => Promise<Credentials>

export type FetchResponse = {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<FetchResponse>

export type AwsDeps = {
  region: string
  credentials: CredentialSource
  fetch: Fetch

  /** Wall-clock milliseconds. */
  now: () => number
  timeout: (ms: number) => AbortSignal
}

/** An AWS error reply; `type` is the error name without its namespace. */
export class AwsError extends Error {
  readonly type: string
  readonly status: number

  constructor(type: string, status: number, message: string) {
    super(`${type}: ${message}`.slice(0, 300))
    this.type = type
    this.status = status
  }
}

const requestTimeoutMs = 10_000
const maxResponseBytes = 65_536

/**
 * A broker invoke waits past the function's own 30-second timeout, so a reply that exists is
 * read instead of abandoned as unknown. The relay serializes invokes, so this also bounds how
 * long a queued request waits for its turn.
 */
export const invokeTimeoutMs = 35_000
const regionPattern = /^[a-z]{2}(?:-[a-z]+)+-\d$/

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const hmac = (key: Buffer | string, text: string) =>
  createHmac('sha256', key).update(text, 'utf8').digest()

// A wire path: RFC 3986 unreserved characters and uppercase %XX escapes in nonempty segments.
const wirePath = /^(?:\/|(?:\/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)+\/?)$/
const dotSegment = /\/\.\.?(?:\/|$)/

/**
 * The SigV4 canonical URI of a non-S3 service: each segment of the wire path URI-encoded again.
 * The wire path holds only unreserved characters, '/' and escapes, so only '%' changes. Botocore
 * (the AWS CLI) and AWS sign `/v2/email/identities/a%40b.c` as `/v2/email/identities/a%2540b.c`.
 */
function canonicalUri(path: string) {
  if (!wirePath.test(path) || dotSegment.test(path)) throw new Error('SigV4 path')

  const canonical = path.replaceAll('%', '%25')

  // Decoding the canonical form once must return the wire path exactly.
  if (decodeURIComponent(canonical) !== path) throw new Error('SigV4 canonical path')

  return canonical
}

/**
 * The SigV4 Authorization header for one request to a non-S3 service. `path` is the encoded
 * path sent on the wire; `headers` are lowercase names and must include host and x-amz-date;
 * `query` is already canonical (sorted, URI-encoded).
 */
export function authorization(input: {
  method: string
  path: string
  query: string
  headers: Record<string, string>
  body: string
  service: string
  region: string
  credentials: Credentials
}) {
  const names = Object.keys(input.headers).sort()

  if (!names.includes('host') || !names.includes('x-amz-date'))
    throw new Error('SigV4 needs host and x-amz-date')

  if (names.some((name) => name !== name.toLowerCase())) throw new Error('SigV4 header case')

  // S3 canonicalizes the path once; nothing here signs for S3.
  if (input.service === 's3') throw new Error('SigV4 service')

  const amzDate = input.headers['x-amz-date']!
  const day = amzDate.slice(0, 8)
  const canonicalHeaders = names
    .map((name) => `${name}:${input.headers[name]!.trim().replace(/\s+/g, ' ')}\n`)
    .join('')
  const signedHeaders = names.join(';')
  const canonical = [
    input.method,
    canonicalUri(input.path),
    input.query,
    canonicalHeaders,
    signedHeaders,
    sha256(input.body),
  ].join('\n')
  const scope = `${day}/${input.region}/${input.service}/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  const dayKey = hmac(`AWS4${input.credentials.secretAccessKey}`, day)
  const regionKey = hmac(dayKey, input.region)
  const serviceKey = hmac(regionKey, input.service)
  const signingKey = hmac(serviceKey, 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(toSign, 'utf8').digest('hex')
  return (
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`
  )
}

const amzDateOf = (ms: number) => new Date(ms).toISOString().replace(/[:-]|\.\d{3}/g, '')

/** One signed HTTPS request to a regional AWS endpoint. */
async function signedRequest(
  deps: AwsDeps,
  request: {
    service: string
    path: string
    query: string
    headers: Record<string, string>
    body: string
    timeoutMs?: number
  },
) {
  if (!regionPattern.test(deps.region)) throw new Error('Invalid AWS region')

  const credentials = await deps.credentials()
  const host = `${request.service}.${deps.region}.amazonaws.com`
  const headers: Record<string, string> = {
    ...request.headers,
    host,
    'x-amz-date': amzDateOf(deps.now()),
    ...(credentials.sessionToken && { 'x-amz-security-token': credentials.sessionToken }),
  }
  headers.authorization = authorization({
    method: 'POST',
    path: request.path,
    query: request.query,
    headers,
    body: request.body,
    service: request.service,
    region: deps.region,
    credentials,
  })

  // fetch derives Host from the URL; the signed value is the same.
  const sent = Object.fromEntries(Object.entries(headers).filter(([name]) => name !== 'host'))
  const url = `https://${host}${request.path}${request.query ? `?${request.query}` : ''}`
  const response = await deps.fetch(url, {
    method: 'POST',
    headers: sent,
    body: request.body,
    signal: deps.timeout(request.timeoutMs ?? requestTimeoutMs),
  })
  const text = await response.text()

  if (Buffer.byteLength(text) > maxResponseBytes) throw new Error('AWS response too large')

  return { response, text }
}

/** An AWS JSON-protocol call (KMS 1.1, DynamoDB 1.0). Throws AwsError on an error reply. */
export async function awsJson(
  deps: AwsDeps,
  service: 'kms' | 'dynamodb' | 'sqs',
  target: string,
  payload: object,
) {
  const version = service === 'kms' ? '1.1' : '1.0'
  const { response, text } = await signedRequest(deps, {
    service,
    path: '/',
    query: '',
    headers: { 'content-type': `application/x-amz-json-${version}`, 'x-amz-target': target },
    body: JSON.stringify(payload),
  })
  const value = text ? JSON.parse(text) : {}

  if (response.status !== 200) {
    const type = String(value.__type ?? 'UnknownError')
      .split('#')
      .at(-1)!
    throw new AwsError(type, response.status, String(value.message ?? value.Message ?? ''))
  }

  return value as Record<string, unknown>
}

// ---------------------------------------------------------------- KMS

/** The broker's float key: a non-exportable secp256k1 KMS key used for Sign only. */
export function kmsFloatKey(deps: AwsDeps, keyId: string) {
  if (!/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/.test(keyId))
    throw new Error('Expected a KMS key ARN')

  return {
    async publicKey() {
      const reply = await awsJson(deps, 'kms', 'TrentService.GetPublicKey', { KeyId: keyId })

      if (reply.KeySpec !== 'ECC_SECG_P256K1' || reply.KeyUsage !== 'SIGN_VERIFY')
        throw new Error('The float key is not a secp256k1 signing key')

      return Uint8Array.from(Buffer.from(String(reply.PublicKey), 'base64'))
    },

    async sign(digest: Uint8Array) {
      if (digest.length !== 32) throw new Error('Expected a 32-byte digest')

      const reply = await awsJson(deps, 'kms', 'TrentService.Sign', {
        KeyId: keyId,
        Message: Buffer.from(digest).toString('base64'),
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256',
      })
      return Uint8Array.from(Buffer.from(String(reply.Signature), 'base64'))
    },
  }
}

// ---------------------------------------------------------------- DynamoDB

/** The journal's records in one DynamoDB table keyed by `pk`, with `version` and `body`. */
export function dynamoRecords(deps: AwsDeps, table: string): RecordStore {
  if (!/^[A-Za-z0-9_.-]{3,255}$/.test(table)) throw new Error('Invalid table name')

  return {
    async read(keys) {
      if (keys.length < 1 || keys.length > 2) throw new Error('Read one or two records')

      const reply = await awsJson(deps, 'dynamodb', 'DynamoDB_20120810.TransactGetItems', {
        TransactItems: keys.map((key) => ({ Get: { TableName: table, Key: { pk: { S: key } } } })),
      })
      const responses = reply.Responses as { Item?: Record<string, { S?: string; N?: string }> }[]

      if (!Array.isArray(responses) || responses.length !== keys.length)
        throw new Error('Unexpected DynamoDB read')

      const found = new Map<string, { version: number; body: string }>()
      responses.forEach((response, index) => {
        const item = response.Item

        if (!item || !Object.keys(item).length) return

        const version = Number(item.version?.N)

        if (item.pk?.S !== keys[index] || !Number.isSafeInteger(version) || version < 1)
          throw new Error('Unexpected DynamoDB record')

        found.set(keys[index]!, { version, body: String(item.body?.S) })
      })
      return found
    },

    async write(entries) {
      if (entries.length < 1 || entries.length > 2) throw new Error('Write one or two records')

      const items = entries.map((entry) => {
        if (!Number.isSafeInteger(entry.expected) || entry.expected < 0)
          throw new Error('Invalid expected version')

        const fresh = entry.expected === 0
        return {
          Put: {
            TableName: table,
            Item: {
              pk: { S: entry.key },
              version: { N: String(entry.expected + 1) },
              body: { S: entry.body },
            },
            ConditionExpression: fresh ? 'attribute_not_exists(pk)' : 'version = :expected',
            ...(!fresh && {
              ExpressionAttributeValues: { ':expected': { N: String(entry.expected) } },
            }),
          },
        }
      })

      try {
        await awsJson(deps, 'dynamodb', 'DynamoDB_20120810.TransactWriteItems', {
          TransactItems: items,
        })
        return true
      } catch (error) {

        // A cancelled transaction wrote nothing; anything else is unknown and propagates.
        if (error instanceof AwsError && error.type === 'TransactionCanceledException') return false

        throw error
      }
    },
  }
}

// ---------------------------------------------------------------- Lambda Invoke

/** Invokes exactly one published version of the broker function (see BrokerInvoke). */
export function lambdaInvoke(deps: AwsDeps, functionName: string, version: string): BrokerInvoke {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(functionName) || !/^[1-9]\d{0,9}$/.test(version))
    throw new Error('Expected a function name and a published version')

  return async function invoke(payload: string) {
    const { response, text } = await signedRequest(deps, {
      service: 'lambda',
      path: `/2015-03-31/functions/${functionName}/invocations`,
      query: `Qualifier=${version}`,
      headers: {
        'content-type': 'application/json',
        'x-amz-invocation-type': 'RequestResponse',
      },
      body: payload,
      timeoutMs: invokeTimeoutMs,
    })

    if (response.status === 429) throw new BrokerBusy('Pool funding broker busy')

    if (response.status >= 400 && response.status < 500)
      throw new BrokerRefusedInvoke(`Broker invoke refused (${response.status})`)

    if (response.status !== 200 || response.headers.get('x-amz-function-error'))
      throw new Error('Broker outcome unknown')

    return text
  }
}

// ---------------------------------------------------------------- credentials

/** Fixed credentials, such as the Lambda execution role's from its environment. */
export function fixedCredentials(credentials: Credentials): CredentialSource {
  if (!credentials.accessKeyId || !credentials.secretAccessKey)
    throw new Error('Missing AWS credentials')

  return async () => credentials
}

const metadata = 'http://169.254.169.254/latest'

/**
 * The EC2 instance profile's credentials through IMDSv2, cached until five minutes before they
 * expire. Only a host process can reach the service (the instance's hop limit is 1).
 */
export function instanceCredentials(deps: Pick<AwsDeps, 'fetch' | 'now' | 'timeout'>) {
  let cached: Credentials | null = null

  async function read(path: string, token: string) {
    const response = await deps.fetch(`${metadata}${path}`, {
      method: 'GET',
      headers: { 'x-aws-ec2-metadata-token': token },
      signal: deps.timeout(2_000),
    })
    const text = await response.text()

    if (response.status !== 200 || text.length > 4_096) throw new Error('Instance metadata')

    return text
  }

  return async function credentials(): Promise<Credentials> {
    if (cached && cached.expiresAt !== null && cached.expiresAt - 300_000 > deps.now())
      return cached

    const tokenResponse = await deps.fetch(`${metadata}/api/token`, {
      method: 'PUT',
      headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '300' },
      signal: deps.timeout(2_000),
    })
    const token = await tokenResponse.text()

    if (tokenResponse.status !== 200 || !token || token.length > 512)
      throw new Error('Instance metadata token')

    const role = (await read('/meta-data/iam/security-credentials/', token)).split('\n')[0]!

    if (!/^[\w+=,.@-]{1,64}$/.test(role)) throw new Error('Instance profile role')

    const value = JSON.parse(await read(`/meta-data/iam/security-credentials/${role}`, token))
    const expiresAt = Date.parse(String(value.Expiration))

    if (value.Code !== 'Success' || !Number.isFinite(expiresAt))
      throw new Error('Instance profile credentials')

    cached = {
      accessKeyId: String(value.AccessKeyId),
      secretAccessKey: String(value.SecretAccessKey),
      sessionToken: String(value.Token),
      expiresAt,
    }
    return cached
  }
}
