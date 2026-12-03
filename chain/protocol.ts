import { getAddress, parseAbi, zeroAddress, type Address } from 'viem'
import { tempoModerato } from 'viem/chains'

import { operationRef as encodeRef } from '../shared/protocol/reference.ts'

export const chainId = tempoModerato.id
export const callCap = 100_000_000n
export const supplyCap = 10_000_000_000n

// Typed consumer surface. contracts/build.py produces the compiler's complete ABI for publication.
export const controllerAbi = parseAbi([
  'constructor(address token_, address admin_, address issuer_)',
  'event Minted(bytes32 indexed ref, address indexed account, uint256 units)',
  'event Redeemed(bytes32 indexed ref, address indexed account, uint256 units)',
  'event IssuerChanged(address indexed previous, address indexed current)',
  'function mint(bytes32 ref, address recipient, uint256 units)',
  'function redeem(bytes32 ref, uint256 units)',
  'function setIssuer(address next_issuer)',
  'function token() view returns (address)',
  'function admin() view returns (address)',
  'function issuer() view returns (address)',
  'function minted(bytes32) view returns (bool)',
  'function redeemed(address, bytes32) view returns (bool)',
  'function CALL_CAP() view returns (uint256)',
  'function SUPPLY_CAP() view returns (uint256)',
])

export function address(value: unknown, field: string): Address {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`invalid ${field} address`)
  }

  const normalized = getAddress(value)

  if (normalized === zeroAddress) throw new Error(`zero ${field} address`)

  return normalized
}

export function operationRef(controller: Address, kind: 'deposit' | 'redemption', uuid: string) {
  if (kind !== 'deposit' && kind !== 'redemption') throw new Error('invalid reference kind')

  return encodeRef(chainId, controller, kind, uuid)
}
