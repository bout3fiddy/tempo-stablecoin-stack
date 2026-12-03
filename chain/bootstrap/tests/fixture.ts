import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseAbiParameters,
  toHex,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import { liquidityPlan, lpPlannerId } from '../../deploy/liquidity.ts'
import { route, type Client, type Snapshot } from '../../deploy/network.ts'
import { json } from '../files.ts'
import { issuerRole, liquidityMintCall } from '../../deploy/plans.ts'
import { supplyCap } from '../../protocol.ts'
import { base, stages, type Capability } from '../policy.ts'
import type { Journal } from '../journal.ts'
import { feeUnits } from '../../../shared/units.ts'

export const key = generatePrivateKey()
export const addr = (i: number) => toHex(i, { size: 20 })
export const adminKey = generatePrivateKey(),
  treasuryKey = generatePrivateKey()
export const compile = () => ({ bytecode: '0x6000' as const })
export const cfg = {
  chainId: 42431,
  deployer: privateKeyToAccount(key).address,
  admin: privateKeyToAccount(adminKey).address,
  issuer: addr(3),
  sponsor: addr(4),
  treasury: privateKeyToAccount(treasuryKey).address,
  validatorToken: getAddress('0x20c0000000000000000000000000000000000001'),
  salt: toHex(1n, { size: 32 }),
  minGas: '100000',
  minReserve: '1000000',
  minSponsor: '1000000',
  liquidityUnits: '10000000',
  maxFeeUnits: '100000',
}
export const token = getAddress('0x20c000000000000000000000abfabcdebbac1234'),
  controller = getAddress('0xabefcd0123456789abcdef0123456789abcdef01')
export const head = {
  number: 55n,
  hash: toHex(55, { size: 32 }),
  timestamp: BigInt(Math.floor(Date.now() / 1000)),
  miner: addr(10),
  baseFeePerGas: 1000n,
}
export const hashes = [1, 2, 3, 4].map((n) => toHex(n, { size: 32 }))
export const init = '0x6000'
const poolId = keccak256(
  encodeAbiParameters(parseAbiParameters('address,address'), [token, cfg.validatorToken]),
)
export const lpCapability: Capability = {
  lpPlannerId,
  chainId: 42431,
  addressRegistry: Addresses.addressRegistry,
  feeManager: Addresses.feeManager,
  implicitlyApproved: true,
  controlAddress: addr(1),
  controlApproved: false,
  codeHash: keccak256('0x'),
  minLiquidity: '1000',
  token,
  validatorToken: cfg.validatorToken,
  poolId,
}

export async function lpOutput(client: Client) {
  const c = base(cfg)
  const block = head as Snapshot
  const native = await liquidityPlan(client, block, c, token, c.liquidityUnits)
  const feeRoute = await route(client, block, c)
  return JSON.parse(json({ blockNumber: head.number, blockHash: head.hash, feeRoute, ...native }))
}

export function lpTransaction(hash: Hex) {
  return {
    type: 'tempo',
    chainId: cfg.chainId,
    feeToken: cfg.validatorToken,
    from: cfg.treasury,
    hash,
    blockHash: head.hash,
    blockNumber: head.number,
    transactionIndex: 0,
    calls: [liquidityMintCall(base(cfg), token, feeUnits(BigInt(cfg.liquidityUnits)))],
  }
}

// Synthetic historical attempts for readback/RPC tests; never imported by live entry points.
export const prior = {
  config: cfg,
  policy: base(cfg),
  attempt(s: (typeof stages)[number]) {
    const i = stages.indexOf(s)
    return {
      hash: hashes[i],
      review: {
        context: { token, controller, remove: [], lpPlannerId, lpCapability },
        plan: {
          sender: [cfg.deployer, cfg.deployer, cfg.admin, cfg.treasury][i],
          calls: [{ data: init }],
        },
      },
    }
  },
} as unknown as Journal

