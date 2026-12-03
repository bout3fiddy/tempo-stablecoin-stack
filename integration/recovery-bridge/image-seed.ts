// Disposable historical input only. Run in a separate container with no app ledger, TLS leaf,
// session issuer or fee key. Import through the same-client fence; do not disable SQL triggers.
import assert from 'node:assert/strict'
import { keccak256 } from 'viem'
import { system } from '../../shared/runtime/index.ts'
import { vetoDelayMs } from '../../shared/protocol/recovery-service.ts'
import { commitment } from '../../server/recovery-store/contract.ts'
import { recoveryDatabase } from '../../server/recovery-store/database.ts'
import { revisionFence } from '../../server/recovery-runtime/revision.ts'
import { recoveryCredentials } from '../../server/recovery-runtime/role.ts'
import { recoveryRds } from '../../server/recovery-runtime/rds.ts'
import type { MatureSource } from './image-history.ts'

async function seed() {
  const { op, review, bytes, hash, blockHash, bearer }: MatureSource = JSON.parse(
    system.files.read('/fixture/history', 65536).toString(),
  )
  assert.equal(keccak256(bytes), hash)
  const io = { fetch, clock: system.clock, scheduler: system.scheduler }
  const credentials = recoveryCredentials(io)
  const rds = recoveryRds(system, credentials)
  const connection = {
    host: rds.host,
    port: rds.port,
    user: rds.user,
    ca: rds.ssl.ca,
    getAuthToken: rds.password,
  }
  const fence = revisionFence(
    io,
    credentials,
    { table: 'fixture', resourceId: 'db-TEST', generation: 1n },
    connection,
  )
  const db = recoveryDatabase(Object.freeze({ ...connection, beforeCommit: fence.beforeCommit }))

  try {
    await fence.verifyCommitBoundary()
    await fence.current()
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO recovery.enrollment(wallet,epoch,generation,chain_id,holder,cosigner,
        config,inbox,verified) VALUES($1,1,1,42431,$2,$3,$4,$5,false)`,
        [op.wallet, op.keys.H!.address, review.cosigner.toLowerCase(), op.config, op.inbox],
      )

      for (const parent of [true, false]) {
        await tx.query(
          `INSERT INTO recovery.operation(id,bearer,locator,bridge_id,source,generation,
          wallet,inbox,epoch,config,phase,keys,inbox_verified,expires_ms,review,approval,possession)
          VALUES($1,$2,$3,$4,$5,1,$6,$7,1,$8,$9,$10,true,$11,$12,$13,$14)`,
          [
            parent ? op.source : op.id,
            parent ? keccak256(bearer) : commitment(`demoUSD/recovery/1/operation/${bearer}`),
            parent ? keccak256(keccak256(bearer)) : null,
            parent ? system.entropy.uuid() : null,
            parent ? null : op.source,
            op.wallet,
            op.inbox,
            op.config,
            parent ? 'used' : 'limited',
            op.keys,
            review.validBefore * 1000,
            parent ? null : review,
            parent ? null : op.approval,
            parent ? null : op.possession,
          ],
        )
      }

      await tx.query(
        `INSERT INTO recovery.intent(id,wallet,epoch,generation,config,chain_id,digest,
        replacement,expires_ms,earliest_ms,requested_ms,wait_ms,material,state,delivery_hash,
        not_before_ms,final_bytes,tx_hash,block_hash,block_number)
        VALUES ($1,$2,1,1,$3,42431,$4,$5,$6,$7,$8,$9,$10,'finalized',$11,$7,$12,$13,$14,1)`,
        [
          op.id,
          op.wallet,
          op.config,
          review.digest,
          op.keys.B!.address,
          review.validBefore * 1000,
          review.validAfter * 1000,
          review.validAfter * 1000 - vetoDelayMs - 900000,
          vetoDelayMs,
          op.approval,
          keccak256(bearer),
          bytes,
          hash,
          blockHash,
        ],
      )
    })
  } finally {
    await Promise.all([fence.close(), db.close()])
  }
}

try {
  await seed()
} catch {
  system.halt(1, 'Historical input was not imported')
}
