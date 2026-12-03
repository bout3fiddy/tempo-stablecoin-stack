import { encodeAbiParameters, getAddress, keccak256, parseAbiParameters, zeroAddress } from 'viem'
import type { Address, Hex } from 'viem'

export type OperationKind = 'deposit' | 'corporate_deposit' | 'redemption' | 'transfer'
const referenceAbi = parseAbiParameters('string,uint256,address,string,bytes16')

/** Transfer is a ledger reference only; it adds no argument to TIP-20 transfer. */
export function operationRef(
  chainId: number,
  controller: Address,
  kind: OperationKind,
  id: string,
) {
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error('Invalid reference chain')

  if (!/^0x[\da-f]{40}$/i.test(controller) || getAddress(controller) === zeroAddress)
    throw new Error('Invalid reference controller')

  if (!['deposit', 'corporate_deposit', 'redemption', 'transfer'].includes(kind))
    throw new Error('Invalid reference kind')

  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) throw new Error('Invalid UUID')

  return keccak256(
    encodeAbiParameters(referenceAbi, [
      'demousd:v1',
      BigInt(chainId),
      getAddress(controller),
      kind === 'corporate_deposit' ? 'deposit' : kind,
      `0x${id.replaceAll('-', '')}` as Hex,
    ]),
  )
}
