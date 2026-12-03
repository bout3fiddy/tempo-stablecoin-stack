import { Secp256k1, type Signature } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  isAddressEqual,
  keccak256,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Actions, Addresses } from 'viem/tempo'
import type { Clock } from '../../shared/runtime/index.ts'
import { chainSnapshot, type Client } from '../deploy/network.ts'
import { address, chainId } from '../protocol.ts'
import { requireRecovery } from './plan.ts'

// The outflow lane. While the recovery journal holds an active replacement intent for a wallet,
// its daily passkey A can still move funds alone until the replacement finalizes. C, the pinned
// recovery cosigner and the only admin of Demo Issuer's TIP-403 blocklist, keeps that wallet on the
// blocklist for exactly that time. demoUSD's compound transfer policy checks the blocklist for
// senders only, so a blocked wallet still receives payments and deposits but sends nothing.
//
// This file owns the one transaction shape C may sign for it, the policy structure it relies on,
// and the finalized reads that decide and settle it (server/recovery-service/outflow.ts).

// TIP-403 PolicyType (tempo crates/contracts/src/precompiles/tip403_registry.rs).
export const policyType = { whitelist: 0, blacklist: 1, compound: 2 } as const
export const alwaysAllow = 1n

// validBefore is the signing time plus this window. A finalized head this far past a
// generation's start proves every transaction an earlier generation signed is final or dead.
export const outflowWindowSeconds = 90
export const outflowClockSkewSeconds = 30

// Covers a new nonce-key slot and a new blocklist slot (250,000 gas each) with headroom.
export const outflowGas = 1_000_000n

export type OutflowPolicy = Readonly<{ transferPolicy: bigint; blocklist: bigint }>

export type OutflowFee = Readonly<{
  feeToken: Address
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}>

export type OutflowTerms = Readonly<{
  wallet: Address
  target: boolean
  blocklist: bigint
  nonceKey: bigint
  nonce: bigint
  validBefore: number
  hash: Hex
}>

// One reserved 2D nonce lane per wallet, so one wallet's stuck transaction never holds another's.
export function outflowNonceKey(token: Address, wallet: Address) {
  const key = BigInt(
    keccak256(
      encodePacked(
        ['string', 'address', 'address'],
        ['demoUSD/outflow/v1', address(token, 'token'), address(wallet, 'wallet')],
      ),
    ),
  )
  requireRecovery(key > 0n, 'Reserved outflow nonce lane')
  requireRecovery(key < 2n ** 256n - 1n, 'Reserved outflow nonce lane')
  return key
}

// demoUSD must be bound to COMPOUND(sender = a blacklist administered by C, recipient = allow
// all, mint recipient = allow all). Anything else is not a configuration C may act on.
export async function outflowPolicy(
  client: Client,
  token: Address,
  cosigner: Address,
  blockNumber: bigint,
): Promise<OutflowPolicy> {
  const registry = {
    address: Addresses.tip403Registry,
    abi: Abis.tip403Registry,
    blockNumber,
  } as const
  const transferPolicy = await client.readContract({
    address: token,
    abi: Abis.tip20,
    functionName: 'transferPolicyId',
    blockNumber,
  })
  requireRecovery(transferPolicy > alwaysAllow, 'demoUSD has no outflow policy')
  const [compound, [sender, recipient, mintRecipient]] = await Promise.all([
    client.readContract({ ...registry, functionName: 'policyData', args: [transferPolicy] }),
    client.readContract({
      ...registry,
      functionName: 'compoundPolicyData',
      args: [transferPolicy],
    }),
  ])
  requireRecovery(compound[0] === policyType.compound, 'demoUSD policy is not compound')
  requireRecovery(recipient === alwaysAllow, 'demoUSD policy restricts recipients')
  requireRecovery(mintRecipient === alwaysAllow, 'demoUSD policy restricts mint recipients')
  requireRecovery(sender > alwaysAllow, 'demoUSD policy has no sender blocklist')
  const [kind, admin] = await client.readContract({
    ...registry,
    functionName: 'policyData',
    args: [sender],
  })
  requireRecovery(kind === policyType.blacklist, 'Sender policy is not a blacklist')
  requireRecovery(isAddressEqual(admin, cosigner), 'Blocklist admin is not the pinned C')
  return { transferPolicy, blocklist: sender }
}

// One finalized, canonical read of everything a lane decision needs.
export async function outflowView(
  client: Client,
  clock: Pick<Clock, 'now'>,
  pins: { token: Address; cosigner: Address },
  wallet: Address,
) {
  const head = await chainSnapshot(client, clock)
  const policy = await outflowPolicy(client, pins.token, pins.cosigner, head.number)
  const nonceKey = outflowNonceKey(pins.token, wallet)
  const [authorized, nonce] = await Promise.all([
    client.readContract({
      address: Addresses.tip403Registry,
      abi: Abis.tip403Registry,
      functionName: 'isAuthorized',
      args: [policy.blocklist, wallet],
      blockNumber: head.number,
    }),
    Actions.nonce.getNonce(client, { account: pins.cosigner, nonceKey, blockNumber: head.number }),
  ])
  const canonical = await client.getBlock({ blockNumber: head.number })
  requireRecovery(canonical.hash === head.hash, 'Outflow anchor changed')
  requireRecovery(head.hash !== null, 'Outflow anchor changed')
  requireRecovery(nonce >= 0n, 'Invalid outflow nonce')
  requireRecovery(nonce < 2n ** 64n, 'Invalid outflow nonce')
  return {
    policy,
    blocked: !authorized,
    nonce,
    nonceKey,
    number: head.number,
    hash: head.hash,
    timestamp: head.timestamp,
    baseFeePerGas: head.baseFeePerGas,
  }
}