export function events(s: number, transactionHash: Hex) {
  const log = (address: Address, topics: readonly unknown[], data: Hex, logIndex = 0) => ({
    address,
    topics,
    data,
    logIndex,
    transactionIndex: 0,
    transactionHash,
    blockNumber: head.number,
    blockHash: head.hash,
    removed: false,
  })

  if (s === 0)
    return [
      log(
        Addresses.tip20Factory,
        encodeEventTopics({
          abi: Abis.tip20Factory,
          eventName: 'TokenCreated',
          args: { token },
        }),
        encodeAbiParameters(parseAbiParameters('string,string,string,address,address,bytes32'), [
          'demousd',
          'demousd',
          'USD',
          cfg.validatorToken,
          cfg.admin,
          cfg.salt,
        ]),
      ),
    ]

  if (s === 1) return []

  if (s === 2)
    return [
      log(
        token,
        encodeEventTopics({
          abi: Abis.tip20,
          eventName: 'SupplyCapUpdate',
          args: { updater: cfg.admin, newSupplyCap: supplyCap },
        }),
        '0x',
      ),
      log(
        token,
        encodeEventTopics({
          abi: Abis.tip20,
          eventName: 'RoleMembershipUpdated',
          args: { role: issuerRole, account: controller, sender: cfg.admin },
        }),
        encodeAbiParameters([{ type: 'bool' }], [true]),
        1,
      ),
    ]

  return [
    log(
      Addresses.feeManager,
      encodeEventTopics({
        abi: Abis.feeAmm,
        eventName: 'Mint',
        args: { to: cfg.treasury, userToken: token, validatorToken: cfg.validatorToken },
      }),
      encodeAbiParameters(parseAbiParameters('address,uint256,uint256'), [
        cfg.treasury,
        BigInt(cfg.liquidityUnits),
        1000n,
      ]),
    ),
    log(
      cfg.validatorToken,
      encodeEventTopics({
        abi: Abis.tip20,
        eventName: 'Transfer',
        args: {
          from: cfg.treasury,
          to: Addresses.feeManager,
        },
      }),
      encodeAbiParameters([{ type: 'uint256' }], [BigInt(cfg.liquidityUnits)]),
      1,
    ),
  ]
}

export function receipt(s: number, hash: Hex) {
  return {
    status: 'success',
    blockNumber: head.number,
    blockHash: head.hash,
    transactionHash: hash,
    from: [cfg.deployer, cfg.deployer, cfg.admin, cfg.treasury][s],
    contractAddress: s === 1 ? controller : null,
    logs: events(s, hash),
    transactionIndex: 0,
  }
}

export function network(factoryLanded = true) {
  return {
    async getChainId() {
      return cfg.chainId
    },
    async getBlock() {
      return head
    },
    async getTransactionCount() {
      return 0
    },
    async simulateContract(q: { functionName: string }) {
      return { result: q.functionName === 'mint' ? 1000n : token }
    },
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      return receipt(hashes.indexOf(hash), hash)
    },
    async getCode() {
      return '0x6001'
    },
    async getTransaction(q?: { hash: Hex }) {
      if (q && q.hash === hashes[3]) return lpTransaction(q.hash)

      return {
        hash: hashes[1],
        from: cfg.deployer,
        blockHash: head.hash,
        type: 'tempo',
        calls: [{ data: init }],
      }
    },
    async getContractEvents() {
      return []
    },
    async estimateGas() {
      return 0x12345n
    },
    async call() {
      return { data: '0x' }
    },
    async request({ method }: { method: string }) {
      if (method === 'eth_getCode') return '0x'

      if (method === 'eth_maxPriorityFeePerGas') return '0x1'

      throw Error('Unexpected request')
    },
    async readContract(q: { functionName: string; address: Address; args: unknown[] }) {
      if (q.functionName === 'hasRole') {
        const [account, role] = q.args
        return (
          (account === cfg.admin && role === zeroHash) ||
          (account === controller && role === issuerRole)
        )
      }

      if (q.functionName === 'balanceOf') return q.address === token ? 0n : 50_000_000n

      if (q.functionName === 'isTIP20') {
        return q.args[0] === cfg.validatorToken || (factoryLanded && q.args[0] === token)
      }

      const reads: Record<string, unknown> = {
        validatorTokens: cfg.validatorToken,
        getTokenAddress: token,
        name: 'demousd',
        symbol: 'demousd',
        currency: 'USD',
        decimals: 6,
        paused: false,
        token,
        admin: cfg.admin,
        issuer: cfg.issuer,
        CALL_CAP: 100_000_000n,
        SUPPLY_CAP: supplyCap,
        quoteToken: cfg.validatorToken,
        totalSupply: q.address === token ? 0n : 1200n,
        supplyCap,
        getRoleAdmin: zeroHash,
        getPool: { reserveValidatorToken: BigInt(cfg.liquidityUnits) },
        getPoolId: poolId,
        MIN_LIQUIDITY: 1000n,
        isImplicitlyApproved: q.args?.[0] === Addresses.feeManager,
        liquidityBalances: 1000n,
        allowance: 0n,
      }

      if (!(q.functionName in reads)) throw Error('Unexpected read')

      return reads[q.functionName]
    },
  }
}
