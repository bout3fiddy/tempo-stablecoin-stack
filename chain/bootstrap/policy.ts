import { isDeepStrictEqual } from 'node:util'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, type Address, type Hex } from 'viem'
import { lpPlannerId, type probeLiquidity } from '../deploy/liquidity.ts'
import { Addresses } from 'viem/tempo'
import { address, chainId } from '../protocol.ts'
import { verifiedController } from '../deploy/artifact.ts'
import {
  controllerPlan,
  factoryPlan,
  liquidityMintCall,
  readConfig,
  rolesPlan,
  units,
} from '../deploy/plans.ts'
import { feeCeiling } from '../../server/submission/fees.ts'
import { feeUnits } from '../../shared/units.ts'

export class Stop extends Error {}

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Stop(message)
}

export const stages = ['factory', 'controller', 'roles', 'liquidity'] as const
export type Stage = (typeof stages)[number]

export function stage(input: string | undefined): Stage {
  const s = stages.find((x) => x === input)
  check(s, 'Expected factory, controller, roles or liquidity')
  return s
}

export function base(raw: Record<string, unknown>) {
  const fields = [
    'admin',
    'issuer',
    'deployer',
    'treasury',
    'sponsor',
    'chainId',
    'validatorToken',
    'salt',
    'minGas',
    'minReserve',
    'minSponsor',
    'liquidityUnits',
    'maxFeeUnits',
  ]
  check(
    Object.keys(raw).every((k) => fields.includes(k)),
    'Unsupported bootstrap config field',
  )
  const config = readConfig(raw)
  const actors = [config.deployer, config.admin, config.treasury, config.sponsor, config.issuer]
  check(!actors.includes(config.validatorToken), 'Gas token overlaps a setup account')
  const maxFeeUnits = feeUnits(units(raw.maxFeeUnits, 'maxFeeUnits'))
  const liquidityUnits = feeUnits(units(raw.liquidityUnits, 'liquidityUnits'))
  check(maxFeeUnits <= config.minGas, 'Gas inventory floor must cover setup fee ceiling')
  check(liquidityUnits >= config.minReserve, 'Liquidity below reserve floor')
  return { ...config, chainId, maxFeeUnits, liquidityUnits }
}

export type Base = ReturnType<typeof base>
export type Capability = Awaited<ReturnType<typeof probeLiquidity>>['observed']
export type Context = {
  token?: Address
  controller?: Address
  remove?: Address[]
  lpPlannerId?: string
  lpCapability?: Capability
}
export type Plan = ReturnType<typeof factoryPlan>

export type Compiler = () => Pick<ReturnType<typeof verifiedController>, 'bytecode'>

// An encoder or a previous release's observation is not an authorization to send.
export function compatiblePlanner() {
  check(lpPlannerId === 'moderato:42431:tip-1035:fee-manager-mint-only:v1', 'Unknown LP planner')
}

export function rebuild(
  s: Stage,
  c: Base,
  ctx: Context,
  compile: Compiler = verifiedController,
): Plan {
  if (s === 'factory') return factoryPlan(c)

  const token = address(ctx.token, 'created token')

  if (s === 'liquidity') {
    compatiblePlanner()
    const cap = ctx.lpCapability
    check(
      ctx.lpPlannerId === lpPlannerId &&
        cap?.lpPlannerId === lpPlannerId &&
        cap.chainId === chainId &&
        cap.token === token &&
        cap.validatorToken === c.validatorToken &&
        cap.addressRegistry === Addresses.addressRegistry &&
        cap.feeManager === Addresses.feeManager &&
        cap.implicitlyApproved === true &&
        cap.controlApproved === false,
      'Missing reviewed native LP capability',
    )
    return {
      step: s,
      chainId,
      sender: c.treasury,
      feeToken: c.validatorToken,
      atomic: true,
      calls: [liquidityMintCall(c, token, c.liquidityUnits)],
    }
  }

  if (s === 'controller') return controllerPlan(c, token, compile().bytecode)

  const controller = address(ctx.controller, 'created controller')
  const remove = ctx.remove
  check(remove && remove.length <= 2 && new Set(remove).size === remove.length, 'Invalid revokes')
  return rolesPlan(c, token, controller, remove)
}

export function match(actual: unknown, expected: unknown) {
  check(isDeepStrictEqual(actual, expected), 'Reviewed plan mismatch')
}

export type Review = {
  context: Context
  plan: Plan
  blockNumber: string
  blockHash: Hex
  timestamp: number
  nonce: number
  nonceKey: 0
  validBefore: number
  gas: string
  maxFeePerGas: string
  maxPriorityFeePerGas: string
}

export const expectedNonce = (s: Stage) => (s === 'controller' ? 1 : 0)

// Construct from explicit fields, never spread an imported envelope or accept extra calls.
export function envelope(c: Base, s: Stage, review: Review, compile?: Compiler) {
  const plan = rebuild(s, c, review.context, compile)
  match(review.plan, plan)
  check(review.nonceKey === 0 && review.nonce === expectedNonce(s), 'Wrong setup nonce')
  check(Number.isSafeInteger(review.timestamp) && review.timestamp > 0, 'Invalid timestamp')
  check(review.validBefore === review.timestamp + 300, 'Invalid setup expiry')

  for (const n of [review.gas, review.maxFeePerGas, review.maxPriorityFeePerGas]) {
    check(typeof n === 'string' && /^(0|[1-9]\d{0,19})$/.test(n), 'Invalid fee quote')
  }

  const gas = BigInt(review.gas)
  const maxFeePerGas = BigInt(review.maxFeePerGas)
  const maxPriorityFeePerGas = BigInt(review.maxPriorityFeePerGas)
  check(maxPriorityFeePerGas <= maxFeePerGas, 'Invalid priority fee')
  check(feeCeiling(gas, maxFeePerGas) <= c.maxFeeUnits, 'Setup fee exceeds operator ceiling')
  return TxEnvelopeTempo.from({
    chainId,
    calls: plan.calls,
    feeToken: plan.feeToken,
    nonceKey: 0n,
    nonce: BigInt(review.nonce),
    validBefore: review.validBefore,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  })
}

export function verifyBlob(c: Base, s: Stage, review: Review, raw: string, compile?: Compiler) {
  check(raw.length <= 131072 && /^0x76(?:[0-9A-Fa-f]{2})+$/.test(raw), 'Invalid signed blob')
  const bytes = raw.toLowerCase() as `0x76${string}`
  const signature = TxEnvelopeTempo.deserialize(bytes).signature
  check(signature?.type === 'secp256k1', 'Expected root secp256k1 signer')
  const tx = envelope(c, s, review, compile)
  check(
    TxEnvelopeTempo.serialize(tx, { signature }).toLowerCase() === bytes,
    'Signed envelope mismatch',
  )
  const payload = TxEnvelopeTempo.getSignPayload(tx)
  check(
    Secp256k1.verify({
      payload,
      signature: signature.signature,
      address: review.plan.sender,
    }),
    'Wrong setup signer',
  )
  return { bytes, hash: keccak256(bytes) }
}
