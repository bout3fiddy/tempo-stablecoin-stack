// Unit-test inputs only. Product bundles do not import this module.
import { encodeFunctionData, type Address } from 'viem'
import { deployment } from '../deployment'
import { paymentAbi, type Instruction } from '../payments/review'
import { units } from '../payments/terms'

export const m = deployment({
  chainId: 42431,
  decimals: 6,
  token: '0x2000000000000000000000000000000000000001',
  controller: '0x2000000000000000000000000000000000000002',
  sponsor: '0x2000000000000000000000000000000000000003',
  explorer: 'https://explore.testnet.tempo.xyz',
  maxFeeUnits: '100000',
})
export const id = '00000000-0000-4000-8000-000000000001'
export const owner = '0x1000000000000000000000000000000000000001'
export const recipient = '0x1000000000000000000000000000000000000002'

export function transfer(
  amount = '1.000001',
  from: Address = owner,
  entered: Address = recipient,
  master: Address = entered,
) {
  const instruction: Instruction = {
    id,
    owner: from,
    terms: { kind: 'transfer', amount, recipient: entered },
  }
  const call = {
    to: m.token,
    value: '0',
    data: encodeFunctionData({
      abi: paymentAbi,
      functionName: 'transfer',
      args: [entered, units(amount, 'transfer')],
    }),
  }
  const quote = {
    operationId: id,
    quoteId: '00000000-0000-4000-8000-000000000002',
    route: { outcome: 'credit', entered, master, expectedAddress: master, claimAuthority: null },
    from,
    chainId: m.chainId,
    calls: [call],
    feeToken: m.token,
    sponsor: m.sponsor,
    gas: '100000',
    maxFeePerGas: '1000000000',
    maxPriorityFeePerGas: '0',
    feeCeilingUnits: '100',
    nonce: '0',
    nonceKey: '1',
    formatVersion: 1,
    validAfter: String(Math.floor(Date.now() / 1000)),
    validBefore: String(Math.floor(Date.now() / 1000) + 120),
  }
  return { call, quote, instruction }
}
