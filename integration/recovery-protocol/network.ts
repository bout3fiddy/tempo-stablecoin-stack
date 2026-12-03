import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { BaseError, RpcRequestError, isAddressEqual, keccak256, type Address, type Hex } from 'viem'
import { sendRawTransactionSync } from 'viem/actions'
import { Abis, Actions } from 'viem/tempo'
import { chainSnapshot, connect } from '../../chain/deploy/network.ts'
import { requireRecovery } from '../../chain/recovery/plan.ts'
import { admissionError } from './admission.ts'

export const client = connect()
export const token = '0x20c0000000000000000000000000000000000001' as const
export const head = () => chainSnapshot(client, { now: Date.now })
export const balance = (account: Address, blockNumber: bigint) =>
  client.readContract({
    address: token,
    abi: Abis.tip20,
    functionName: 'balanceOf',
    args: [account],
    blockNumber,
  })

export async function fund(account: Address) {
  const hashes = await Actions.faucet.fund(client, { account })
  requireRecovery(hashes.length > 0 && hashes.length <= 16, 'Unexpected faucet response')

  for (const hash of hashes) {
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 12_000,
      checkReplacement: false,
    })
    requireRecovery(receipt.status === 'success', 'Faucet transaction failed')
  }
}

export async function terms(account: Address) {
  const block = await head()
  const nonce = BigInt(
    await client.getTransactionCount({ address: account, blockNumber: block.number }),
  )
  const tip = BigInt(await client.request({ method: 'eth_maxPriorityFeePerGas' }))
  requireRecovery(block.baseFeePerGas && block.baseFeePerGas > 0n, 'Missing base fee')
  const maxFeePerGas = block.baseFeePerGas * 2n + tip
  const gas = 3_000_000n
  requireRecovery(gas * maxFeePerGas <= 10n ** 18n, 'Fee exceeds one test dollar')
  return {
    window: { validAfter: Number(block.timestamp), validBefore: Number(block.timestamp) + 180 },
    fee: { gas, maxFeePerGas, maxPriorityFeePerGas: tip, nonce, feeToken: token },
  }
}

export async function envelope(account: Address, calls: TxEnvelopeTempo.TxEnvelopeTempo['calls']) {
  const { fee, window } = await terms(account)
  return TxEnvelopeTempo.from({ chainId: 42431, calls, ...fee, ...window, feePayerSignature: null })
}

export type Sponsor = { address: Address; privateKey: Hex }

export async function broadcast(
  account: Address,
  tx: TxEnvelopeTempo.TxEnvelopeTempo,
  signature: SignatureEnvelope.SignatureEnvelope,
  sponsor: Sponsor,
) {
  const payload = TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: account })
  const feePayerSignature = Secp256k1.sign({ payload, privateKey: sponsor.privateKey })
  const bytes = TxEnvelopeTempo.serialize(tx, { signature, feePayerSignature })
  const hash = keccak256(bytes)
  console.log('Submitting once:', hash)
  const receipt = await sendRawTransactionSync(client, {
    serializedTransaction: bytes,
    throwOnReceiptRevert: false,
    timeout: 8_000,
  }).catch((error: unknown) => {
    throw admissionError(error)
  })
  const finalized = await head()
  const block = await client.getBlock({ blockNumber: receipt.blockNumber })
  requireRecovery(
    receipt.transactionHash === hash &&
      receipt.blockHash === block.hash &&
      receipt.blockNumber <= finalized.number &&
      tx.validAfter !== undefined &&
      block.timestamp >= BigInt(tx.validAfter) &&
      tx.validBefore !== undefined &&
      block.timestamp < BigInt(tx.validBefore) &&
      isAddressEqual(receipt.from, account) &&
      receipt.feePayer &&
      isAddressEqual(receipt.feePayer, sponsor.address) &&
      receipt.feeToken &&
      isAddressEqual(receipt.feeToken, token) &&
      receipt.gasUsed > 0n &&
      receipt.effectiveGasPrice > 0n,
    'Unfinalized, mismatched or unsponsored receipt',
  )
  console.log(receipt.status, hash, 'block', receipt.blockNumber.toString())
  return receipt
}

// Do not print viem exceptions: even an RPC validation error can echo the signed raw request.
export function rpcDetail(error: unknown) {
  if (!(error instanceof BaseError)) return ''

  const rpc = error.walk((e) => e instanceof RpcRequestError)
  return rpc instanceof RpcRequestError ? rpc.details.slice(0, 512) : ''
}
