import { isHash, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import type { Client } from '../../chain/deploy/network.ts'
import type { Pool } from '../../web/admin/services.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { address } from '../payments/terms.ts'
import type { Checkpoint, Deployment } from './snapshot.ts'
import { tokenUnits, type TokenUnits } from '../../shared/units.ts'

export class CheckpointMismatch extends Error {}

export interface Inventory {
  blockHash: Hex
  head: bigint
  supply: TokenUnits
  balances: ReadonlyMap<Address, TokenUnits>
  poolId: Hex
  lpShares: bigint
  lpSupply: bigint
}
type Reader = Pick<Client, 'getChainId' | 'getBlock' | 'readContract'>
export type ReadInventory = {
  (deployment: Deployment, pin: Checkpoint, addresses: readonly Address[]): Promise<Inventory>
  pool?(deployment: Deployment): Promise<Pool>
}

// Only public chain calls. The ordered pair and LP owner come from the serving release,
// not the local manifest that authorizes treasury instructions.
async function finalizedPool(client: Reader, d: Deployment): Promise<Pool> {
  if ((await client.getChainId()) !== d.chainId) throw new CheckpointMismatch('Wrong pool chain')

  const block = await client.getBlock({ blockTag: 'finalized' })

  if (typeof block.number !== 'bigint' || !isHash(block.hash))
    throw new CheckpointMismatch('Missing finalized pool checkpoint')

  const call = {
    address: Addresses.feeManager,
    abi: Abis.feeAmm,
    blockHash: block.hash,
    requireCanonical: true,
  } as const
  const args = [d.token, d.validatorToken] as const
  const [id, reserves, m, n, scale] = await Promise.all([
    client.readContract({ ...call, functionName: 'getPoolId', args }),
    client.readContract({ ...call, functionName: 'getPool', args }),
    client.readContract({ ...call, functionName: 'M' }),
    client.readContract({ ...call, functionName: 'N' }),
    client.readContract({ ...call, functionName: 'SCALE' }),
  ])
  const [shares, supply] = await Promise.all([
    client.readContract({ ...call, functionName: 'liquidityBalances', args: [id, d.treasury] }),
    client.readContract({ ...call, functionName: 'totalSupply', args: [id] }),
  ])

  if (supply === 0n || shares > supply || m <= 0n || n <= 0n || scale <= 0n)
    throw new Error('Invalid finalized pool')

  return {
    at: {
      block: String(block.number),
      userUnits: String(reserves.reserveUserToken),
      validatorUnits: String(reserves.reserveValidatorToken),
      shares: String(shares),
      totalShares: String(supply),
      m: String(m),
      n: String(n),
      scale: String(scale),
    },
  }
}

/** No latest-state fallback: an RPC without canonical block-hash reads cannot serve backing. */
export function chainInventory(client: Reader, clock: Pick<Clock, 'monotonic'>): ReadInventory {
  const inventory: ReadInventory = async (d, pin, accounts) => {
    const deadline = clock.monotonic() + 12_000

    if ((await client.getChainId()) !== d.chainId)
      throw new CheckpointMismatch('Wrong deployment chain')

    const height = BigInt(pin.number)
    const head = await client.getBlock({ blockTag: 'finalized' })

    if (head.number < height || (head.number === height && head.hash !== pin.hash))
      throw new CheckpointMismatch('Indexer checkpoint disagrees with finalized head')

    const block = await client.getBlock({ blockNumber: height })

    if (block.number !== height || block.hash !== pin.hash)
      throw new CheckpointMismatch('Indexer checkpoint is not on the finalized deployment chain')

    const at = { blockHash: pin.hash, requireCanonical: true } as const
    const token = { ...at, address: d.token, abi: Abis.tip20 } as const
    const amm = { ...at, address: Addresses.feeManager, abi: Abis.feeAmm } as const
    const [supply, poolId] = await Promise.all([
      client.readContract({ ...token, functionName: 'totalSupply' }),
      client.readContract({ ...amm, functionName: 'getPoolId', args: [d.token, d.validatorToken] }),
    ])
    const [lpShares, lpSupply] = await Promise.all([
      client.readContract({
        ...amm,
        functionName: 'liquidityBalances',
        args: [poolId, d.treasury],
      }),
      client.readContract({ ...amm, functionName: 'totalSupply', args: [poolId] }),
    ])
    const balances = new Map<Address, TokenUnits>()

    for (let i = 0; i < accounts.length; i += 16) {
      if (clock.monotonic() >= deadline) throw new Error('Inventory read exceeded time budget')

      await Promise.all(
        accounts.slice(i, i + 16).map(async (wallet) => {
          const units = await client.readContract({
            ...token,
            functionName: 'balanceOf',
            args: [wallet],
          })
          balances.set(address(wallet), tokenUnits(units))
        }),
      )
    }

    return {
      head: head.number,
      blockHash: block.hash,
      supply: tokenUnits(supply),
      balances,
      poolId,
      lpShares,
      lpSupply,
    }
  }
  return Object.assign(inventory, { pool: (d: Deployment) => finalizedPool(client, d) })
}