export type OutflowView = Awaited<ReturnType<typeof outflowView>>

// Build from the decided values only; never spread an external transaction into the preimage.
export function outflowTransaction(input: {
  token: Address
  wallet: Address
  blocklist: bigint
  target: boolean
  nonce: bigint
  validBefore: number
  fee: OutflowFee
}) {
  const { wallet, blocklist, target, nonce, validBefore, fee } = input
  requireRecovery(blocklist > alwaysAllow, 'Invalid blocklist')
  requireRecovery(nonce >= 0n, 'Invalid outflow nonce')
  requireRecovery(nonce < 2n ** 64n, 'Invalid outflow nonce')
  requireRecovery(Number.isSafeInteger(validBefore), 'Invalid outflow window')
  requireRecovery(validBefore > 0, 'Invalid outflow window')
  requireRecovery(fee.maxFeePerGas >= fee.maxPriorityFeePerGas, 'Invalid outflow fee')
  requireRecovery(fee.maxFeePerGas > 0n, 'Fee cap')
  requireRecovery(outflowGas * fee.maxFeePerGas <= 10n ** 18n, 'Fee cap')
  return TxEnvelopeTempo.from({
    chainId,
    nonceKey: outflowNonceKey(input.token, wallet),
    nonce,
    validBefore,
    gas: outflowGas,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    feeToken: address(fee.feeToken, 'fee token'),
    calls: [
      {
        to: Addresses.tip403Registry,
        data: encodeFunctionData({
          abi: Abis.tip403Registry,
          functionName: 'modifyPolicyBlacklist',
          args: [blocklist, address(wallet, 'wallet'), target],
        }),
      },
    ],
  })
}

// Fee units the sender must hold: the gas ceiling in 18-decimal price units, in 6-decimal tokens.
export function outflowFeeUnits(maxFeePerGas: bigint) {
  requireRecovery(maxFeePerGas > 0n, 'Invalid outflow fee')
  return (outflowGas * maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n
}

export function signedOutflow(
  transaction: ReturnType<typeof outflowTransaction>,
  signature: Signature.Signature,
  cosigner: Address,
) {
  const payload = TxEnvelopeTempo.getSignPayload(transaction)
  const signer = Secp256k1.recoverAddress({ payload, signature })
  requireRecovery(isAddressEqual(signer, cosigner), 'Outflow signer is not the pinned C')
  const serialized = TxEnvelopeTempo.serialize(transaction, {
    signature: { type: 'secp256k1', signature },
  })

  // Ox can preserve address casing in RLP hex. Canonicalize the text, never the bytes.
  const bytes = serialized.toLowerCase() as Hex
  requireRecovery(keccak256(bytes) === keccak256(serialized), 'Outflow bytes changed')
  return bytes
}

// Read the terms back from exact signed bytes, never from a caller or a journal column alone.
export function outflowTerms(bytes: Hex, pins: { token: Address; cosigner: Address }) {
  requireRecovery(/^0x76[0-9a-f]+$/.test(bytes), 'Outflow bytes')
  requireRecovery(bytes.length <= 2 + 2 * 4096, 'Outflow bytes')
  const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
  requireRecovery(tx.chainId === chainId, 'Unexpected outflow shape')
  requireRecovery(tx.calls.length === 1, 'Unexpected outflow shape')
  requireRecovery(!tx.feePayerSignature, 'Outflow payer')
  requireRecovery(tx.signature?.type === 'secp256k1', 'Outflow payer')
  requireRecovery(tx.gas === outflowGas, 'Outflow gas or window')
  requireRecovery(tx.validBefore !== undefined, 'Outflow gas or window')
  const call = tx.calls[0]!
  requireRecovery(isAddressEqual(call.to!, Addresses.tip403Registry), 'Outflow call target')
  requireRecovery(!call.value, 'Outflow call carries value')
  const decoded = decodeFunctionData({ abi: Abis.tip403Registry, data: call.data! })
  requireRecovery(decoded.functionName === 'modifyPolicyBlacklist', 'Outflow call')
  const [blocklist, wallet, target] = decoded.args
  const nonceKey = outflowNonceKey(pins.token, wallet)
  requireRecovery(tx.nonceKey === nonceKey, 'Outflow nonce lane')
  const signer = Secp256k1.recoverAddress({
    payload: TxEnvelopeTempo.getSignPayload(tx),
    signature: tx.signature.signature,
  })
  requireRecovery(isAddressEqual(signer, pins.cosigner), 'Outflow signer is not the pinned C')
  return Object.freeze({
    wallet: address(wallet, 'wallet'),
    target,
    blocklist,
    nonceKey,
    nonce: tx.nonce ?? 0n,
    validBefore: tx.validBefore,
    hash: keccak256(bytes),
  }) satisfies OutflowTerms
}

// The sealed bytes can never land: they have no receipt, and a finalized block shows their lane
// nonce either consumed by something else or still unconsumed at or after validBefore. Read the
// finalized nonce BEFORE the receipt, so an inclusion between the two reads is seen as a receipt.
export async function outflowGone(
  client: Client,
  clock: Pick<Clock, 'now'>,
  cosigner: Address,
  terms: OutflowTerms,
) {
  const head = await chainSnapshot(client, clock)
  const nonce = await Actions.nonce.getNonce(client, {
    account: cosigner,
    nonceKey: terms.nonceKey,
    blockNumber: head.number,
  })
  requireRecovery(nonce >= terms.nonce, 'Outflow lane behind its own sealed nonce')
  const receipt = await client
    .getTransactionReceipt({ hash: terms.hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null

      throw error
    })

  if (receipt) return false

  if (nonce > terms.nonce) return true

  return head.timestamp >= BigInt(terms.validBefore)
}
