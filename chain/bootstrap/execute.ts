import { getContractAddress, TransactionNotFoundError } from 'viem'
import { feeCeiling } from '../../server/submission/fees.ts'
import { lookupReceipt } from './receipt.ts'
import { checkBackup } from './backup.ts'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client, type Snapshot } from '../deploy/network.ts'
import { system } from '../../shared/runtime/index.ts'
import { json } from './files.ts'
import { hash } from '../deploy/plans.ts'
import { lpPlannerId, probeLiquidity } from '../deploy/liquidity.ts'
import { canonical, inspect } from './readback.ts'
import { check, envelope, expectedNonce, match, rebuild, stages, Stop } from './policy.ts'
import type { Base, Plan, Review, Stage } from './policy.ts'
import type { Journal } from './journal.ts'

type PlannerAnchor = { blockNumber?: unknown; blockHash?: unknown }
type PlannerOutput = PlannerAnchor & { plan: unknown }

async function anchor(client: Client, head: Snapshot, p: PlannerAnchor) {
  check(
    typeof p.blockNumber === 'string' && /^(0|[1-9]\d{0,19})$/.test(p.blockNumber),
    'Invalid plan snapshot height',
  )
  const n = BigInt(p.blockNumber)
  check(n <= head.number, 'Plan not finalized')
  const block = await client.getBlock({ blockNumber: n })
  check(
    block.number === n && block.hash === hash(p.blockHash, 'plan anchor'),
    'Plan anchor mismatch',
  )
  await canonical(client, block)
  return block
}

// Narrow consumer check for preflight/manifest stdout, not a substitute for running the planner.
export async function checkLpAnchor(client: Client, db: Journal, output: Record<string, unknown>) {
  const head = await chainSnapshot(client, system.clock)
  const block = await anchor(client, head, output)
  const attempt = db.attempt('liquidity')
  const ctx = attempt.review.context
  check(ctx.token && ctx.controller, 'Missing LP deployment pins')
  match(output.token, ctx.token)
  match(output.controller, ctx.controller)
  match(output.chainId, db.policy.chainId)
  match(output.liquidityHash, attempt.hash)
  match(output.factoryHash, db.attempt('factory').hash)
  match(output.controllerHash, db.attempt('controller').hash)

  if ('schemaVersion' in output) match(output.rolesHash, db.attempt('roles').hash)

  const { observed } = await probeLiquidity(client, block, db.policy, ctx.token)
  match(output.lpPlannerId, lpPlannerId)
  match(output.lpCapability, observed)
  match(ctx.lpCapability, observed)
  await canonical(client, block)
}

async function available(client: Client, head: Snapshot, s: Stage, p: Plan, c: Base) {
  const address = p.sender
  const nonce = expectedNonce(s)
  const blockNumber = head.number
  const [finalized, pending, balance] = await Promise.all([
    client.getTransactionCount({ address, blockNumber }),
    client.getTransactionCount({ address, blockTag: 'pending' }),
    client.readContract({
      address: c.validatorToken,
      abi: Abis.tip20,
      blockNumber,
      functionName: 'balanceOf',
      args: [address],
    }),
  ])
  check(finalized === nonce && pending === nonce, 'Nonce conflict: reconcile; do not replace')
  const spend = p.step === 'liquidity' ? c.liquidityUnits : 0n
  check(balance >= c.minGas + spend, 'Insufficient setup gas or validator liquidity')
}

