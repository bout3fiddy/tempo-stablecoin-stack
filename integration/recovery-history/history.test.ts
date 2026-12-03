import assert from 'node:assert/strict'
import test from 'node:test'
import { toHex } from 'viem'
import { testDatabase } from '../../db/test-database.ts'
import { recoveryRotation } from '../../server/identity/rotation.ts'
import { recoverySponsor } from '../../server/relay/recovery-update.ts'
import { recoveryDelivery } from '../../server/submission/recovery.ts'
import { sponsorKey } from '../../sim/sponsored/world.ts'
import { policy } from '../recovery-relay/world.ts'
import { reviewed } from './replacement.ts'

// Real SQL, possession proofs, sealed packet, sponsor and rotation. No archive or index schema.
test('old wallet: replace and activate by finalized authority without grant history', async (t) => {
  const { db, close } = await testDatabase()
  t.after(close)
  const w = await reviewed(db)
  const { client, history, store, approvals, wallet, grant, pins } = w
  const { clock } = history
  const id = w.update.id
  const sign = recoverySponsor(client, clock, policy, pins, sponsorKey, store.restart())
  history.activeDailyKey = true
  await assert.rejects(sign(id, approvals), /Rejected recovery sponsorship/)
  assert.equal(await store.restart().read(id), null)
  history.activeDailyKey = false
  const hash = await sign(id, approvals)
  const saved = await store.restart().read(id)
  assert.equal(saved?.hash, hash)
  const load = async () => ({
    wallet: wallet.owners.a,
    operationId: id,
    transactionHash: hash,
    window: w.update.window,
  })
  const rotation = recoveryRotation({
    db,
    client,
    clock,
    load,
    token: grant.token,
    capUnits: grant.capUnits,
    cosigner: wallet.owners.c,
  })
  await rotation.arm(id)
  const deliver = recoveryDelivery(client, clock, store.restart(), pins)
  await deliver(id)
  w.mine(hash)
  history.block++
  w.fork(toHex(87654, { size: 32 }))
  await assert.rejects(deliver(id), /noncanonical recovery receipt inclusion/)
  assert.equal((await store.state(id)).resolved, false)
  w.fork(undefined)
  await deliver(id)
  assert.equal((await store.state(id)).resolved, true)
  history.activeDailyKey = true
  await assert.rejects(rotation.activate(id), /Retired key remains active/)
  history.activeDailyKey = false
  assert.equal(await rotation.activate(id), 'activated')
  assert.deepEqual(history.sends, [saved?.bytes])
  const active = await db.transaction((tx) =>
    tx.query('SELECT block_hash FROM recovery_activations'),
  )
  assert.deepEqual(active.rows, [{ block_hash: toHex(1003, { size: 32 }) }])
  assert.equal(w.probes(), 0)
})
