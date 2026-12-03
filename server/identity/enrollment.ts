import type { Context } from 'hono'
import { requireThat } from '../../chain/deploy/network.ts'
import { lock, type Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { recoveryKey, InvalidRecoveryProof } from '../recovery-credential/index.ts'
import { digest, secret, sessionDigest } from './http.ts'

const audience = 'demoUSD/recovery/enroll/v1'
const operation = /^[\w:./-]{1,256}$/
const lifetimeMs = 60_000

/** Issue on the same-origin wallet side only. Give the recovery worker only `exchange`, never
 * the wallet cookie or a session issuing API. It supplies its own current journal operation ID. */
export function enrollmentBridge(
  db: Database,
  origin: string,
  runtime: Pick<Runtime, 'clock' | 'entropy'>,
) {
  const site = new URL(origin)
  requireThat(site.origin === origin, 'Exact enrollment bridge origin required')
  requireThat(site.hostname.length > 0, 'Enrollment bridge host required')
  const now = () => new Date(runtime.clock.now())

  async function issue(c: Context, operationId: string) {
    const session = sessionDigest(c, 'wallet')

    if (
      !session ||
      !operation.test(operationId) ||
      c.req.method !== 'POST' ||
      c.req.header('Origin') !== origin ||
      c.req.header('Host') !== site.host
    ) {
      throw new InvalidRecoveryProof()
    }

    const value = secret(runtime.entropy)
    requireThat(/^[\w-]{43}$/.test(value), 'Enrollment ticket entropy malformed')
    await db.transaction(async (tx) => {
      await lock(tx, 'recovery:ticket-capacity')
      const at = now()
      requireThat(Number.isFinite(at.getTime()), 'Invalid enrollment timestamp')
      await tx.query('DELETE FROM recovery_enrollment_tickets WHERE expires_at <= $1', [at])
      const { rows } = await tx.query(
        `INSERT INTO recovery_enrollment_tickets(digest,session_digest,operation_id,expires_at)
         SELECT $1,s.digest,$2,least($3,s.expires_at) FROM wallet_sessions s
         JOIN wallet_login_keys c ON c.id=s.credential_id
         WHERE s.digest=$4 AND s.expires_at>$5 AND c.rp_id=$6 AND c.authority='original'
           AND (SELECT count(*) FROM recovery_enrollment_tickets)<1024
         ON CONFLICT DO NOTHING RETURNING digest`,
        [
          digest(`${audience}:${value}`),
          operationId,
          new Date(+at + lifetimeMs),
          session,
          at,
          site.hostname,
        ],
      )

      if (!rows.length) throw new InvalidRecoveryProof()
    })
    return { audience, value }
  }

  async function exchange(operationId: string, ticket: { audience: string; value: string }) {
    if (
      ticket.audience !== audience ||
      !/^[\w-]{43}$/.test(ticket.value) ||
      !operation.test(operationId)
    )
      throw new InvalidRecoveryProof()

    return db.transaction(async (tx) => {
      const at = now()
      const {
        rows: [a],
      } = await tx.query(
        `DELETE FROM recovery_enrollment_tickets t USING wallet_sessions s, credentials c
         WHERE t.digest=$1 AND t.operation_id=$2 AND t.expires_at>$3
           AND s.digest=t.session_digest AND s.expires_at>$3
           AND c.id=s.credential_id AND c.rp_id=$4 AND NOT EXISTS
             (SELECT FROM recovery_submissions r WHERE r.wallet=c.wallet)
         RETURNING c.id,c.public_key,c.rp_id,c.counter,c.wallet`,
        [digest(`${audience}:${ticket.value}`), operationId, at, site.hostname],
      )

      if (!a) throw new InvalidRecoveryProof()

      const key = recoveryKey(a.id, a.public_key, a.rp_id, Number(a.counter))

      if (key.address !== a.wallet) throw new InvalidRecoveryProof()

      return key
    })
  }

  return { issue, exchange }
}