async function prerequisites(client: Client, head: Snapshot, db: Journal, s: Stage) {
  const state = await inspect(client, head, db, stages.indexOf(s), s === 'liquidity')
  const ctx = state.ctx
  const c = db.policy

  if (s === 'factory') {
    const factory = {
      address: Addresses.tip20Factory,
      abi: Abis.tip20Factory,
      blockNumber: head.number,
    } as const
    const predicted = await client.readContract({
      ...factory,
      functionName: 'getTokenAddress',
      args: [c.deployer, c.salt],
    })
    const exists = await client.readContract({
      ...factory,
      functionName: 'isTIP20',
      args: [predicted],
    })
    check(exists === false, 'Predicted token already exists: reconcile factory history')
    const simulated = await client.simulateContract({
      ...factory,
      account: c.deployer,
      functionName: 'createToken',
      args: ['demousd', 'demousd', 'USD', c.validatorToken, c.admin, c.salt],
    })
    match(simulated.result, predicted)

    // This constructor does not call the future token. Estimate its actual verified init at the
    // available deployer nonce before factory CREATE, with extra headroom over the later quote.
    const controller = rebuild('controller', c, { token: predicted }, db.compile)
    const price = await gasPrice(client, head)
    const estimate = await client.estimateGas({
      account: c.deployer,
      calls: controller.calls,
      feeToken: c.validatorToken,
      type: 'tempo',
      nonceKey: 0n,
      nonce: 0,
      blockNumber: head.number,
      validBefore: Number(head.timestamp) + 300,
      ...price,
    })
    check(
      estimate > 0n && feeCeiling(estimate * 2n + 10000n, price.maxFeePerGas) <= c.maxFeeUnits,
      'Controller CREATE exceeds immutable setup budget at current price; do not send factory',
    )
  }

  if (s === 'controller') {
    const address = getContractAddress({ from: c.deployer, nonce: BigInt(expectedNonce(s)) })
    const code = await client.getCode({ address, blockNumber: head.number })
    check(code === undefined || code === '0x', 'Predicted controller address already occupied')
  }

  if (s === 'roles') {
    check(
      'controllerAlreadyIssuer' in state && !state.controllerAlreadyIssuer,
      'Controller already has issuance authority',
    )
  }

  const native = 'native' in state ? state.native : undefined

  if (s === 'liquidity') {
    check(
      native &&
        'position' in state &&
        state.position.lpSupply === 0n &&
        state.position.lpShares === 0n &&
        state.position.reserveValidatorToken === 0n &&
        state.position.reserveUserToken === 0n,
      'Not an empty bootstrap pool',
    )
  }

  const plan = rebuild(s, c, ctx, db.compile)
  await available(client, head, s, plan, c)

  if (native) match(plan, native.plan)

  return {
    plan,
    context: ctx,
    receipts: state.receipts,
    native,
    feeRoute: 'feeRoute' in state ? state.feeRoute : undefined,
  }
}

