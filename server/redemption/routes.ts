import { Hono, type MiddlewareHandler } from 'hono'
import type { Database } from '../../db/index.ts'
import type { AuthEnv } from '../identity/http.ts'
import { uuidPattern } from '../payments/terms.ts'

/** Additive to createPaymentRoutes: no duplicate write routes, signer or bank control in HTTP. */
export function redemptionRoutes(db: Database, requireWallet: MiddlewareHandler<AuthEnv>) {
  const app = new Hono<AuthEnv>()
  app.get('/api/redemptions/:id', requireWallet, async (c) => {
    const id = c.req.param('id')

    if (!uuidPattern.test(id)) return c.json({ error: 'Redemption not found' }, 404)

    const {
      rows: [row],
    } = await db.transaction((tx) =>
      tx.query(
        `SELECT o.id,o.owner,o.reference,
      o.alias,o.cents::text,o.units::text,o.chain_id::text AS "chainId",o.token,o.controller,
      o.state AS "operationState",e.tx_hash AS hash,e.block_number::text AS block,e.block_hash
      AS "blockHash",p.burn_event_id::text AS "burnEventId",p.redeem_event_id::text
      AS "redeemEventId",b.id AS "bankReceiptId",CASE WHEN b.id IS NOT NULL THEN 'paid'
      WHEN p.operation_id IS NOT NULL THEN 'burned' ELSE 'no payable' END AS payout
      FROM operations o LEFT JOIN burn_payables p ON p.operation_id=o.id
      LEFT JOIN finalized_events e ON e.id=p.burn_event_id LEFT JOIN bank_movements b
      ON b.operation_id=p.operation_id AND b.kind='redemption'
      WHERE o.id=$1 AND o.owner=$2 AND o.kind='redemption'`,
        [id, c.get('wallet')],
      ),
    )
    return row ? c.json(row) : c.json({ error: 'Redemption not found' }, 404)
  })
  app.onError((_e, c) => c.json({ error: 'Redemption status unavailable' }, 503))
  return app
}
