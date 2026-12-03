import { isDeepStrictEqual } from 'node:util'
import type { Sql } from '../../db/index.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import { matchedMint } from '../chain/finality.ts'
import type { Deployment, Receipt } from '../main/ports.ts'
import { tokenUnits } from '../../shared/units.ts'

// Called only for decoded native Mint/Burn and controller Minted logs of canonical receipts.
// Never update historical events or change the controller-event FK on the original obligation.
export async function projectLegacyEvent(
  tx: Sql,
  p: Deployment,
  r: Receipt,
  index: number,
  kind: 'mint' | 'Minted' | 'burn',
  canonical: object,
  original?: object,
) {
  const emitter = kind === 'Minted' ? p.controller : p.token
  const {
    rows: [e],
  } = await tx.query(
    `SELECT e.id,e.event_type,e.fields,e.operation_id,o.reference,o.recipient,o.units,
    m.id AS controller_id,m.log_index AS controller_index,m.fields AS controller_fields
    FROM finalized_events e LEFT JOIN operations o ON o.id=e.operation_id
    LEFT JOIN funded_obligations f ON f.operation_id=o.id LEFT JOIN finalized_events m
    ON m.id=f.minted_event_id AND m.event_type='Minted' AND m.chain_id=e.chain_id
    AND m.emitter=o.controller AND m.tx_hash=e.tx_hash AND m.block_hash=e.block_hash
    AND m.block_number=e.block_number WHERE e.chain_id=$1 AND e.emitter=$2 AND e.tx_hash=$3
    AND e.log_index=$4 AND e.block_number=$5 AND e.block_hash=$6 AND (e.event_type=$7 AND
    ($7<>'mint' OR e.fields ? 'ref'))`,
    [
      p.chainId,
      emitter.toLowerCase(),
      r.transactionHash,
      index,
      String(r.blockNumber),
      r.blockHash,
      kind === 'mint' ? 'mint' : kind === 'Minted' ? 'unmatchedMint' : 'unmatchedBurn',
    ],
  )

  if (!e) return false

  let expected = original

  if (kind === 'mint') {
    requireThat(e.controller_id && r.status === 'success', 'Unlinked historical mint')
    const terms = { ref: e.reference, recipient: e.recipient, units: tokenUnits(BigInt(e.units)) }
    const pair = matchedMint(p, terms, r)
    expected = { ...terms, units: String(terms.units) }
    requireThat(
      pair.controllerIndex === e.controller_index &&
        pair.mintIndex === index &&
        isDeepStrictEqual(e.controller_fields, expected),
      'Conflicting historical mint pair',
    )
  } else requireThat(!e.operation_id && r.status === 'success', 'Conflicting unmatched event')

  requireThat(isDeepStrictEqual(e.fields, expected), 'Conflicting historical event fields')
  await tx.query(
    `INSERT INTO verified_legacy_events VALUES ($1,$2,$3,$4)
    ON CONFLICT(event_id) DO NOTHING`,
    [e.id, kind, JSON.stringify(canonical), e.controller_id],
  )
  const verified = await tx.query(
    `SELECT FROM verified_legacy_events WHERE event_id=$1
    AND event_type=$2 AND fields=$3 AND controller_event_id IS NOT DISTINCT FROM $4`,
    [e.id, kind, JSON.stringify(canonical), e.controller_id],
  )
  requireThat(verified.rows.length, 'Conflicting canonical projection')
  return true
}
