import { Hono, type MiddlewareHandler } from 'hono'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { blobLimit, jsonObject, type AuthEnv } from '../identity/http.ts'
import { inboxWitness } from '../recovery-bridge/inbox.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import { sessionIssuer } from '../recovery-bridge/session.ts'
import { rpId, site, type PublicPins } from '../recovery-bridge/protocol.ts'

export function walletRecoveryRoutes(
  db: Database,
  runtime: Runtime,
  deployment: PublicPins,
  requireWallet: MiddlewareHandler<AuthEnv>,
) {
  const app = new Hono<AuthEnv>()
  const issue = sessionIssuer(db, runtime, deployment)

  // Issuer availability only. Never issue a bridge on a GET or imply that an email was delivered.
  app.get('/api/identity/recovery-bridge', requireWallet, async (c) => {
    if (c.req.header('Host') !== rpId || c.get('walletAuthority') !== 'original') {
      return c.json({ available: false }, 403)
    }

    const { rows } = await db.transaction((tx) =>
      tx.query(
        `SELECT 1 FROM credentials c
      WHERE c.wallet=$1 AND NOT EXISTS (SELECT FROM recovery_signers h WHERE h.wallet=c.wallet)
      AND NOT EXISTS (SELECT FROM recovery_submissions s WHERE s.wallet=c.wallet)`,
        [c.get('wallet')],
      ),
    )
    return c.json({ available: rows.length === 1 })
  })
  app.post('/api/identity/recovery-bridge', requireWallet, blobLimit, async (c) => {
    const input = await jsonObject(c)

    if (
      !input ||
      Object.keys(input).length !== 1 ||
      typeof input.inbox !== 'string' ||
      !validMailbox(input.inbox)
    )
      return c.json({ error: 'Expected one inbox' }, 400)

    return c.json(await issue(c, input.inbox))
  })
  const witness = inboxWitness(db, runtime, deployment)
  app.post('/api/identity/recovery-inbox', blobLimit, async (c) => {
    const input = await jsonObject(c)

    if (
      c.req.header('Origin') !== site ||
      c.req.header('Host') !== rpId ||
      !input ||
      Object.keys(input).length !== 2 ||
      typeof input.id !== 'string' ||
      typeof input.token !== 'string'
    ) {
      return c.json({}, 400)
    }

    await witness.acceptInbox(input.id, input.token)
    return c.json({ received: true })
  })
  return app
}
