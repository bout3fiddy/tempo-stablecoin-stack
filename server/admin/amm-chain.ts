import { getAddress, isAddressEqual as eq, keccak256, parseAbi, toHex, type Address } from 'viem'
import { Abis, Actions, Addresses, Formatters } from 'viem/tempo'
import {
  chainSnapshot,
  discoverRoute,
  type Client,
  type Snapshot,
} from '../../chain/deploy/network.ts'
import {
  ammCall,
  effects,
  type Amount,
  envelope,
  need,
  type Intent,
  type Kind,
  type Pins,
  type Position,
} from './amm-policy.ts'
import { feeCeiling } from '../submission/fees.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

type Wall = Pick<Clock, 'now'>

export const manager = Addresses.feeManager
const registry = parseAbi(['function isImplicitlyApproved(address) view returns (bool)'])
const poolFields = [
  'userUnits',
  'validatorUnits',
  'shares',
  'totalShares',
  'm',
  'n',
  'scale',
] as const

export async function position(client: Client, p: Pins, blockNumber: bigint) {
  const call = { address: manager, abi: Abis.feeAmm, blockNumber } as const
  const args = [p.token, p.validatorToken] as const
  const [id, reserves, shares, supply] = await Promise.all([
    client.readContract({ ...call, functionName: 'getPoolId', args }),
    client.readContract({ ...call, functionName: 'getPool', args }),
    client.readContract({
      ...call,
      functionName: 'liquidityBalances',
      args: [p.poolId, p.treasury],
    }),
    client.readContract({ ...call, functionName: 'totalSupply', args: [p.poolId] }),
  ])
  need(id === p.poolId, 'Ordered pool unavailable')
  need(shares <= supply, 'Ordered pool unavailable')
  need(supply > 0n, 'Ordered pool unavailable')
  return {
    userUnits: String(reserves.reserveUserToken),
    validatorUnits: String(reserves.reserveValidatorToken),
    shares: String(shares),
    totalShares: String(supply),
  }
}

async function canonical(client: Client, head: Snapshot, clock: Wall) {
  const age = clock.now() / 1000 - Number(head.timestamp)
  need(age >= -10, 'Stale or noncanonical chain state')
  need(age <= 120, 'Stale or noncanonical chain state')
  need(
    (await client.getBlock({ blockNumber: head.number })).hash === head.hash,
    'Stale or noncanonical chain state',
  )
}

async function snapshot(client: Client, p: Pins, clock: Wall) {
  const head = await chainSnapshot(client, clock)
  const blockNumber = head.number
  const call = { address: manager, abi: Abis.feeAmm, blockNumber } as const
  const discovery = {
    address: Addresses.addressRegistry,
    abi: registry,
    functionName: 'isImplicitlyApproved',
    blockNumber,
  } as const
  const [anchor, route, pool, approved, control, code, m, n, scale, quote, paused] =
    await Promise.all([
      client.getBlock({ blockNumber: p.anchor }),
      discoverRoute(client, head),
      position(client, p, blockNumber),
      client.readContract({ ...discovery, args: [manager] }),
      client.readContract({ ...discovery, args: ['0x0000000000000000000000000000000000000001'] }),
      client.request({ method: 'eth_getCode', params: [manager, toHex(blockNumber)] }),
      client.readContract({ ...call, functionName: 'M' }),
      client.readContract({ ...call, functionName: 'N' }),
      client.readContract({ ...call, functionName: 'SCALE' }),
      client.readContract({
        address: p.token,
        abi: Abis.tip20,
        blockNumber,
        functionName: 'quoteToken',
      }),
      client.readContract({
        address: p.token,
        abi: Abis.tip20,
        blockNumber,
        functionName: 'paused',
      }),
    ])
  need(approved, 'Unverified native Fee AMM deployment')
  need(!control, 'Unverified native Fee AMM deployment')
  need(keccak256(code) === p.codeHash, 'Unverified native Fee AMM deployment')
  need(head.number >= p.anchor, 'Unverified native Fee AMM deployment')
  need(anchor.hash === p.anchorHash, 'Unverified native Fee AMM deployment')
  need(eq(route.validatorToken, p.validatorToken), 'Fee route unavailable')
  need(eq(quote, p.validatorToken), 'Fee route unavailable')
  need(!paused, 'Fee route unavailable')
  need(m > 0n, 'Fee route unavailable')
  need(n > 0n, 'Fee route unavailable')
  need(scale > 0n, 'Fee route unavailable')
  await canonical(client, head, clock)
  const at: Position = {
    ...pool,
    timestamp: Number(head.timestamp),
    block: String(blockNumber),
    blockHash: head.hash,
    validator: getAddress(route.validator),
    m: String(m),
    n: String(n),
    scale: String(scale),
  }
  return { at, head }
}

async function direct(
  client: Client,
  blockNumber: bigint,
  token: Address,
  sender: Address,
  receiver: Address,
) {
  const [ok, reason] = await client.readContract({
    ...Actions.receivePolicy.validate.call({ token, sender, receiver }),
    blockNumber,
  })
  need(ok, 'Token delivery to the reviewed destination is uncertain')
  need(reason === 0, 'Token delivery to the reviewed destination is uncertain')
}

async function verifyPriorSnapshot(
  client: Client,
  at: Position,
  blockNumber: bigint,
  prior: Intent,
) {
  need(blockNumber >= BigInt(prior.at.block), 'Reviewed block no longer canonical')
  const priorBlock = await client.getBlock({ blockNumber: BigInt(prior.at.block) })
  need(priorBlock.hash === prior.at.blockHash, 'Reviewed block no longer canonical')

  for (const field of poolFields) {
    need(at[field] === prior.at[field], 'Reviewed pool changed; wait for expiry and review again')
  }
}

