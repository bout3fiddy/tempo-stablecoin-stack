import type { Database } from '../../db/index.ts'
import { operationRef } from '../../shared/protocol/reference.ts'
import type { Deployment } from '../main/ports.ts'

// Run after deployment identity is checked, before starting either signer. Admission caps
// open obligations at 256. Preserve old signed work and leave an occupied issuer nonce fenced.
export async function quarantineFunding(db: Database, p: Deployment) {
  await db.transaction(async (tx) => {
    const { rows } = await tx.query(
      `SELECT o.id,o.reference FROM operations o JOIN funded_obligations f
      ON f.operation_id=o.id WHERE f.minted_event_id IS NULL AND o.chain_id=$1 AND o.controller=$2
      AND o.token=$3 ORDER BY o.id LIMIT 257 FOR UPDATE OF f`,
      [p.chainId, p.controller.toLowerCase(), p.token.toLowerCase()],
    )

    if (rows.length > 256)
      throw new Error('Funded backlog exceeds admission limit; review required')

    for (const row of rows) {
      if (row.reference === operationRef(p.chainId, p.controller, 'deposit', row.id)) continue

      await tx.query(
        `INSERT INTO incompatible_funding(operation_id) VALUES($1) ON CONFLICT DO NOTHING`,
        [row.id],
      )
    }
  })
}
