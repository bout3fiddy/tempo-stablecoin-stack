import { AccountConfig } from 'ox/tempo'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import {
  replacement,
  requireRecovery,
  type LimitedKey,
  type Owners,
  type Window,
} from '../../chain/recovery/plan.ts'
import { successfulInclusion } from '../../chain/recovery/inclusion.ts'
import { verifyConfig, verifyLimitedKey } from '../../chain/recovery/state.ts'
import type { Clock } from '../../shared/runtime/index.ts'

// Only the journal adapter supplies the signed hash and reviewed window.
export type ReviewedSubmission = {
  wallet: Address
  operationId: string
  transactionHash: Hex
  window: Window
}

type Plan = ReturnType<typeof replacement>
type FetchedTx = Awaited<ReturnType<Client['getTransaction']>>

function verifyReplacementEnvelope(
  transaction: FetchedTx,
  hash: Hex,
  blockHash: Hex,
  owners: Owners,
  window: Window,
  plan: Plan,
) {
  requireRecovery(transaction.type === 'tempo', 'Incorrect replacement envelope')
  requireRecovery(transaction.hash === hash, 'Incorrect replacement envelope')
  requireRecovery(transaction.blockHash === blockHash, 'Incorrect replacement envelope')
  requireRecovery(isAddressEqual(transaction.from, owners.a), 'Incorrect replacement envelope')
  requireRecovery(!transaction.keyAuthorization, 'Incorrect replacement envelope')
  requireRecovery(!transaction.authorizationList?.length, 'Incorrect replacement envelope')
  requireRecovery(transaction.validAfter === window.validAfter, 'Incorrect replacement envelope')
  requireRecovery(transaction.validBefore === window.validBefore, 'Incorrect replacement envelope')
  requireRecovery(transaction.calls.length === 2, 'Incorrect replacement envelope')

  for (const [index, expected] of plan.calls.entries()) {
    const call = transaction.calls[index]
    requireRecovery(call?.to, 'Incorrect replacement call')
    requireRecovery(isAddressEqual(call.to, expected.to), 'Incorrect replacement call')
    requireRecovery(call.data === expected.data, 'Incorrect replacement call')
    requireRecovery((call.value ?? 0n) === 0n, 'Incorrect replacement call')
  }
}

export async function finalizedReplacement(
  client: Client,
  clock: Pick<Clock, 'now'>,
  submission: ReviewedSubmission,
  owners: Owners,
  grant: LimitedKey,
  expectedCurrent: Hex,
) {
  const plan = replacement(owners, grant, submission.window)
  requireRecovery(
    AccountConfig.getCommitment(plan.currentConfig) === expectedCurrent,
    'Possession is not bound to enrolled configuration',
  )
  const head = await chainSnapshot(client, clock)
  const hash = submission.transactionHash
  const [{ receipt, block }, transaction] = await Promise.all([
    successfulInclusion(client, head.number, hash),
    client.getTransaction({ hash }),
  ])
  requireRecovery(isAddressEqual(receipt.from, owners.a), 'Incorrect recovery receipt')
  requireRecovery(
    block.timestamp >= BigInt(submission.window.validAfter),
    'Incorrect recovery receipt',
  )
  requireRecovery(
    block.timestamp < BigInt(submission.window.validBefore),
    'Incorrect recovery receipt',
  )
  verifyReplacementEnvelope(transaction, hash, receipt.blockHash, owners, submission.window, plan)
  await Promise.all([
    verifyConfig(client, owners.a, head.number, plan.nextConfig),
    verifyLimitedKey(client, owners.a, grant, plan.expiry, null, head.number),
  ])
  const canonical = await client.getBlock({ blockNumber: head.number })
  const now = clock.now()
  const time = BigInt(Math.floor(now / 1000))
  const frozenPeriod = submission.window.recoveryPeriodSeconds !== undefined
  requireRecovery(head.hash, 'Uncertain or expired finalized grant')
  requireRecovery(canonical.hash === head.hash, 'Uncertain or expired finalized grant')
  requireRecovery(time >= head.timestamp - 10n, 'Uncertain or expired finalized grant')
  requireRecovery(time <= head.timestamp + 120n, 'Uncertain or expired finalized grant')

  if (!frozenPeriod) {
    requireRecovery(time < plan.expiry, 'Uncertain or expired finalized grant')
    requireRecovery(head.timestamp < plan.expiry, 'Uncertain or expired finalized grant')
  }

  // For a frozen schedule, record native activation at inclusion even if reconciliation was
  // offline through expiry. This historical fact cannot authenticate an expired limited key.
  const activatedAt = new Date(frozenPeriod ? Number(block.timestamp) * 1000 : now)
  return {
    activatedAt,
    expiresAt: new Date(Number(plan.expiry) * 1000),
    hash: head.hash,
    number: head.number,
    commitment: AccountConfig.getCommitment(plan.nextConfig),
  }
}
