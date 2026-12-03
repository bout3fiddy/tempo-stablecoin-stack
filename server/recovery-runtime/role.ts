import type { CredentialSource, Credentials } from '../pool-funding/aws.ts'
import { boundedText, type PrivateTransport } from './transport.ts'

const metadata = 'http://169.254.169.254/latest'
const roles = '/meta-data/iam/security-credentials/'
const refreshMarginMs = 300_000

async function refresh(io: PrivateTransport): Promise<Credentials> {
  const signal = io.scheduler.timeout(2000)

  async function request(path: string, token?: string) {
    signal.throwIfAborted()
    const reply = await io.fetch(metadata + path, {
      method: token ? 'GET' : 'PUT',
      headers: token
        ? { 'x-aws-ec2-metadata-token': token }
        : { 'x-aws-ec2-metadata-token-ttl-seconds': '60' },
      redirect: 'error',
      signal,
    })

    if (reply.status !== 200) {
      await reply.body?.cancel()
      throw new Error('Instance metadata unavailable')
    }

    return boundedText(reply, 8192)
  }

  const token = await request('/api/token')

  if (!/^[!-~]{1,512}$/.test(token)) throw new Error('Invalid metadata token')

  const role = (await request(roles, token)).trim()

  if (!/^[\w+=,.@-]{1,64}$/.test(role)) throw new Error('Invalid instance role')

  const value = JSON.parse(await request(roles + role, token))
  const expiresAt = Date.parse(value.Expiration)

  if (
    value.Code !== 'Success' ||
    typeof value.AccessKeyId !== 'string' ||
    !/^[A-Z0-9]{16,128}$/.test(value.AccessKeyId) ||
    typeof value.SecretAccessKey !== 'string' ||
    !/^[!-~]{16,128}$/.test(value.SecretAccessKey) ||
    typeof value.Token !== 'string' ||
    !/^[!-~]{1,6144}$/.test(value.Token) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= io.clock.now() + 30_000
  )
    throw new Error('Invalid instance credentials')

  signal.throwIfAborted()
  return Object.freeze({
    accessKeyId: value.AccessKeyId,
    secretAccessKey: value.SecretAccessKey,
    sessionToken: value.Token,
    expiresAt,
  })
}

// No environment, profile, IMDSv1 or stale-on-error fallback. One in-flight exchange shared by
// all bounded authority operations. Monotonic expiry also caps reuse after a wall clock rollback.
export function recoveryCredentials(io: PrivateTransport): CredentialSource {
  let role: Credentials | undefined
  let refreshAt = 0
  let pending: Promise<Credentials> | undefined
  return async () => {
    if (
      role?.expiresAt &&
      role.expiresAt > io.clock.now() + refreshMarginMs &&
      io.clock.monotonic() < refreshAt
    )
      return role

    if (!pending) {
      role = undefined
      pending = refresh(io)
        .then((result) => {
          role = result
          refreshAt = io.clock.monotonic() + refreshMarginMs
          return result
        })
        .catch(() => {
          throw new Error('Recovery role unavailable')
        })
        .finally(() => {
          pending = undefined
        })
    }

    return pending
  }
}
