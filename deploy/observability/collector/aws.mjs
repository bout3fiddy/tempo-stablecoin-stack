import { createHash, createHmac } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

const invalid = () => new Error('Diagnostic destination unavailable')
const group = '/demousd/diagnostics'
const stream = 'structured'

export function destination({ DIAG_REGION: region, DIAG_ACCOUNT: account, ...env }) {
  if (!/^(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-[0-9]+$/.test(region) || !/^\d{12}$/.test(account))
    throw invalid()

  const role = `demousd-diagnostic-writer-${region}`

  if (
    env.DIAG_GROUP_ARN !== `arn:aws:logs:${region}:${account}:log-group:${group}` ||
    env.DIAG_WRITER_ARN !== `arn:aws:iam::${account}:role/${role}`
  )
    throw invalid()

  return {
    region,
    host: `logs.${region}.amazonaws.com`,
    sessionArn: `arn:aws:sts::${account}:assumed-role/${role}/demousd-collector`,
  }
}

// The host atomically replaces session files. Limit both local inputs before decoding.
function readBounded(path, limit) {
  const fd = openSync(path, 'r')

  try {
    const buffer = Buffer.allocUnsafe(limit + 1)
    const size = readSync(fd, buffer, 0, buffer.length, 0)

    if (size === buffer.length) throw invalid()

    return buffer.toString('utf8', 0, size)
  } finally {
    closeSync(fd)
  }
}

export function readDestination(path = '/diagnostics.env') {
  const lines = readBounded(path, 1024).split('\n')

  if (lines.pop() !== '' || lines.length !== 4) throw invalid()

  const env = Object.create(null)

  for (const line of lines) {
    const parts = line.split('=')

    if (parts.length !== 2 || Object.hasOwn(env, parts[0])) throw invalid()

    env[parts[0]] = parts[1]
  }

  return destination(env)
}

export function session(config, path = '/writer/session') {
  const doc = JSON.parse(readBounded(path, 32768))
  const c = doc.Credentials

  if (doc.AssumedRoleUser?.Arn !== config.sessionArn) throw invalid()

  if (!(Date.parse(c.Expiration) > Date.now())) throw invalid()

  const values = [c.AccessKeyId, c.SecretAccessKey, c.SessionToken]

  if (!values.every((v) => typeof v === 'string' && v.length && !/[^!-~]/.test(v))) throw invalid()

  return c
}

const hash = (s) => createHash('sha256').update(s).digest('hex')
const mac = (key, s) => createHmac('sha256', key).update(s).digest()

// SigV4 for exactly one AWS JSON operation: HTTPS POST / with empty query, no user-supplied host.
export function sign({ region, host }, credentials, body, date) {
  const time = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const day = time.slice(0, 8)
  const scope = `${day}/${region}/logs/aws4_request`
  const headers = {
    'content-type': 'application/x-amz-json-1.1',
    host,
    'x-amz-date': time,
    'x-amz-security-token': credentials.SessionToken,
    'x-amz-target': 'Logs_20140328.PutLogEvents',
  }
  const names = Object.keys(headers).sort()
  const signed = names.join(';')
  const lines = names.map((name) => `${name}:${headers[name]}\n`).join('')
  const canonical = `POST\n/\n\n${lines}\n${signed}\n${hash(body)}`
  const stringToSign = `AWS4-HMAC-SHA256\n${time}\n${scope}\n${hash(canonical)}`
  const dateKey = mac(`AWS4${credentials.SecretAccessKey}`, day)
  const key = mac(mac(mac(dateKey, region), 'logs'), 'aws4_request')
  const signature = mac(key, stringToSign).toString('hex')
  const credential = `${credentials.AccessKeyId}/${scope}`
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${credential}, ` +
    `SignedHeaders=${signed}, Signature=${signature}`
  return headers
}

export function writer(config, readSession = session, request = fetch, timeoutMs = 3000) {
  return async (batch) => {
    const body = JSON.stringify({ logGroupName: group, logStreamName: stream, logEvents: batch })
    const headers = sign(config, readSession(config), body, new Date())
    const response = await request(`https://${config.host}/`, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })

    // Never deserialize or report remote errors. AWS can reject records even on HTTP 200.

    if (response.status !== 200) {
      await response.body?.cancel()
      throw invalid()
    }

    const chunks = []
    let size = 0

    for await (const chunk of response.body) {
      size += chunk.length

      if (size > 8192) throw invalid()

      chunks.push(chunk)
    }

    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))

    if (!result || Array.isArray(result) || typeof result !== 'object') throw invalid()

    if (result.rejectedLogEventsInfo) throw invalid()
  }
}
