import { TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, TransactionReceiptNotFoundError, zeroHash, type Address, type Hex } from 'viem'
import { Abis, Actions, Addresses } from 'viem/tempo'
import type { Clock } from '../../shared/runtime/index.ts'
import { chainSnapshot, type Client } from '../deploy/network.ts'
import { requireRecovery } from './plan.ts'

// What a lapse proof needs from one signed recovery packet, or from reviewed terms that have no
// packet yet. `hash` is null only when no bytes exist to look up. When `expectedConfig` is set
// (zeroHash for a primitive account, or the pre-update commitment), a consumed nonce past
// validBefore with no receipt still proves lapse if the finalized account config is unchanged.
export type LapseTerms = Readonly<{
  sender: Address
  nonceKey: bigint
  nonce: bigint
  validBefore: number
  hash: Hex | null
  expectedConfig?: Hex
}>

export type LapseProof = Readonly<{ blockNumber: bigint; blockHash: Hex }>

// Read the lane, nonce and window from the exact signed bytes, never from a caller or the
// evidence JSON: a wrong nonce would "prove" the absence of a transaction that was never signed.
export function packetLapseTerms(bytes: Hex, sender: Address): LapseTerms {
  const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
  const nonceKey = tx.nonceKey ?? 0n
  const nonce = tx.nonce ?? 0n
  const validBefore = tx.validBefore
  requireRecovery(validBefore !== undefined, 'Recovery packet has no validity window')
  requireRecovery(Number.isSafeInteger(validBefore), 'Recovery packet has no validity window')
  requireRecovery(validBefore > 0, 'Recovery packet has no validity window')
  return { sender, nonceKey, nonce, validBefore, hash: keccak256(bytes) }
}

async function configUnchanged(
  client: Client,
  account: Address,
  blockNumber: bigint,
  expectedConfig: Hex,
): Promise<boolean> {
  requireRecovery(/^0x[0-9a-f]{64}$/i.test(expectedConfig), 'Invalid expected config')
  requireRecovery(blockNumber >= 0n, 'Invalid lapse block number')
  const [commitment, primitiveRoot] = await Promise.all([
    client.readContract({
      address: Addresses.configurableAccount,
      abi: Abis.configurableAccount,
      functionName: 'getConfigCommitment',
      args: [account],
      blockNumber,
    }),
    client.readContract({
      address: Addresses.accountKeychain,
      abi: Abis.accountKeychain,
      functionName: 'isAdminKey',
      args: [account, account],
      blockNumber,
    }),
  ])
  const expectPrimitive = expectedConfig.toLowerCase() === zeroHash
  const sameConfig = commitment.toLowerCase() === expectedConfig.toLowerCase()
  return sameConfig && primitiveRoot === expectPrimitive
}

async function hasReceipt(client: Client, hash: Hex): Promise<boolean> {
  requireRecovery(/^0x[0-9a-f]{64}$/i.test(hash), 'Invalid lapse hash')
  const receipt = await client.getTransactionReceipt({ hash }).catch((error: unknown) => {
    if (error instanceof TransactionReceiptNotFoundError) return null

    throw error
  })
  return receipt !== null
}

// A transaction whose validBefore has passed can never be included. When a finalized block at or
// after validBefore shows either (a) the lane nonce still unconsumed, or (b) the lane nonce
// consumed with no receipt for `t.hash` AND the account's finalized config still equal to
// `t.expectedConfig` (defeating external lane-0 nonce DoS), the packet has lapsed for good.
export async function lapseProof(
  client: Client,
  clock: Pick<Clock, 'now'>,
  t: LapseTerms,
): Promise<LapseProof | null> {
  requireRecovery(Number.isSafeInteger(t.validBefore), 'Invalid lapse terms')
  requireRecovery(t.validBefore > 0, 'Invalid lapse terms')
  requireRecovery(t.nonce >= 0n, 'Invalid lapse terms')
  requireRecovery(t.nonceKey >= 0n, 'Invalid lapse terms')
  const head = await chainSnapshot(client, clock)

  if (head.timestamp < BigInt(t.validBefore)) return null

  const blockNumber = head.number
  const nonce =
    t.nonceKey === 0n
      ? BigInt(await client.getTransactionCount({ address: t.sender, blockNumber }))
      : await Actions.nonce.getNonce(client, {
          account: t.sender,
          nonceKey: t.nonceKey,
          blockNumber,
        })

  if (nonce < t.nonce) return null

  if (t.hash !== null && (await hasReceipt(client, t.hash))) return null

  if (nonce > t.nonce) {
    if (t.expectedConfig === undefined) return null

    if (!(await configUnchanged(client, t.sender, blockNumber, t.expectedConfig))) return null
  }

  const canonical = await client.getBlock({ blockNumber })
  requireRecovery(canonical.number === blockNumber, 'Lapse anchor changed')
  requireRecovery(canonical.hash === head.hash, 'Lapse anchor changed')
  requireRecovery(head.hash !== null, 'Lapse anchor changed')
  return { blockNumber, blockHash: head.hash }
}
