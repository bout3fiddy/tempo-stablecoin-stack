// A redemption ledger for the redemption properties (sim/domain/redemption/): on any Database (the
// simulated storage of a race trial, or a template clone), the real payments module funds a
// deposit and opens a redemption with the relay and route review as ports; its signed attempt is
// recorded as the sponsored handoff would, and the receipt evidence the scanner would hand to
// settlement is built from the operation's own terms: the owner's pull to the controller, the
// controller's Burn and the Redeemed event, at one block. Mutations of that evidence are what the
// settlement properties generate.
import {
  encodeAbiParameters,
  encodeEventTopics,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { Abis } from 'viem/tempo'
import { controllerAbi } from '../../../chain/protocol.ts'
import type { Database, Sql } from '../../../db/index.ts'
import type { Deployment } from '../../../server/admin/snapshot.ts'
import { createOperations, type Operation } from '../../../server/payments/index.ts'
import type { RedemptionEvidence } from '../../../server/redemption/settle.ts'
import type { Runtime } from '../../../shared/runtime/index.ts'

export const addr = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`
export const hash = (n: number | bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`
export const deployment: Deployment = {
  chainId: 42431,
  token: addr(10),
  controller: addr(11),
  sponsor: addr(12),
  treasury: addr(13),
  validatorToken: addr(14),
  explorerBase: 'https://explorer.example',
}
export const user = addr(1)
export const alias = 'fake:checking'
export const dollars = (c: bigint) => `${c / 100n}.${String(c % 100n).padStart(2, '0')}`

/** The settlement checkpoint the scanner publishes. */
export async function cursor(tx: Sql, block: bigint) {
  await tx.query(
    `INSERT INTO scan_cursors VALUES($1,$2,'settlement',$3,$4)
    ON CONFLICT(chain_id,emitter,stream) DO UPDATE SET block_number=excluded.block_number,
    block_hash=excluded.block_hash`,
    [deployment.chainId, deployment.controller, String(block), hash(block)],
  )
}

/** The payments module on `db`, its clock, IDs and ports. */
export function redemptions(db: Database, runtime: Pick<Runtime, 'clock' | 'entropy' | 'scheduler'>) {
  const now = () => new Date(runtime.clock.now())
  const id = () => runtime.entropy.uuid()
  let block = 1n
  const ops = createOperations({
    runtime,
    db,
    ...deployment,
    id,
    now,
    sponsorWallet: deployment.sponsor,
    reviewRoute: async ({ requestedAddress }) => ({
      requestedAddress,
      resolvedReceiver: requestedAddress,
      expectedDisposition: 'delivered',
      blockHash: hash(block),
    }),
    relay: {
      prepare: async () => ({
        nonce: '0',
        nonceKey: '1',
        quoteId: id(),
        generation: 1,
        validAfter: Math.floor(+now() / 1000),
        gas: '200000',
        maxFeePerGas: '5',
        maxPriorityFeePerGas: '1',
        maxFeeUnits: '1',
        validBefore: Math.floor(+now() / 1000) + 120,
      }),
    },
  })

  return {
    ops,
    id,
    /** A funded deposit of `cents` for the user (credit, obligation, mint job). */
    fund: (cents: bigint) => ops.create(user, 'deposit', id(), { amount: dollars(cents), alias }),
    /** A redemption signed and sent: its intent, its attempt, and the evidence of its receipt. */
    async redemption(cents: bigint) {
      await db.transaction((tx) => cursor(tx, block))
      const op = await ops.create(user, 'redemption', id(), { amount: dollars(cents), alias })
      const n = ++block
      const proof = evidence(op, n)
      await db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,
          nonce,signed_bytes,network_hash,expires_at) VALUES($1,$2,$3,$4,0,0,$5,$6,$7)`,
          [
            id(),
            op.id,
            deployment.chainId,
            user,
            new Uint8Array([1]),
            proof.receipt.transactionHash,
            new Date(op.intent!.validBefore * 1000),
          ],
        )
        await tx.query("UPDATE operations SET state='signed' WHERE id=$1", [op.id])
      })
      return { op, proof }
    },
  }
}

/** The complete receipt of `op`'s redemption at block `n`: pull, Burn, Redeemed. */
export function evidence(op: Operation, n: bigint): RedemptionEvidence {
  const blockHash = hash(n)
  const transactionHash = hash(n + 10000n)
  const log = (
    address: Address,
    topics: ReturnType<typeof encodeEventTopics>,
    logIndex: number,
  ): Log<bigint, number, false> => ({
    address,
    topics: topics as Log['topics'],
    logIndex,
    blockHash,
    blockNumber: n,
    transactionHash,
    transactionIndex: 0,
    removed: false,
    data: encodeAbiParameters([{ type: 'uint256' }], [BigInt(op.units)]),
  })
  const pull = log(
    deployment.token,
    encodeEventTopics({
      abi: Abis.tip20,
      eventName: 'Transfer',
      args: { from: user, to: deployment.controller },
    }),
    0,
  )
  const burn = log(
    deployment.token,
    encodeEventTopics({ abi: Abis.tip20, eventName: 'Burn', args: { from: deployment.controller } }),
    1,
  )
  const redeem = log(
    deployment.controller,
    encodeEventTopics({
      abi: controllerAbi,
      eventName: 'Redeemed',
      args: { ref: op.reference, account: user },
    }),
    2,
  )
  return {
    chainId: deployment.chainId,
    operationId: op.id,
    canonicalHashAtReceiptHeight: blockHash,
    finalizedHead: n,
    receipt: {
      transactionHash,
      blockHash,
      blockNumber: n,
      from: user,
      status: 'success',
      logs: [pull, burn, redeem],
    },
  }
}
