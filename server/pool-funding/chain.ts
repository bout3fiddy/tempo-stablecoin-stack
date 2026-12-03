import {
  BlockNotFoundError,
  createPublicClient,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  toHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Formatters } from 'viem/tempo'
import type { BrokerChain, FloatFaucet } from './broker.ts'
import { mintCall, type BrokerPins, type MintReceipt } from './terms.ts'

/**
 * A Moderato JSON-RPC client: no retries, no batching, bounded time per call. Writes (the one
 * `eth_sendRawTransaction` and `tempo_fundAddress`) must never be repeated by the transport: a
 * retried write after a timeout is a second network submission.
 */
export function moderatoClient(rpcUrl?: string) {
  return createPublicClient({
    chain: tempoModerato,
    transport: http(rpcUrl, { retryCount: 0, batch: false, timeout: 10_000 }),
  })
}

export type ModeratoClient = ReturnType<typeof moderatoClient>

/** Per-call options for writes: never retried, whatever the transport's default. */
const writeOnce = { retryCount: 0 } as const

function assertNoRetries(client: ModeratoClient) {
  if (client.transport.retryCount !== 0)
    throw new Error('Pool funding invariant: the Moderato transport never retries writes')
}

/** The broker's chain reads and submission over one Moderato client. */
export function rpcChain(client: ModeratoClient, pins: BrokerPins): BrokerChain {
  assertNoRetries(client)
  const manager = { address: pins.feeManager, abi: Abis.feeAmm } as const
  const shares = (blockNumber: bigint) =>
    client.readContract({
      ...manager,
      functionName: 'liquidityBalances',
      args: [pins.poolId, pins.treasury],
      blockNumber,
    })

  return {
    chainId: () => client.getChainId(),

    async finalized() {
      const block = await client.getBlock({ blockTag: 'finalized' })
      return { number: block.number, hash: block.hash, timestamp: Number(block.timestamp) }
    },

    async blockHash(number) {
      try {
        return (await client.getBlock({ blockNumber: number })).hash
      } catch (error) {
        if (error instanceof BlockNotFoundError) return null

        throw error
      }
    },

    async pool(blockNumber) {
      const [code, poolId, treasuryShares, totalShares] = await Promise.all([
        client.request({ method: 'eth_getCode', params: [pins.feeManager, toHex(blockNumber)] }),
        client.readContract({
          ...manager,
          functionName: 'getPoolId',
          args: [pins.token, pins.validatorToken],
          blockNumber,
        }),
        shares(blockNumber),
        client.readContract({
          ...manager,
          functionName: 'totalSupply',
          args: [pins.poolId],
          blockNumber,
        }),
      ])
      return { codeHash: keccak256(code), poolId, treasuryShares, totalShares }
    },

    async float(blockNumber) {
      const [nonce, pendingNonce, balance] = await Promise.all([
        client.getTransactionCount({ address: pins.float, blockNumber }),
        client.getTransactionCount({ address: pins.float, blockTag: 'pending' }),
        client.readContract({
          address: pins.validatorToken,
          abi: Abis.tip20,
          functionName: 'balanceOf',
          args: [pins.float],
          blockNumber,
        }),
      ])
      return { nonce, pendingNonce, balance }
    },

    async fees() {
      const [latest, tip] = await Promise.all([
        client.getBlock({ blockTag: 'latest' }),
        client.request({ method: 'eth_maxPriorityFeePerGas' }),
      ])
      return { baseFeePerGas: latest.baseFeePerGas ?? 0n, priorityFeePerGas: BigInt(tip) }
    },

    async simulate(terms, blockNumber) {
      const call = mintCall(pins)
      const formatted = Formatters.formatTransactionRequest({
        type: 'tempo',
        from: pins.float,
        feeToken: pins.validatorToken,
        calls: [call],
        nonceKey: 0n,
        nonce: terms.nonce,
        maxFeePerGas: BigInt(terms.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(terms.maxPriorityFeePerGas),
        validBefore: terms.validBefore,
      })

      // Zero call value as the JSON-RPC quantity 0x0, identical to the signed call.
      const request = {
        ...formatted,
        chainId: toHex(pins.chainId),
        calls: [{ ...call, value: toHex(call.value) }],
      }
      const height = toHex(blockNumber)
      type SimulationRpc = {
        Method: 'eth_call' | 'eth_estimateGas'
        Parameters: [typeof request, typeof height]
        ReturnType: Hex
      }
      const [gas, output] = await Promise.all([
        client.request<SimulationRpc>({ method: 'eth_estimateGas', params: [request, height] }),
        client.request<SimulationRpc>({ method: 'eth_call', params: [request, height] }),
      ])

      if (!/^0x[\da-f]{64}$/i.test(output)) throw new Error('Unexpected simulated mint output')

      return { gas: BigInt(gas), liquidity: BigInt(output) }
    },

    // One JSON-RPC request per call; the broker calls this once per stored hash.
    async send(bytes) {
      const hash = await client.request(
        { method: 'eth_sendRawTransaction', params: [bytes] },
        writeOnce,
      )

      if (hash.toLowerCase() !== keccak256(bytes)) throw new Error('Node returned another hash')
    },

    async receipt(hash) {
      let r

      try {
        r = await client.getTransactionReceipt({ hash })
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null

        throw error
      }

      // A receipt still marked pending is not an outcome yet.
      if (r.status !== 'success' && r.status !== 'reverted') return null

      const feeToken = (r as { feeToken?: Address | null }).feeToken ?? null
      const receipt: MintReceipt = {
        transactionHash: r.transactionHash,
        blockNumber: r.blockNumber,
        blockHash: r.blockHash,
        status: r.status,
        from: getAddress(r.from),
        feeToken: feeToken && getAddress(feeToken),
        logs: r.logs.map((l) => ({
          address: getAddress(l.address),
          topics: l.topics,
          data: l.data,
          logIndex: l.logIndex,
          transactionHash: l.transactionHash,
          blockHash: l.blockHash,
          removed: l.removed,
        })),
      }
      return receipt
    },

    async evidence(blockNumber) {
      const [lpBefore, lpAfter, floatNonceAfter] = await Promise.all([
        shares(blockNumber - 1n),
        shares(blockNumber),
        client.getTransactionCount({ address: pins.float, blockNumber }),
      ])
      return { lpBefore, lpAfter, floatNonceAfter }
    },
  }
}

/** The Moderato testnet faucet, for the bound float address only: one request per call. */
export function moderatoFaucet(client: ModeratoClient, pins: BrokerPins): FloatFaucet {
  assertNoRetries(client)
  type FaucetRpc = { Method: 'tempo_fundAddress'; Parameters: [Address]; ReturnType: Hex[] }

  return async (account) => {
    if (!isAddressEqual(account, pins.float)) throw new Error('The faucet funds only the float')

    // As Actions.faucet.fund, with the per-call no-retry option stated.
    return client.request<FaucetRpc>(
      { method: 'tempo_fundAddress', params: [pins.float] },
      writeOnce,
    )
  }
}
