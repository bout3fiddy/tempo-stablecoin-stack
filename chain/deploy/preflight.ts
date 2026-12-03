import { isAddressEqual, keccak256, stringToHex, zeroHash, type Address } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { callCap, supplyCap } from '../protocol.ts'
import { requireThat, type Client, type bindings } from './network.ts'
import { issuerRole, type Config } from './plans.ts'
import { scanRolePage, type PinnedPage } from './roleHistory.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

// Enumerate ALL candidate holders from token birth. hasRole is (account, role), not OZ order.
// Fail closed on missing history, excessive scan or an unexpected role admin.
export async function readRoles(
  client: Client,
  c: Config,
  token: Address,
  controller: Address,
  startBlock: bigint,
  blockNumber: bigint,
  previous?: PinnedPage,
) {
  const history = await scanRolePage(client, token, startBlock, blockNumber, previous)
  const t = { address: token, abi: Abis.tip20, blockNumber } as const
  const candidates = new Set([
    c.admin,
    c.deployer,
    c.issuer,
    c.initialIssuer,
    c.sponsor,
    c.treasury,
    controller,
    ...history.candidates,
  ])

  for (const role of [issuerRole, zeroHash]) {
    const admin = await client.readContract({ ...t, functionName: 'getRoleAdmin', args: [role] })
    requireThat(admin === zeroHash, 'unexpected role administrator')
  }

  const issuers: Address[] = [],
    admins: Address[] = [],
    privilegedBurners: Address[] = []
  const burnAt = keccak256(stringToHex('BURN_AT_ROLE'))
  const burnBlocked = keccak256(stringToHex('BURN_BLOCKED_ROLE'))

  for (const account of candidates) {
    const flags = await Promise.all(
      [issuerRole, zeroHash, burnAt, burnBlocked].map((role) =>
        client.readContract({ ...t, functionName: 'hasRole', args: [account, role] }),
      ),
    )
    const [issuer, admin, arbitraryBurn, blockedBurn] = flags

    if (arbitraryBurn || blockedBurn) privilegedBurners.push(account)

    if (issuer) issuers.push(account)

    if (admin) admins.push(account)
  }

  return { issuers, admins, privilegedBurners, issuerAdminRole: zeroHash }
}

export type Roles = Awaited<ReturnType<typeof readRoles>>

export async function poolPosition(client: Client, blockNumber: bigint, c: Config, token: Address) {
  const amm = { address: Addresses.feeManager, abi: Abis.feeAmm, blockNumber } as const
  const args = [token, c.validatorToken] as const
  const poolId = await client.readContract({ ...amm, functionName: 'getPoolId', args })
  const [pool, lpShares, lpSupply] = await Promise.all([
    client.readContract({ ...amm, functionName: 'getPool', args }),
    client.readContract({ ...amm, functionName: 'liquidityBalances', args: [poolId, c.treasury] }),
    client.readContract({ ...amm, functionName: 'totalSupply', args: [poolId] }),
  ])
  requireThat(poolId !== zeroHash && lpShares <= lpSupply, 'invalid Fee AMM pool readback')
  return { poolId, ...pool, lpShares, lpSupply }
}

export async function inventory(client: Client, blockNumber: bigint, c: Config, token: Address) {
  const gas = { address: c.validatorToken, abi: Abis.tip20, blockNumber } as const
  const [position, treasuryBalance, issuerGas, sponsorBalance, ammAllowance] = await Promise.all([
    poolPosition(client, blockNumber, c, token),
    client.readContract({ ...gas, functionName: 'balanceOf', args: [c.treasury] }),
    client.readContract({ ...gas, functionName: 'balanceOf', args: [c.issuer] }),
    client.readContract({ ...gas, address: token, functionName: 'balanceOf', args: [c.sponsor] }),
    client.readContract({
      ...gas,
      functionName: 'allowance',
      args: [c.treasury, Addresses.feeManager],
    }),
  ])
  return {
    ...position,
    reserveUserToken: tokenUnits(position.reserveUserToken),
    reserveValidatorToken: feeUnits(position.reserveValidatorToken),
    treasuryBalance: feeUnits(treasuryBalance),
    issuerGas: feeUnits(issuerGas),
    sponsorBalance: feeUnits(sponsorBalance),
    ammAllowance,
  }
}

export function authorities(c: Config, controller: Address, roles: Roles) {
  return (
    roles.privilegedBurners.length === 0 &&
    roles.issuers.length === 1 &&
    isAddressEqual(roles.issuers[0]!, controller) &&
    roles.admins.length === 1 &&
    isAddressEqual(roles.admins[0]!, c.admin)
  )
}

export function readiness(
  c: Config,
  controller: Address,
  roles: Roles,
  token: Awaited<ReturnType<typeof bindings>>,
  i: Awaited<ReturnType<typeof inventory>>,
  hasFinalizedLpProof: boolean,
) {
  const reasons = []

  if (!authorities(c, controller, roles)) reasons.push('unexpected role holders')

  if (
    token.callLimit !== callCap ||
    token.supplyLimit !== supplyCap ||
    token.cap !== supplyCap ||
    token.supply > supplyCap ||
    token.paused
  )
    reasons.push('token caps or pause')

  if (i.reserveValidatorToken < c.minReserve) reasons.push('insufficient validator reserves')

  if (i.lpShares === 0n || i.lpShares > i.lpSupply) reasons.push('missing treasury LP position')

  if (i.ammAllowance !== 0n) reasons.push('residual AMM approval')

  if (i.issuerGas < c.minGas) reasons.push('insufficient issuer gas')

  if (i.sponsorBalance < c.minSponsor) reasons.push('insufficient demousd sponsor float')

  if (!hasFinalizedLpProof) reasons.push('missing finalized LP receipt')

  return { ready: reasons.length === 0, reasons }
}
