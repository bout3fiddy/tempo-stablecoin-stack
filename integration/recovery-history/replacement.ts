import assert from 'node:assert/strict'
import { P256, PublicKey } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { encodeEventTopics, toHex, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import type { Client } from '../../chain/deploy/network.ts'
import { replacement } from '../../chain/recovery/plan.ts'
import type { Database } from '../../db/index.ts'
import {
  updateIntent,
  updatePlan,
  type RecoveryUpdate,
} from '../../server/relay/recovery-update.ts'
import { deployment } from '../../sim/sponsored/world.ts'
import { journalStore } from '../recovery-relay/journal.ts'
import { possession } from '../recovery-relay/possession.ts'
import { actors, History, policy } from '../recovery-relay/world.ts'

export async function reviewed(db: Database) {
  const history = new History()
  history.block = 1001n
  const keys = actors(42431)
  const { owners, grant } = keys
  const wallet = { owners, historyFrom: 0n, policyVersion: 'long-history' }
  const window = { validAfter: history.timestamp, validBefore: history.timestamp + 60 }
  const update: RecoveryUpdate = {
    id: 'replace',
    sponsor: deployment.sponsor,
    wallet,
    window,
    purpose: { kind: 'replace', grant },
    fee: {
      nonce: 0n,
      gas: 100000n,
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 1n,
      feeToken: policy.token,
    },
  }
  const plan = replacement(owners, grant, window)
  history.config = plan.currentConfig
  const payload = TxEnvelopeTempo.getSignPayload(updatePlan(update).transaction)
  const digest = AccountConfig.getSignPayload({
    account: owners.a,
    config: plan.currentConfig,
    payload,
  })
  const approvals = {
    h: await keys.h.sign({ hash: digest }),
    c: await keys.c.sign({ hash: digest }),
  }
  const store = await journalStore(db)
  await store.write({
    update,
    possession: await possession(update, keys),
    reviewed: updateIntent(update),
    replayContext: '1',
  })
  const pins = {
    sponsor: update.sponsor,
    cap: grant.capUnits,
    token: grant.token,
    policyVersion: wallet.policyVersion,
    wallet: async () => wallet,
  }
  const commitment = AccountConfig.getCommitment(plan.currentConfig)
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO credentials(id,public_key,rp_id,wallet,counter) VALUES ('YQ',$1,$2,$3,0)`,
      [keys.publicA, policy.rpId, owners.a.toLowerCase()],
    )

    for (const [role, id, secret, signer] of [
      ['H', 'aA', keys.keyH, owners.h],
      ['B', 'Yg', keys.keyB, grant.b],
    ] as const) {
      const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey: secret }), {
        includePrefix: false,
      })
      await tx.query(
        `INSERT INTO recovery_signers(id,public_key,signer,wallet,role,counter,operation_id,
        config_commitment) VALUES ($1,$2,$3,$4,$5,0,'replace',$6)`,
        [id, publicKey, signer.toLowerCase(), owners.a.toLowerCase(), role, commitment],
      )
    }
  })
  let endHash: Hex | undefined
  let probes = 0
  const client = {
    ...history.client,
    getLogs: async () => {
      probes++
      throw Error('No retrospective log RPC')
    },
    getBlock: async (request: { blockNumber?: bigint }) => {
      const block = await history.client.getBlock(request)
      const hash = endHash ?? block.hash
      return { ...block, hash }
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      assert.equal(hash, history.receipt?.transactionHash)
      return {
        hash,
        blockHash: history.receipt?.blockHash,
        type: 'tempo',
        from: owners.a,
        calls: plan.calls,
        ...window,
      }
    },
  } as unknown as Client
  return {
    client,
    history,
    grant,
    wallet,
    pins,
    update,
    approvals,
    store,
    probes: () => probes,
    fork(end: Hex | undefined) {
      endHash = end
    },
    mine(hash: Hex) {
      history.block++
      history.grant = grant
      history.config = plan.nextConfig
      history.expiry = plan.expiry
      const blockNumber = history.block
      const blockHash = toHex(blockNumber, { size: 32 })
      history.receipt = {
        status: 'success',
        blockNumber,
        blockHash,
        from: owners.a,
        transactionHash: hash,
        transactionIndex: 0,
        feePayer: pins.sponsor,
        feeToken: pins.token,
        gasUsed: 80000n,
        effectiveGasPrice: 99n,
        logs: [
          {
            blockNumber,
            blockHash,
            transactionHash: hash,
            logIndex: 1,
            removed: false,
            address: pins.token,
            data: toHex(1, { size: 32 }),
            topics: encodeEventTopics({
              abi: Abis.tip20,
              eventName: 'Transfer',
              args: { from: pins.sponsor, to: Addresses.feeManager },
            }),
          },
        ],
      }
    },
  }
}
