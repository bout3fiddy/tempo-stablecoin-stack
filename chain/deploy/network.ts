import {
  createPublicClient,
  getAddress,
  http,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import type { Clock } from '../../shared/runtime/index.ts'
import { chainId, controllerAbi } from '../protocol.ts'
import type { Config } from './plans.ts'

export function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

export function connect() {
  return createPublicClient({
    chain: tempoModerato,
    transport: http(undefined, {
      retryCount: 0,
      timeout: 10_000,
    }),
  })
}

export type Client = ReturnType<typeof connect>

// `clock` is the wall clock the head's age is judged against (runtime.clock in the service).
export async function chainSnapshot(client: Client, clock: Pick<Clock, 'now'>) {
  requireThat((await client.getChainId()) === chainId, 'RPC is not Moderato')
  const block = await client.getBlock({ blockTag: 'finalized' })
  const age = BigInt(Math.floor(clock.now() / 1000)) - block.timestamp
  requireThat(age >= -10n && age <= 120n, 'stale finalized head or incorrect host clock')
  return block
}

export type Snapshot = Awaited<ReturnType<typeof chainSnapshot>>

export async function discoverRoute(client: Client, block: Snapshot) {
  const blockNumber = block.number
  const validator = getAddress(block.miner)
  requireThat(validator !== zeroAddress, 'missing finalized fee recipient')
  const validatorToken = await client.readContract({
    address: Addresses.feeManager,
    abi: Abis.feeManager,
    functionName: 'validatorTokens',
    args: [validator],
    blockNumber,
  })
  requireThat(validatorToken !== zeroAddress, 'validator has no explicit fee route')
  return { validator, validatorToken }
}

export async function route(client: Client, block: Snapshot, c: Config) {
  const blockNumber = block.number
  const { validator, validatorToken } = await discoverRoute(client, block)
  requireThat(isAddressEqual(validatorToken, c.validatorToken), 'unexpected validator fee route')
  const native = await client.readContract({
    address: Addresses.tip20Factory,
    abi: Abis.tip20Factory,
    functionName: 'isTIP20',
    args: [validatorToken],
    blockNumber,
  })
  const token = { address: validatorToken, abi: Abis.tip20, blockNumber } as const
  const [currency, decimals, paused] = await Promise.all([
    client.readContract({ ...token, functionName: 'currency' }),
    client.readContract({ ...token, functionName: 'decimals' }),
    client.readContract({ ...token, functionName: 'paused' }),
  ])
  requireThat(native && currency === 'USD' && decimals === 6 && !paused, 'unusable gas token')
  return { validator, validatorToken }
}

export async function finalReceipt(client: Client, head: bigint, hash: Hex) {
  const r = await client.getTransactionReceipt({ hash })
  requireThat(r.status === 'success' && r.blockNumber <= head, 'unsuccessful or unfinalized tx')
  const block = await client.getBlock({ blockNumber: r.blockNumber })
  requireThat(r.blockHash === block.hash && r.transactionHash === hash, 'noncanonical receipt')
  return r
}

export async function creation(client: Client, head: bigint, c: Config, factoryHash: Hex) {
  const r = await finalReceipt(client, head, factoryHash)
  requireThat(isAddressEqual(r.from, c.deployer), 'wrong factory caller')
  const created = parseEventLogs({
    abi: Abis.tip20Factory,
    eventName: 'TokenCreated',
    logs: r.logs.filter((log) => isAddressEqual(log.address, Addresses.tip20Factory)),
  })
  requireThat(created.length === 1, 'expected one native TokenCreated')
  const a = created[0]!.args
  requireThat(
    a.name === 'demousd' &&
      a.symbol === 'demousd' &&
      a.currency === 'USD' &&
      isAddressEqual(a.admin, c.admin) &&
      isAddressEqual(a.quoteToken, c.validatorToken) &&
      a.salt === c.salt,
    'unexpected factory creation arguments',
  )
  const expected = await client.readContract({
    address: Addresses.tip20Factory,
    abi: Abis.tip20Factory,
    functionName: 'getTokenAddress',
    args: [c.deployer, c.salt],
    blockNumber: head,
  })
  requireThat(isAddressEqual(a.token, expected), 'wrong factory-derived address')
  return { token: getAddress(a.token), startBlock: r.blockNumber }
}

export async function deployment(client: Client, head: bigint, c: Config, txHash: Hex, init: Hex) {
  const r = await finalReceipt(client, head, txHash)
  requireThat(r.contractAddress && isAddressEqual(r.from, c.deployer), 'expected direct CREATE')
  const tx = await client.getTransaction({ hash: txHash })
  const calls = tx.type === 'tempo' ? tx.calls : [{ to: tx.to, data: tx.input, value: tx.value }]
  const [call] = calls
  requireThat(
    tx.hash === txHash &&
      tx.blockHash === r.blockHash &&
      isAddressEqual(tx.from, c.deployer) &&
      calls.length === 1 &&
      call &&
      !call.to &&
      (call.value ?? 0n) === 0n &&
      call.data === init,
    'unexpected controller init code',
  )
  const controller = getAddress(r.contractAddress)
  requireThat(await client.getCode({ address: controller, blockNumber: head }), 'missing code')
  return controller
}

export async function bindings(
  client: Client,
  blockNumber: bigint,
  c: Config,
  token: Address,
  controller: Address,
) {
  const t = { address: token, abi: Abis.tip20, blockNumber } as const
  const k = { address: controller, abi: controllerAbi, blockNumber } as const
  const [
    boundToken,
    admin,
    issuer,
    callLimit,
    supplyLimit,
    decimals,
    currency,
    quote,
    supply,
    cap,
    paused,
  ] = await Promise.all([
    client.readContract({ ...k, functionName: 'token' }),
    client.readContract({ ...k, functionName: 'admin' }),
    client.readContract({ ...k, functionName: 'issuer' }),
    client.readContract({ ...k, functionName: 'CALL_CAP' }),
    client.readContract({ ...k, functionName: 'SUPPLY_CAP' }),
    client.readContract({ ...t, functionName: 'decimals' }),
    client.readContract({ ...t, functionName: 'currency' }),
    client.readContract({ ...t, functionName: 'quoteToken' }),
    client.readContract({ ...t, functionName: 'totalSupply' }),
    client.readContract({ ...t, functionName: 'supplyCap' }),
    client.readContract({ ...t, functionName: 'paused' }),
  ])
  requireThat(
    isAddressEqual(boundToken, token) &&
      isAddressEqual(admin, c.admin) &&
      isAddressEqual(issuer, c.issuer),
    'unexpected controller binding',
  )
  requireThat(
    decimals === 6 && currency === 'USD' && isAddressEqual(quote, c.validatorToken),
    'unexpected token metadata',
  )
  return {
    boundToken,
    admin,
    issuer,
    callLimit,
    supplyLimit,
    decimals,
    currency,
    quote,
    supply,
    cap,
    paused,
  }
}
