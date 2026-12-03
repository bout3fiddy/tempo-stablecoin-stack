import assert from 'node:assert/strict'
import { keccak256, type Address, type Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import type { Client } from '../../chain/deploy/network.ts'
import { verifySourceAnchor, type SourceLink } from '../../server/recovery-bridge/source-anchor.ts'
import { createIdentity } from '../../server/identity/index.ts'
import { reserveRecoverySigner } from '../../server/identity/reserve.ts'
import { authenticatePurpose } from '../../server/recovery-bridge/purpose.ts'
import { rpId, site } from '../../server/recovery-bridge/protocol.ts'
import { system } from '../../shared/runtime/index.ts'
import { weekSeconds } from '../../chain/recovery/plan.ts'
import { actor, type MatureSource } from './image-history.ts'

// This import describes ONLY the pre-existing replacement, not a promotion approval or result.
export async function importLedger(db: Database, saved: MatureSource, token: Address) {
  const { op, review, bytes, hash, blockHash, finalizedAt } = saved
  const { auth } = actor(401n)
  const identity = createIdentity({ db, runtime: system, rpId, origin: site })
  const post = async (path: string, input: object) => {
    const r = await identity.routes.request(site + '/api/identity/' + path, {
      method: 'POST',
      headers: { host: rpId, origin: site, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    assert.equal(r.status, 200)
    return r.json()
  }
  const { challenge } = await post('challenge', {})
  await post('session', {
    challenge,
    publicKey: auth.publicKey,
    assertion: auth.assert(challenge, { rpId, origin: site }),
  })
  const evidence = { review, keys: op.keys, possession: op.possession }
  const work = await authenticatePurpose(evidence, op.id, '1')
  const h = op.keys.H!,
    b = op.keys.B!
  assert.equal(keccak256(bytes), hash)
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO recovery_signers(id,public_key,signer,wallet,role,counter,
      operation_id,config_commitment) VALUES($1,$2,$3,$4,'H',0,$5,$6)`,
      [h.id, h.publicKey, h.address, op.wallet, op.source, op.config],
    )
    await reserveRecoverySigner(tx, site, work.ceremony, work.possession)
    await tx.query(
      `INSERT INTO recovery_bridge.packet(id,generation,claim,wallet,nonce,evidence,
      bytes,hash,day) VALUES ($1,1,$2,$3,1,$4,$5,$6,$7)`,
      [
        op.id,
        system.entropy.uuid(),
        op.wallet,
        evidence,
        bytes,
        hash,
        Math.floor(finalizedAt / 86400),
      ],
    )
    await tx.query(`UPDATE recovery_bridge.packet SET settled=$2 WHERE id=$1`, [op.id, blockHash])
    await tx.query(
      `INSERT INTO recovery_submissions(operation_id,wallet,transaction_hash)
      VALUES($1,$2,$3)`,
      [op.id, op.wallet, hash],
    )

    // Anchor the activation where production records it: server/identity/finalized.ts returns
    // the finalized head its proof checked, which follows inclusion. Here that is block 2 of
    // image-promotion-chain.ts, never the inclusion block the packet settled in, so a ledger
    // check that equates the two refuses this import as it refuses a real activation.
    // checkSourceAnchor proves the stored head is still canonical.
    const activationHead = keccak256(blockHash)
    assert.notEqual(activationHead, blockHash)
    await tx.query(
      `INSERT INTO recovery_activations(id,operation_id,transaction_hash,block_hash,
      block_number,config_commitment,token,cap_units,activated_at,expires_at) VALUES
      ($1,$2,$3,$4,2,$5,$6,$7,to_timestamp($8),to_timestamp($9))`,
      [
        b.id,
        op.id,
        hash,
        activationHead,
        review.nextConfig,
        token,
        review.capUnits,
        finalizedAt,
        review.validAfter + weekSeconds,
      ],
    )
  })
}

// Run before block 3 exists. Exercise the same inclusion and canonical activation checks as
// the promotion sponsor, with both the stored coordinates and one-field corruptions.
export async function checkSourceAnchor(
  db: Database,
  client: Client,
  genesis: Hex,
  saved: MatureSource,
) {
  const { op, hash, blockHash } = saved
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT a.block_hash,a.block_number::text AS number,p.settled FROM recovery_activations a
      JOIN recovery_bridge.packet p ON p.id::text=a.operation_id AND p.hash=a.transaction_hash
      WHERE a.operation_id=$1`,
      [op.id],
    ),
  )
  assert.equal(rows.length, 1)
  const row = rows[0] as { block_hash: Hex; number: string; settled: Hex }
  assert.equal(row.settled, blockHash)
  assert.equal(row.number, '2')
  assert.notEqual(row.block_hash, blockHash)
  const stored: SourceLink = {
    settled: row.settled,
    anchor: { hash: row.block_hash, number: 2n },
    transactionHash: hash,
  }
  const unknown = keccak256(row.block_hash)
  const head = await client.getBlock({ blockTag: 'finalized' })
  const linked = (link: SourceLink) => verifySourceAnchor(client, head.number, link)
  const at = (hash: Hex, number: bigint) => ({ ...stored, anchor: { hash, number } })

  await linked(stored)
  await linked(at(blockHash, 1n))
  const refused: [string, SourceLink][] = [
    ['earlier anchor', at(genesis, 0n)],
    ['anchor hash at another number', at(row.block_hash, 1n)],
    ['inclusion hash at the head number', at(blockHash, 2n)],
    ['fork anchor', at(unknown, 2n)],
    ['unfinalized anchor', at(unknown, 3n)],
    ['unknown settlement', { ...stored, settled: unknown }],
    ['settlement at genesis', { ...stored, settled: genesis }],
    ['other transaction', { ...stored, transactionHash: unknown }],
  ]

  for (const [label, link] of refused) await assert.rejects(linked(link), label)
}