async function simulateAmmQuote(
  client: Client,
  p: Pins,
  kind: Kind,
  units: Amount,
  blockNumber: bigint,
  params: { nonce: number; price: bigint; priority: bigint; validBefore: number; prior?: Intent },
) {
  const call = ammCall(p, kind, units)
  const formatted = Formatters.formatTransactionRequest({
    type: 'tempo',
    from: p.treasury,
    feeToken: p.validatorToken,
    calls: [call],
    nonceKey: 0n,
    nonce: params.nonce,
    maxFeePerGas: params.price,
    maxPriorityFeePerGas: params.priority,
    validBefore: params.validBefore,
  })

  // The pinned formatter represents zero call value as empty bytes. JSON-RPC quantity zero
  // is 0x0. Keep the simulated call explicitly identical to the signed zero-value call.
  const request = {
    ...formatted,
    chainId: toHex(p.chainId),
    calls: [{ ...call, value: toHex(call.value) }],
  }
  const height = toHex(blockNumber)
  type SimulationRpc = {
    Method: 'eth_call' | 'eth_estimateGas'
    Parameters: [typeof request, typeof height]
    ReturnType: `0x${string}`
  }
  const estimate = BigInt(
    await client.request<SimulationRpc>({ method: 'eth_estimateGas', params: [request, height] }),
  )
  const gas = params.prior ? BigInt(params.prior.gas) : (estimate * 12n) / 10n + 5000n
  need(estimate > 0n, 'Gas estimate outside bounds')
  need(estimate <= gas, 'Gas estimate outside bounds')
  need(gas <= 2_000_000n, 'Gas estimate outside bounds')
  const output = await client.request<SimulationRpc>({
    method: 'eth_call',
    params: [{ ...request, gas: toHex(gas) }, height],
  })
  need(/^0x[\da-f]{64}$/i.test(output), 'Missing native executable quote')
  return { gas, quoteUnits: String(BigInt(output)) }
}

export function planner(client: Client, p: Pins, clock: Wall) {
  async function quote(id: string, kind: Kind, units: Amount, prior?: Intent): Promise<Intent> {
    const { at, head } = await snapshot(client, p, clock)
    const blockNumber = head.number

    if (prior) await verifyPriorSnapshot(client, at, blockNumber, prior)

    if (kind === 'rebalance') {
      need(units <= tokenUnits(BigInt(at.userUnits)), 'Not enough accumulated demousd')
    }

    const token = { address: p.validatorToken, abi: Abis.tip20, blockNumber } as const
    const [finalNonce, pendingNonce, balance, allowance, tipHex] = await Promise.all([
      client.getTransactionCount({ address: p.treasury, blockNumber }),
      client.getTransactionCount({ address: p.treasury, blockTag: 'pending' }),
      client.readContract({ ...token, functionName: 'balanceOf', args: [p.treasury] }),
      client.readContract({ ...token, functionName: 'allowance', args: [p.treasury, manager] }),
      client.request({ method: 'eth_maxPriorityFeePerGas' }),
      direct(client, blockNumber, p.validatorToken, p.treasury, manager),
      kind === 'rebalance' && direct(client, blockNumber, p.token, manager, p.treasury),
    ])
    need(allowance === 0n, 'Treasury allowance or nonce conflict')
    need(pendingNonce === finalNonce, 'Treasury allowance or nonce conflict')
    if (prior) need(prior.nonce === finalNonce, 'Treasury allowance or nonce conflict')
    const tip = BigInt(tipHex)
    const base = head.baseFeePerGas
    need(base != null, 'Current gas price unavailable')
    need(base > 0n, 'Current gas price unavailable')
    const price = prior ? BigInt(prior.maxFeePerGas) : base * 2n + tip
    const priority = prior ? BigInt(prior.maxPriorityFeePerGas) : tip
    need(tip <= priority, 'Current fee exceeds reviewed bounds')
    need(base + priority <= price, 'Current fee exceeds reviewed bounds')
    const validBefore = prior?.validBefore ?? at.timestamp + 240
    need(validBefore > Math.max(clock.now() / 1000, at.timestamp), 'Preview expired')
    const { gas, quoteUnits } = await simulateAmmQuote(client, p, kind, units, blockNumber, {
      nonce: finalNonce,
      price,
      priority,
      validBefore,
      ...(prior && { prior }),
    })
    const r: Intent = {
      id,
      kind,
      chainId: p.chainId,
      token: p.token,
      validatorToken: p.validatorToken,
      treasury: p.treasury,
      poolId: p.poolId,
      amountUnits: String(units),
      quoteUnits,
      at: prior?.at ?? at,
      nonce: finalNonce,
      nonceKey: 0,
      validBefore,
      gas: String(gas),
      maxFeePerGas: String(price),
      maxPriorityFeePerGas: String(priority),
    }
    envelope(p, r)
    if (prior) need(prior.quoteUnits === r.quoteUnits, 'Executable quote changed')
    const spend = feeUnits(BigInt(effects(r).validatorSpendUnits))
    need(
      feeUnits(balance) >= spend + feeCeiling(gas, price),
      'Insufficient treasury validator inventory',
    )
    await canonical(client, head, clock)
    return r
  }

  return { snapshot: async () => (await snapshot(client, p, clock)).at, quote }
}