function request(r: Omit<Review, 'gas'>) {
  return {
    account: r.plan.sender,
    chainId: 42431,
    type: 'tempo' as const,
    feeToken: r.plan.feeToken,
    calls: r.plan.calls,
    nonce: r.nonce,
    nonceKey: 0n,
    validBefore: r.validBefore,
    maxFeePerGas: BigInt(r.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(r.maxPriorityFeePerGas),
  }
}

async function simulate(client: Client, head: Snapshot, r: Review) {
  check(
    r.validBefore > Math.max(Number(head.timestamp), Date.now() / 1000),
    'Attempt expired; reconcile, never replace',
  )
  await client.call({ ...request(r), gas: BigInt(r.gas), blockNumber: head.number })
  await canonical(client, head)
}

async function gasPrice(client: Client, head: Snapshot) {
  const tip = BigInt(await client.request({ method: 'eth_maxPriorityFeePerGas' }))
  check(head.baseFeePerGas != null && head.baseFeePerGas > 0n && tip >= 0n, 'Missing gas price')
  return { maxFeePerGas: head.baseFeePerGas * 2n + tip, maxPriorityFeePerGas: tip }
}

export async function prepare(client: Client, db: Journal, s: Stage, input: PlannerOutput) {
  return db.lock(async () => {
    check(!db.review(s), 'Stage already reserved: retrieve its existing review')
    const head = await chainSnapshot(client, system.clock)
    const block = await anchor(client, head, input)
    const proof = db.expiryAnchor(s)

    if (proof) {
      const n = BigInt(String(proof.block))
      check(
        n <= block.number && (await client.getBlock({ blockNumber: n })).hash === proof.blockHash,
        'Expiry proof no longer finalized and canonical',
      )
    }

    // For LP, replay the complete planner output at its own recent finalized block, not
    // just the encoder. Submission repeats prerequisites at the then-current finalized head.
    const snapshot = s === 'liquidity' ? block : head
    const { plan, context, receipts, native, feeRoute } = await prerequisites(
      client,
      snapshot,
      db,
      s,
    )

    if (native) {
      match(
        input,
        JSON.parse(
          json({ blockNumber: snapshot.number, blockHash: snapshot.hash, feeRoute, ...native }),
        ),
      )
    }

    match(input.plan, plan)
    const price = await gasPrice(client, snapshot)
    const draft = {
      plan,
      context,
      blockNumber: String(snapshot.number),
      blockHash: snapshot.hash,
      timestamp: Number(snapshot.timestamp),
      nonce: expectedNonce(s),
      nonceKey: 0 as const,
      validBefore: Number(snapshot.timestamp) + 300,
      maxPriorityFeePerGas: String(price.maxPriorityFeePerGas),
      maxFeePerGas: String(price.maxFeePerGas),
    }
    const estimate = await client.estimateGas({ ...request(draft), blockNumber: snapshot.number })
    check(estimate > 0n, 'Missing gas estimate')
    const review = { ...draft, gas: String((estimate * 12n) / 10n + 5000n) }
    envelope(db.policy, s, review, db.compile)
    await simulate(client, snapshot, review)

    for (const prior of stages) {
      const proof = receipts[prior]

      if (proof) db.confirm(prior, proof)
    }

    db.reserve(s, review)
    return review
  })
}

async function reviewAnchor(client: Client, head: Snapshot, review: Review) {
  const n = BigInt(review.blockNumber)
  check(n <= head.number, 'Review is above finalized head')
  const block = await client.getBlock({ blockNumber: n })
  check(
    block.hash === review.blockHash && Number(block.timestamp) === review.timestamp,
    'Approved review snapshot changed',
  )
}

// Manual release only. No new review, signature or broadcast in this transaction.
export async function expire(client: Client, db: Journal, s: Stage) {
  return db.lock(async () => {
    const current = db.active(s)
    check(current, 'No unresolved reservation')
    const { review, id } = current
    envelope(db.policy, s, review, db.compile)
    const head = await chainSnapshot(client, system.clock)
    check(head.timestamp >= BigInt(review.validBefore), 'Not expired at finalized head')
    await reviewAnchor(client, head, review)
    let absentHash = null

    if (db.db.prepare('SELECT id FROM attempt WHERE id=?').get(id)) {
      absentHash = db.attempt(s).hash
      check((await lookupReceipt(client, absentHash)) === null, 'Stored hash has a receipt: verify')

      try {
        await client.getTransaction({ hash: absentHash })
        throw new Stop('Stored hash still known to node; reconcile')
      } catch (error) {
        if (!(error instanceof TransactionNotFoundError)) throw error
      }
    }

    const expected = await prerequisites(client, head, db, s)
    match(review.plan, expected.plan)
    match(review.context, expected.context)
    await canonical(client, head)
    db.db
      .prepare('INSERT INTO expired VALUES(?,?,?,?,?)')
      .run(id, String(head.number), head.hash, Number(head.timestamp), absentHash)
    return { expiredGeneration: id, finalizedBlock: String(head.number), hash: head.hash }
  })
}

export async function verified(client: Client, db: Journal, count: number) {
  const head = await chainSnapshot(client, system.clock)
  const result = await inspect(client, head, db, count)
  await canonical(client, head)
  return result
}

// Not-found is the only RPC error that can lead to a broadcast. A present but reverted,
// unfinalized or mismatched receipt always takes the verify-only branch, never a replacement.
export async function submit(client: Client, db: Journal, s: Stage, backupPath: string) {
  return db.lock(async () => {
    const a = db.attempt(s)
    const head = await chainSnapshot(client, system.clock)
    const receipt = await lookupReceipt(client, a.hash)

    if (receipt !== null) {
      check(receipt.transactionHash === a.hash, 'Unexpected receipt hash')
      const result = await inspect(client, head, db, stages.indexOf(s) + 1)
      await canonical(client, head)
      return { finalized: result.receipts[s] }
    }

    checkBackup(db.path, backupPath, db.db)
    await reviewAnchor(client, head, a.review)
    const expected = await prerequisites(client, head, db, s)
    match(a.review.plan, expected.plan)
    match(a.review.context, expected.context)
    await simulate(client, head, a.review)
    check(a.review.validBefore > Date.now() / 1000, 'Expired after simulation: reconcile')
    const sent = await client.sendRawTransaction({ serializedTransaction: a.bytes }).catch(() => {
      throw new Stop('Submission outcome unknown: verify stored hash before any retry')
    })
    check(sent === a.hash, 'Unexpected RPC hash: reconcile committed attempt')
    return { submitted: a.hash }
  })
}
