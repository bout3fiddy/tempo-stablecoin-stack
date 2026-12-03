import { encodeAbiParameters, isAddressEqual, keccak256, parseAbi, toHex, type Address } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { chainId } from '../protocol.ts'
import { liquidityMintCall, type Config } from './plans.ts'
import { requireThat, type Client, type Snapshot } from './network.ts'
import { inventory } from './preflight.ts'
import type { FeeUnits } from '../../shared/units.ts'

export const lpPlannerId = 'moderato:42431:tip-1035:fee-manager-mint-only:v1'
const discoveryAbi = parseAbi(['function isImplicitlyApproved(address) view returns (bool)'])
const controlAddress = '0x0000000000000000000000000000000000000001'

export async function probeLiquidity(client: Client, block: Snapshot, c: Config, token: Address) {
  requireThat(!isAddressEqual(token, c.validatorToken), 'identical Fee AMM tokens')
  const feeManager = Addresses.feeManager
  const discovery = {
    address: Addresses.addressRegistry,
    abi: discoveryAbi,
    functionName: 'isImplicitlyApproved',
    blockNumber: block.number,
  } as const
  const [implicitlyApproved, controlApproved, code, minLiquidity, position] = await Promise.all([
    client.readContract({ ...discovery, args: [feeManager] }),
    client.readContract({ ...discovery, args: [controlAddress] }),
    client.request({ method: 'eth_getCode', params: [feeManager, toHex(block.number)] }),
    client.readContract({
      address: feeManager,
      abi: Abis.feeAmm,
      functionName: 'MIN_LIQUIDITY',
      blockNumber: block.number,
    }),
    inventory(client, block.number, c, token),
  ])
  requireThat(implicitlyApproved === true && controlApproved === false, 'TIP-1035 discovery failed')

  // Inert account code alone cannot return the nonempty ABI results above. Reject executable
  // lookalikes even when the registry reports the expected capability.
  requireThat(
    code === '0x' ||
      code === '0x00' ||
      code === '0xfe' ||
      code === '0xef' ||
      code === '0x60006000fd',
    'unknown FeeManager account code: cannot establish native dispatch',
  )
  requireThat(minLiquidity > 0n, 'invalid LP capability readback')
  const expectedId = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [token, c.validatorToken]),
  )
  requireThat(position.poolId === expectedId, 'unexpected ordered Fee AMM pool ID')
  return {
    position,
    observed: {
      lpPlannerId,
      chainId,
      addressRegistry: discovery.address,
      feeManager,
      implicitlyApproved,
      controlAddress,
      controlApproved,
      codeHash: keccak256(code),
      minLiquidity: String(minLiquidity),
      token,
      validatorToken: c.validatorToken,
      poolId: position.poolId,
    },
  }
}

export function requireUnplannedLiquidity(liquidityHash: unknown) {
  requireThat(liquidityHash === undefined, 'LP receipt supplied; reconcile, do not replan')
}

export async function liquidityPlan(
  client: Client,
  block: Snapshot,
  c: Config,
  token: Address,
  amount: FeeUnits,
) {
  const call = liquidityMintCall(c, token, amount)
  const { position, observed: lpCapability } = await probeLiquidity(client, block, c, token)
  requireThat(position.ammAllowance === 0n, 'reconcile existing AMM allowance')
  requireThat(position.treasuryBalance >= amount + c.minGas, 'insufficient treasury inventory/gas')
  const simulation = await client.simulateContract({
    account: c.treasury,
    address: call.to,
    abi: Abis.feeAmm,
    functionName: 'mint',
    args: [token, c.validatorToken, amount, c.treasury],
    blockNumber: block.number,
  })
  requireThat(simulation.result > 0n, 'expected positive simulated LP shares')
  return {
    lpPlannerId,
    lpCapability,
    position,
    simulatedShares: simulation.result,
    plan: {
      step: 'liquidity',
      chainId,
      sender: c.treasury,
      feeToken: c.validatorToken,
      atomic: true,
      calls: [call],
    },
  }
}
