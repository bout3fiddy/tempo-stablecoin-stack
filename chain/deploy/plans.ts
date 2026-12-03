import {
  encodeDeployData,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { address, chainId, controllerAbi, supplyCap } from '../protocol.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'

export const issuerRole = keccak256(stringToHex('ISSUER_ROLE'))
export type Config = ReturnType<typeof readConfig>
export type Call = { to?: Address; data: Hex }

export function hash(value: unknown, field: string): Hex {
  if (typeof value !== 'string' || !/^0x[\da-f]{64}$/i.test(value)) {
    throw new Error(`invalid ${field}: expected bytes32`)
  }

  return value.toLowerCase() as Hex
}

export function units(value: unknown, field: string) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,10}$/.test(value) || BigInt(value) > supplyCap) {
    throw new Error(`invalid ${field}: expected positive bounded decimal units`)
  }

  return BigInt(value)
}

export function readConfig(raw: Record<string, unknown>) {
  if (raw.chainId !== chainId) throw new Error('Moderato only')

  const actors = {
    admin: address(raw.admin, 'admin'),
    issuer: address(raw.issuer, 'issuer'),
    deployer: address(raw.deployer, 'deployer'),
    sponsor: address(raw.sponsor, 'sponsor'),
    treasury: address(raw.treasury, 'treasury'),
  }

  if (new Set(Object.values(actors)).size !== 5) throw new Error('five distinct actors required')

  return {
    ...actors,
    initialIssuer: address(raw.initialIssuer ?? actors.issuer, 'initialIssuer'),
    validatorToken: address(raw.validatorToken, 'validatorToken'),
    salt: hash(raw.salt, 'salt'),
    // Floors on fee-token inventory: the issuer's and treasury's gas, the sponsor's float and
    // the pool's validator-side reserve.
    minGas: feeUnits(units(raw.minGas, 'minGas')),
    minSponsor: feeUnits(units(raw.minSponsor, 'minSponsor')),
    minReserve: feeUnits(units(raw.minReserve, 'minReserve')),
  }
}

// Unsigned intent only; callers cannot supply arbitrary calldata via the CLI.
function plan(step: string, sender: Address, config: Config, calls: Call[]) {
  return { step, chainId, sender, feeToken: config.validatorToken, atomic: true, calls }
}

export function factoryPlan(c: Config) {
  const data = encodeFunctionData({
    abi: Abis.tip20Factory,
    functionName: 'createToken',
    args: ['demousd', 'demousd', 'USD', c.validatorToken, c.admin, c.salt],
  })
  return plan('factory', c.deployer, c, [{ to: Addresses.tip20Factory, data }])
}

export function controllerPlan(c: Config, token: Address, bytecode: Hex) {
  if (!/^0x(?:[\da-f]{2})+$/i.test(bytecode)) throw new Error('invalid creation bytecode')

  const args = [token, c.admin, c.initialIssuer] as const
  const data = encodeDeployData({ abi: controllerAbi, bytecode, args })
  return plan('controller', c.deployer, c, [{ data }])
}

export function rolesPlan(c: Config, token: Address, controller: Address, remove: Address[]) {
  const cap = encodeFunctionData({
    abi: Abis.tip20,
    functionName: 'setSupplyCap',
    args: [supplyCap],
  })
  const grant = encodeFunctionData({
    abi: Abis.tip20,
    functionName: 'grantRole',
    args: [issuerRole, controller],
  })
  const calls: Call[] = [
    { to: token, data: cap },
    { to: token, data: grant },
  ]

  for (const holder of remove) {
    if (holder !== c.deployer && holder !== c.admin) throw new Error('unexpected bootstrap issuer')

    calls.push({
      to: token,
      data: encodeFunctionData({
        abi: Abis.tip20,
        functionName: 'revokeRole',
        args: [issuerRole, holder],
      }),
    })
  }

  return plan('roles', c.admin, c, calls)
}

// Encoding only. This is not a readiness check or a plan.
export function liquidityMintCall(c: Config, token: Address, amount: FeeUnits) {
  if (isAddressEqual(token, c.validatorToken) || amount <= 0n || amount > supplyCap) {
    throw new Error('invalid validator-side liquidity')
  }

  const mint = encodeFunctionData({
    abi: Abis.feeAmm,
    functionName: 'mint',
    args: [token, c.validatorToken, amount, c.treasury],
  })
  return { to: Addresses.feeManager, data: mint } as const
}
