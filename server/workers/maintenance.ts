import type { Database } from '../../db/index.ts'
import type { Entropy } from '../../shared/runtime/index.ts'
import type { Deployment } from '../main/ports.ts'
import { outbox } from '../storage/outbox.ts'
import { scanner, type LogSource } from './reconcile.ts'

// Snapshot the target once. Only scanner() advances SQL, in its normal page transaction with
// receipt reconciliation. A completed activity page without a certified settlement cut is not
// ordinary budget exhaustion (e.g. an unresolved gap behind the scanner).
export async function replayPages(
  db: Database,
  p: Deployment,
  source: LogSource,
  entropy: Pick<Entropy, 'uuid'>,
) {
  const { reconcile } = outbox(db, p, source, {}, () => entropy.uuid())
  const target = await source.head()
  const scan = scanner(db, p, source, reconcile)

  for (let page = 0; page < 16; page++) {
    const committed = await scan()
    const { rows } = await db.transaction((tx) =>
      tx.query(
        `SELECT (SELECT block_number FROM scan_cursors WHERE chain_id=$1 AND emitter=$2
          AND stream='settlement') AS settled, (SELECT block_number FROM scan_cursors
          WHERE chain_id=$1 AND emitter=$3 AND stream='activity') AS indexed`,
        [p.chainId, p.controller.toLowerCase(), p.token.toLowerCase()],
      ),
    )

    const { settled, indexed } = rows[0]!

    if (indexed !== settled) throw new Error('Uncertified scan progress')

    if (settled != null && BigInt(settled) >= target) return 'caught-up' as const

    if (!committed) throw new Error('Scanner made no progress toward target')
  }

  return 'budget-exhausted' as const
}
