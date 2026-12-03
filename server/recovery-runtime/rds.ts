import { createHash, createHmac, X509Certificate } from 'node:crypto'
import type { Clock, Runtime } from '../../shared/runtime/index.ts'
import type { CredentialSource } from '../pool-funding/aws.ts'

const region = 'eu-north-1'
const user = 'recovery_service'
const caPath = '/etc/recovery/rds-ca.pem'
const endpoint = /^[a-z0-9-]{1,63}\.[a-z0-9]{1,63}\.eu-north-1\.rds\.amazonaws\.com$/
const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest()
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  )

// RDS IAM is query-authenticated SigV4 with host as the ONLY signed header, not an Authorization
// header or a reusable password in a connection URL. pg calls this once on each new backend.
function iamPassword(host: string, clock: Pick<Clock, 'now'>, credentials: CredentialSource) {
  return async () => {
    const role = await credentials()
    const now = clock.now()

    if (!role.sessionToken || !role.expiresAt || role.expiresAt <= now + 30_000) {
      throw new Error('Recovery database role expired')
    }

    const timestamp = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '')
    const day = timestamp.slice(0, 8)
    const scope = `${day}/${region}/rds-db/aws4_request`
    const query = Object.entries({
      Action: 'connect',
      DBUser: user,
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${role.accessKeyId}/${scope}`,
      'X-Amz-Date': timestamp,
      'X-Amz-Expires': '900',
      'X-Amz-Security-Token': role.sessionToken,
      'X-Amz-SignedHeaders': 'host',
    })
      .map(([k, v]) => `${k}=${encode(v)}`)
      .join('&')
    const canonical = ['GET', '/', query, `host:${host}:5432\n`, 'host', hash('')].join('\n')
    const key = hmac(
      hmac(hmac(hmac(`AWS4${role.secretAccessKey}`, day), region), 'rds-db'),
      'aws4_request',
    )
    const signature = hmac(key, ['AWS4-HMAC-SHA256', timestamp, scope, hash(canonical)].join('\n'))
    return `${host}:5432/?${query}&X-Amz-Signature=${signature.toString('hex')}`
  }
}

export function recoveryRds(
  runtime: Pick<Runtime, 'env' | 'files' | 'clock'>,
  credentials: CredentialSource,
) {
  const { env } = runtime
  const host = env.PGHOST

  if (
    !host ||
    !endpoint.test(host) ||
    env.PGPORT !== '5432' ||
    env.AWS_REGION !== region ||
    env.PGUSER !== user ||
    env.PGDATABASE !== 'demousd_recovery' ||
    env.PGSSLMODE !== 'verify-full' ||
    env.PGSSLROOTCERT !== caPath
  ) {
    throw new Error('Invalid recovery RDS configuration')
  }

  const ca = runtime.files.read(caPath, 262144).toString('ascii')

  if (!new X509Certificate(ca).ca) throw new Error('Invalid recovery RDS CA')

  return {
    host,
    port: 5432 as const,
    user,
    database: 'demousd_recovery' as const,
    ssl: { ca, servername: host, rejectUnauthorized: true as const },
    password: iamPassword(host, runtime.clock, credentials),
  }
}
