import {
  encodeFunctionData,
  encodeEventTopics,
  formatLog,
  numberToHex,
  isAddressEqual,
  TransactionReceiptNotFoundError,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo, VirtualAddress } from 'ox/tempo'
import { Abis, Actions, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import { chainSnapshot, requireThat, type Client } from '../../chain/deploy/network.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import type { Deployment, MintTerms } from '../main/ports.ts'
import type { FundedMint } from '../submission/outbox.ts'
import type { LogSource } from '../workers/reconcile.ts'
import type { RouteReview } from '../payments/delivery.ts'
import { operationRef } from '../payments/terms.ts'
import { feeCeiling } from '../submission/fees.ts'
import { tokenUnits } from '../../shared/units.ts'

const tokenTopics = (['Transfer', 'TransferWithMemo', 'Mint', 'Burn'] as const).map(
  (eventName) => encodeEventTopics({ abi: Abis.tip20, eventName })[0],
)
const controllerTopics = (['Minted', 'Redeemed'] as const).map(
  (eventName) => encodeEventTopics({ abi: controllerAbi, eventName })[0],
)

export function liveSource(client: Client, p: Deployment): LogSource {
  return {
    history: {
      block: (blockNumber) => client.getBlock({ blockNumber, includeTransactions: false }),
      count: (blockHash) => client.getBlockTransactionCount({ blockHash }),
      nonce: (account, nonceKey, blockNumber) =>
        Actions.nonce.getNonce(client, { account, nonceKey, blockNumber }),
    },
    chainId: () => client.getChainId(),
    head: async () => (await client.getBlock({ blockTag: 'finalized' })).number,
    blockHash: async (blockNumber) => (await client.getBlock({ blockNumber })).hash,
    async receipt(hash) {
      try {
        return await client.getTransactionReceipt({ hash })
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null

        throw e
      }
    },
    count: (blockHash) => client.getBlockTransactionCount({ blockHash }),
    async transaction(blockHash, index) {
      const t = await client.getTransaction({ blockHash, index })
      requireThat(t.blockHash === blockHash && t.transactionIndex === index, 'Transaction moved')
      return t.hash
    },
    async logs(fromBlock, toBlock) {
      const query = (address: Hex, signatures: Hex[], indexedToken?: Hex) =>
        client.request({
          method: 'eth_getLogs',
          params: [
            {
              fromBlock: numberToHex(fromBlock),
              toBlock: numberToHex(toBlock),
              address,
              topics: indexedToken ? [signatures, indexedToken] : [signatures],
            },
          ],
        })
      const [token, controller, guard] = await Promise.all([
        query(p.token, tokenTopics),
        query(p.controller, controllerTopics),
        query(
          Addresses.receivePolicyGuard,
          (['TransferBlocked', 'ReceiptClaimed'] as const).map(
            (eventName) => encodeEventTopics({ abi: Abis.receivePolicyGuard, eventName })[0],
          ),
          numberToHex(BigInt(p.token), { size: 32 }),
        ),
      ])
      requireThat(token.length + controller.length + guard.length <= 256, 'Dense scan range')
      return [...token, ...controller, ...guard].map((l) => formatLog(l))
    },
  }
}

const mintData = (terms: MintTerms) =>
  encodeFunctionData({
    abi: controllerAbi,
    functionName: 'mint',
    args: [terms.ref, terms.recipient, terms.units],
  })

export function mintReview(
  p: Deployment,
  price: (terms: MintTerms) => Promise<{ blockHash: Hex }>,
): RouteReview {
  return async (terms) => {
    requireThat(
      terms.kind === 'deposit' || terms.kind === 'corporate_deposit',
      'Sponsor lane unavailable',
    )
    requireThat(!VirtualAddress.isVirtual(terms.requestedAddress), 'Indirect mint unsupported')

    // Read-only envelope simulation, fee-token balance and ceiling before bank admission.
    const { blockHash } = await price({
      ref: operationRef(p.chainId, p.controller, terms.kind, terms.operationId),
      recipient: terms.requestedAddress,
      units: tokenUnits(BigInt(terms.units)),
    })
    return {
      requestedAddress: terms.requestedAddress,
      resolvedReceiver: terms.requestedAddress,
      blockHash,
      expectedDisposition: 'delivered',
    }
  }
}

export function mintPricing(client: Client, p: Deployment, key: Hex, clock: Pick<Clock, 'now'>) {
  requireThat(isAddressEqual(privateKeyToAccount(key).address, p.issuer), 'Wrong issuer signer')
  return async (terms: MintTerms) => {
    const block = await chainSnapshot(client, clock)
    const blockNumber = block.number
    const [nonce, tip, balance] = await Promise.all([
      Actions.nonce.getNonce(client, { account: p.issuer, nonceKey: p.nonceKey, blockNumber }),
      client.request({ method: 'eth_maxPriorityFeePerGas' }),
      client.readContract({
        address: p.feeToken,
        abi: Abis.tip20,
        functionName: 'balanceOf',
        args: [p.issuer],
        blockNumber,
      }),
    ])
    requireThat(Number.isSafeInteger(Number(nonce)) && block.baseFeePerGas != null, 'Invalid quote')
    const request = {
      type: 'tempo' as const,
      chainId: p.chainId,
      feeToken: p.feeToken,
      nonceKey: p.nonceKey,
      nonce: Number(nonce),
      calls: [{ to: p.controller, data: mintData(terms) }],
      maxPriorityFeePerGas: BigInt(tip),
      maxFeePerGas: block.baseFeePerGas * 2n + BigInt(tip),
      validBefore: Number(block.timestamp) + 180,
    }
    await client.call({ ...request, account: p.issuer, blockNumber })
    const gas =
      ((await client.estimateGas({ ...request, account: p.issuer, blockNumber })) * 12n) / 10n +
      5000n
    const ceiling = feeCeiling(gas, request.maxFeePerGas)
    requireThat(
      ceiling <= p.maxFeeUnits &&
        balance >= ceiling &&
        (await client.getBlock({ blockNumber })).hash === block.hash,
      'Issuer capacity unavailable',
    )
    return {
      nonce: Number(nonce),
      blockHash: block.hash,
      async sign(work: FundedMint) {
        requireThat(
          work.nonce === request.nonce && mintData(work) === request.calls[0]!.data,
          'Locked work changed',
        )
        const tx = TxEnvelopeTempo.from({ ...request, nonce, gas })
        const signature = Secp256k1.sign({
          privateKey: key,
          payload: TxEnvelopeTempo.getSignPayload(tx),
        })

        // Ox can preserve checksum capitals in hex. The outbox compares canonical raw hex.
        const raw = TxEnvelopeTempo.serialize(tx, { signature: { type: 'secp256k1', signature } })
        return raw.toLowerCase() as Hex
      },
    }
  }
}
