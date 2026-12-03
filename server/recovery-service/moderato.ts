import { isAddressEqual, TransactionReceiptNotFoundError, type Address, type Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { enrollment, replacement } from '../../chain/recovery/plan.ts'
import { successfulInclusion } from '../../chain/recovery/inclusion.ts'
import { lapseProof } from '../../chain/recovery/lapse.ts'
import { verifyConfig, verifyLimitedKey, verifyRetiredKey } from '../../chain/recovery/state.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Ports, SavedReview, Settings } from './model.ts'

type ChainPorts = Pick<
  Ports,
  | 'fees'
  | 'preflight'
  | 'verifyFinal'
  | 'broadcast'
  | 'receipt'
  | 'finalizedHeight'
  | 'blockHash'
  | 'lapse'
  | 'currentConfig'
>

// The RPC URL, token and sponsor come from the dedicated deployment; none are JSON route inputs.
export function moderato(
  pins: Pick<Settings, 'cosigner' | 'sponsor' | 'token' | 'capUnits'>,
  client: (signal: AbortSignal) => Client,
  clock: Runtime['clock'],
): ChainPorts {
  const settings = Object.freeze({ ...pins })

  function plan(r: SavedReview) {
    check(r.token === settings.token)
    check(r.cosigner === settings.cosigner)
    const owners = { a: r.wallet as Address, h: r.backup as Address, c: settings.cosigner }
    const config = enrollment(owners).config

    if (r.action === 'upgrade') return { owners, config, update: null }

    check(r.action === 'replace')
    check(r.replacement)
    check(BigInt(r.capUnits) === settings.capUnits)
    const grant = {
      b: r.replacement as Address,
      token: settings.token,
      capUnits: settings.capUnits,
    }
    return { owners, config, update: { grant, ...replacement(owners, grant, r) } }
  }

  async function tokenState(c: Client, blockNumber: bigint) {
    const t = { address: settings.token, abi: Abis.tip20, blockNumber } as const
    const [native, decimals, currency, paused] = await Promise.all([
      c.readContract({
        address: Addresses.tip20Factory,
        abi: Abis.tip20Factory,
        functionName: 'isTIP20',
        args: [settings.token],
        blockNumber,
      }),
      c.readContract({ ...t, functionName: 'decimals' }),
      c.readContract({ ...t, functionName: 'currency' }),
      c.readContract({ ...t, functionName: 'paused' }),
    ])
    check(native)
    check(decimals === 6)
    check(currency === 'USD')
    check(!paused)
  }

  async function verifyFinal(r: SavedReview, hash: Hex, blockHash: Hex, signal: AbortSignal) {
    const c = client(signal)
    const head = await chainSnapshot(c, clock)
    const { receipt, block } = await successfulInclusion(c, head.number, hash)
    const { owners, config, update } = plan(r)
    check(block.number === receipt.blockNumber)
    check(block.number >= 0n)
    check(block.hash === blockHash)
    check(block.hash === receipt.blockHash)
    check(receipt.feePayer)
    check(!update || r.recoveryPeriodSeconds !== undefined || head.timestamp < update.expiry)
    check(isAddressEqual(receipt.from, owners.a))
    check(isAddressEqual(receipt.feePayer, settings.sponsor))
    check(receipt.feeToken)
    check(isAddressEqual(receipt.feeToken, settings.token))
    check(block.timestamp >= BigInt(r.validAfter))
    check(block.timestamp < BigInt(r.validBefore))

    await verifyConfig(c, owners.a, head.number, update?.nextConfig ?? config)

    if (update) await verifyLimitedKey(c, owners.a, update.grant, update.expiry, null, head.number)

    const canonical = await c.getBlock({ blockNumber: head.number })
    check(canonical.hash === head.hash)
    check(canonical.number === head.number)

    signal.throwIfAborted()
    return receipt.blockNumber
  }

  return {
    verifyFinal,
    async fees(wallet, signal) {
      const c = client(signal)
      const head = await chainSnapshot(c, clock)
      const [nonce, priority] = await Promise.all([
        c.getTransactionCount({ address: wallet, blockNumber: head.number }),
        c.request({ method: 'eth_maxPriorityFeePerGas' }),
      ])
      check(head.baseFeePerGas)
      check(head.baseFeePerGas > 0n)
      return {
        gas: 3_000_000n,
        feeToken: settings.token,
        nonce: BigInt(nonce),
        maxFeePerGas: 2n * head.baseFeePerGas + BigInt(priority),
        maxPriorityFeePerGas: BigInt(priority),
      }
    },
    async preflight(r, phase, signal) {
      const c = client(signal)
      const head = await chainSnapshot(c, clock)
      const { owners, config, update } = plan(r)
      check(head.timestamp < BigInt(r.validBefore))

      if (phase === 'release') check(head.timestamp >= BigInt(r.validAfter))

      const [nonce] = await Promise.all([
        c.getTransactionCount({ address: owners.a, blockNumber: head.number }),
        tokenState(c, head.number),
        verifyConfig(c, owners.a, head.number, update ? config : null),
      ])

      if (update) await verifyRetiredKey(c, owners.a, head.number)

      check((await c.getBlock({ blockNumber: head.number })).hash === head.hash)
      check(BigInt(nonce) === BigInt(r.fee.nonce))
      signal.throwIfAborted()
    },
    async currentConfig(wallet, signal) {
      const c = client(signal)
      const head = await chainSnapshot(c, clock)
      return c.readContract({
        address: Addresses.configurableAccount,
        abi: Abis.configurableAccount,
        functionName: 'getConfigCommitment',
        args: [wallet],
        blockNumber: head.number,
      })
    },
    async broadcast(bytes, signal) {
      const c = client(signal)
      check((await c.getChainId()) === tempoModerato.id)
      return c.sendRawTransaction({ serializedTransaction: bytes as `0x76${string}` })
    },
    async receipt(hash, signal) {
      try {
        const r = await client(signal).getTransactionReceipt({ hash })

        if (r.status === 'pending') return null

        return {
          transactionHash: r.transactionHash,
          number: r.blockNumber,
          blockHash: r.blockHash,
          status: r.status,
        }
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null

        throw error
      }
    },
    async finalizedHeight(signal) {
      const head = await chainSnapshot(client(signal), clock)
      return { chainId: tempoModerato.id, number: head.number }
    },
    async blockHash(height, signal) {
      const block = await client(signal).getBlock({ blockNumber: height })
      check(block.number === height)
      return block.hash
    },
    lapse: (terms, signal) => lapseProof(client(signal), clock, terms),
  }
}
