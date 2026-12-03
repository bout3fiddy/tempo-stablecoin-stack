import { isAddressEqual as eq, parseEventLogs, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { callCap, supplyCap } from '../protocol.ts'
import {
  bindings,
  creation,
  deployment,
  finalReceipt,
  route,
  type Client,
  type Snapshot,
} from '../deploy/network.ts'
import { authorities, readiness, readRoles } from '../deploy/preflight.ts'
import { liquidityEvidence } from '../deploy/evidence.ts'
import { liquidityPlan, lpPlannerId, probeLiquidity } from '../deploy/liquidity.ts'
import { checkpointInput } from '../deploy/roleHistory.ts'
import { issuerRole } from '../deploy/plans.ts'
import { check, match, type Base, type Context, type Review, type Stage } from './policy.ts'
import type { Journal } from './journal.ts'
import { canonicalReceipt } from './receipt.ts'

type Receipt = Awaited<ReturnType<typeof finalReceipt>>

export async function canonical(client: Client, block: Snapshot) {
  const age = Math.floor(Date.now() / 1000) - Number(block.timestamp)
  check(age >= -10 && age <= 120, 'Stale snapshot')
  check(
    (await client.getBlock({ blockNumber: block.number })).hash === block.hash,
    'Snapshot no longer canonical',
  )
}

function checkpoint() {
  const path = process.env.DEMOUSD_ROLE_CHECKPOINT
  const digest = process.env.DEMOUSD_ROLE_CHECKPOINT_SHA256
  check(Boolean(path) === Boolean(digest), 'Checkpoint and digest must be supplied together')
  return path && digest ? checkpointInput(path, digest) : undefined
}

export function receiptIdentity(r: Receipt, hash: Hex, sender: Address) {
  check(r.transactionHash === hash && eq(r.from, sender), 'Unexpected receipt identity')
  check(
    r.logs.length <= 256 &&
      r.logs.every(
        (log) =>
          !log.removed &&
          log.transactionHash === hash &&
          log.blockHash === r.blockHash &&
          log.blockNumber === r.blockNumber &&
          log.transactionIndex === r.transactionIndex,
      ),
    'Inconsistent receipt logs',
  )
}

export function roleEvents(r: Receipt, c: Base, token: Address, controller: Address, rev: Review) {
  const logs = r.logs.filter((l) => eq(l.address, token))
  const cap = parseEventLogs({ abi: Abis.tip20, eventName: 'SupplyCapUpdate', logs })
  check(
    cap.length === 1 &&
      eq(cap[0]!.args.updater, c.admin) &&
      cap[0]!.args.newSupplyCap === supplyCap,
    'Missing native supply cap event',
  )
  const updates = parseEventLogs({ abi: Abis.tip20, eventName: 'RoleMembershipUpdated', logs })
  const holders = [controller, ...rev.context.remove!]
  check(
    holders.length === updates.length &&
      holders.every((a, i) => {
        const args = updates[i]!.args
        return (
          args.hasRole === (i === 0) &&
          eq(args.account, a) &&
          args.role === issuerRole &&
          eq(args.sender, c.admin)
        )
      }),
    'Missing or unexpected native role change',
  )
}

async function checkToken(client: Client, n: bigint, c: Base, token: Address) {
  const tip = { address: token, abi: Abis.tip20, blockNumber: n } as const
  const [native, name, symbol, currency, decimals, quote, supply, paused] = await Promise.all([
    client.readContract({
      abi: Abis.tip20Factory,
      address: Addresses.tip20Factory,
      functionName: 'isTIP20',
      args: [token],
      blockNumber: n,
    }),
    client.readContract({ ...tip, functionName: 'name' }),
    client.readContract({ ...tip, functionName: 'symbol' }),
    client.readContract({ ...tip, functionName: 'currency' }),
    client.readContract({ ...tip, functionName: 'decimals' }),
    client.readContract({ ...tip, functionName: 'quoteToken' }),
    client.readContract({ ...tip, functionName: 'totalSupply' }),
    client.readContract({ ...tip, functionName: 'paused' }),
  ])
  check(native && !eq(token, c.validatorToken), 'Missing created TIP-20')
  check(
    name === 'demousd' &&
      symbol === name &&
      currency === 'USD' &&
      decimals === 6 &&
      eq(quote, c.validatorToken) &&
      supply === 0n &&
      !paused,
    'Created token readback mismatch',
  )
}

// Re-read each prerequisite at ONE recent finalized height. Never trust progress flags or hashes
// from a config file. Exact signed envelopes still have to verify against the reserved terms.
export async function inspect(
  client: Client,
  head: Snapshot,
  db: Journal,
  count: number,
  planLp = false,
) {
  const c = db.policy
  const n = head.number
  const ctx: Context = {}
  const cfg = { ...db.config }
  const receipts: Partial<Record<Stage, { hash: Hex; blockNumber: string; blockHash: Hex }>> = {}

  async function receipt(s: Stage) {
    const a = db.attempt(s)
    const r = await canonicalReceipt(client, n, a.hash)
    receiptIdentity(r, a.hash, a.review.plan.sender)
    receipts[s] = { hash: a.hash, blockNumber: String(r.blockNumber), blockHash: r.blockHash }
    cfg[`${s}Hash`] = a.hash
    return { r, a }
  }

  check(Number.isInteger(count) && count >= 0 && count <= 4, 'Invalid setup stage')
  const feeRoute = await route(client, head, c)
  const result = { ctx, cfg, receipts }

  if (count === 0) return result

  const factory = await receipt('factory')
  const { token, startBlock } = await creation(client, n, c, factory.a.hash)
  ctx.token = token
  await checkToken(client, n, c, token)

  if (count === 1) return result

  const deploy = await receipt('controller')
  match(deploy.a.review.context.token, token)
  const init = deploy.a.review.plan.calls[0]!.data
  const controller = await deployment(client, n, c, deploy.a.hash, init)
  ctx.controller = controller
  const state = await bindings(client, n, c, token, controller)
  check(
    state.callLimit === callCap &&
      state.supplyLimit === supplyCap &&
      !state.paused &&
      state.supply === 0n,
    'Unexpected controller caps, pause or pre-seed supply',
  )
  const roles = await readRoles(client, c, token, controller, startBlock, n, checkpoint())
  check(
    roles.admins.length === 1 &&
      eq(roles.admins[0]!, c.admin) &&
      roles.privilegedBurners.length === 0,
    'Unexpected pre-seed authorities',
  )

  if (count === 2) {
    ctx.remove = roles.issuers.filter((a) => !eq(a, controller))
    check(
      ctx.remove.every((a) => eq(a, c.admin) || eq(a, c.deployer)),
      'Unexpected token issuer',
    )
    return { ...result, controllerAlreadyIssuer: ctx.remove.length !== roles.issuers.length }
  }

  const role = await receipt('roles')
  match(role.a.review.context.token, token)
  match(role.a.review.context.controller, controller)
  roleEvents(role.r, c, token, controller, role.a.review)
  check(state.cap === supplyCap && authorities(c, controller, roles), 'Role or cap readback failed')

  if (planLp) {
    check(count === 3, 'Cannot plan liquidity after mint')
    const native = await liquidityPlan(client, head, c, token, c.liquidityUnits)
    ctx.lpPlannerId = native.lpPlannerId
    ctx.lpCapability = native.lpCapability
    check(native.position.issuerGas >= c.minGas, 'Insufficient issuer gas')
    return { ...result, native, position: native.position, feeRoute }
  }

  const { position, observed } = await probeLiquidity(client, head, c, token)
  ctx.lpPlannerId = lpPlannerId
  ctx.lpCapability = observed
  check(position.ammAllowance === 0n && position.issuerGas >= c.minGas, 'Allowance or issuer gas')

  if (count === 3) return { ...result, position }

  const lp = await receipt('liquidity')
  match(lp.a.review.context.token, token)
  match(lp.a.review.context.lpCapability, observed)
  const proof = await liquidityEvidence(
    client,
    n,
    c,
    token,
    position.poolId,
    lp.a.hash,
    c.liquidityUnits,
  )
  check(proof.liquidityMint.liquidity === position.lpShares, 'LP position differs from mint')
  match(readiness(c, controller, roles, state, position, true).reasons, [
    'insufficient demousd sponsor float',
  ])
  return { ...result, position }
}
