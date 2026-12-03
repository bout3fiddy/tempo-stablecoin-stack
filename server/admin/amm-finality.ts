import {
  isAddressEqual as eq,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Hex,
} from 'viem'
import { Abis } from 'viem/tempo'
import { chainSnapshot, type Client, type Snapshot } from '../../chain/deploy/network.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import type { Network } from '../submission/broadcast.ts'
import { effects, need, type Intent, type Pins } from './amm-policy.ts'
import { manager, position } from './amm-chain.ts'
import type { SignedProof } from './amm-journal.ts'
import { feeUnits, tokenUnits, type FeeUnits } from '../../shared/units.ts'

type Receipt = Awaited<ReturnType<Client['getTransactionReceipt']>>

function verifyIdentity(r: Receipt, p: Pins, hash: Hex) {
  need(
    r.transactionHash === hash &&
      eq(r.from, p.treasury) &&
      (r.feePayer == null || eq(r.feePayer, p.treasury)) &&
      (r.feeToken == null || eq(r.feeToken, p.validatorToken)),
    'Wrong receipt identity',
  )
  need(
    r.logs.length <= 64 &&
      r.logs.every(
        (l) => eq(l.address, p.token) || eq(l.address, p.validatorToken) || eq(l.address, manager),
      ) &&
      new Set(r.logs.map((l) => l.logIndex)).size === r.logs.length &&
      r.logs.every(
        (l) =>
          Number.isSafeInteger(l.logIndex) &&
          l.logIndex >= 0 &&
          !l.removed &&
          l.blockHash === r.blockHash &&
          l.transactionHash === hash &&
          l.blockNumber === r.blockNumber &&
          l.transactionIndex === r.transactionIndex,
      ),
    'Inconsistent receipt logs',
  )
}

function poolEffects(r: Receipt, p: Pins, terms: Intent): { spend: FeeUnits; shares: bigint } {
  const logs = r.logs.filter((l) => eq(l.address, manager))
  const userLogs = r.logs.filter((l) => eq(l.address, p.token))

  if (r.status === 'reverted') {
    need(!logs.length && !userLogs.length, 'Unexpected effects on revert')
    return { spend: feeUnits(0n), shares: 0n }
  }

  need(r.status === 'success' && logs.length === 1, 'Unexpected pool events')

  if (terms.kind === 'mint') {
    const [event] = parseEventLogs({ abi: Abis.feeAmm, eventName: 'Mint', logs })
    const a = event?.args
    need(
      a &&
        eq(a.userToken, p.token) &&
        eq(a.validatorToken, p.validatorToken) &&
        eq(a.sender, p.treasury) &&
        eq(a.to, p.treasury) &&
        a.amountValidatorToken === feeUnits(BigInt(terms.amountUnits)) &&
        a.liquidity > 0n &&
        !userLogs.length,
      'LP mint evidence mismatch',
    )
    return { spend: feeUnits(a.amountValidatorToken), shares: a.liquidity }
  }

  const [event] = parseEventLogs({ abi: Abis.feeAmm, eventName: 'RebalanceSwap', logs })
  const [transfer] = parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs: userLogs })
  const a = event?.args,
    credit = transfer?.args
  need(
    a &&
      eq(a.userToken, p.token) &&
      eq(a.validatorToken, p.validatorToken) &&
      eq(a.swapper, p.treasury) &&
      a.amountIn > 0n &&
      a.amountOut === tokenUnits(BigInt(terms.amountUnits)) &&
      userLogs.length === 1 &&
      credit &&
      eq(credit.from, manager) &&
      eq(credit.to, p.treasury) &&
      credit.amount === a.amountOut,
    'Rebalance or treasury delivery evidence mismatch',
  )
  return { spend: feeUnits(a.amountIn), shares: 0n }
}

function feeDebit(r: Receipt, p: Pins, spend: FeeUnits, ceiling: FeeUnits) {
  const logs = r.logs.filter((l) => eq(l.address, p.validatorToken))
  const transfers = parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs })
  need(
    transfers.length === logs.length &&
      transfers.length === (spend ? 2 : 1) &&
      transfers.every((l) => eq(l.args.from, p.treasury) && eq(l.args.to, manager)),
    'Missing validator pull or fee debit',
  )

  // Match the native event's observed principal, not the quote or provider array order.
  const principal = transfers.findIndex((l) => l.args.amount === spend)
  need(!spend || principal >= 0, 'Missing matching validator pull')
  const fee = feeUnits(transfers[spend && principal === 0 ? 1 : 0]!.args.amount)
  need(fee > 0n && fee <= ceiling, 'Invalid fee debit')
  return String(fee)
}

async function proveExpiry(
  client: Client,
  p: Pins,
  terms: Intent,
  head: Snapshot,
  hash: Hex,
  lookup: Network['lookup'],
): Promise<SignedProof | null> {
  if (head.timestamp < BigInt(terms.validBefore)) return null

  const nonce = await client.getTransactionCount({ address: p.treasury, blockNumber: head.number })
  need(nonce === terms.nonce, 'Signed nonce unresolved without its receipt')

  if ((await lookup(hash)) !== 'absent') return null

  const [reviewed, canonical] = await Promise.all([
    client.getBlock({ blockNumber: BigInt(terms.at.block) }),
    client.getBlock({ blockNumber: head.number }),
  ])
  need(
    head.number > BigInt(terms.at.block) &&
      reviewed.number === BigInt(terms.at.block) &&
      reviewed.hash === terms.at.blockHash &&
      canonical.number === head.number &&
      canonical.hash === head.hash &&
      canonical.timestamp === head.timestamp,
    'Noncanonical expiry evidence',
  )
  return {
    state: 'expired',
    block: String(head.number),
    blockHash: head.hash,
    timestamp: Number(head.timestamp),
    nonce,
    receipt: 'absent',
    transaction: 'absent',
  }
}

async function finalizeSuccessProof(
  client: Client,
  p: Pins,
  terms: Intent,
  blockNumber: bigint,
  common: { block: string; blockHash: Hex; feeUnits: string },
  spend: bigint,
  shares: bigint,
  e: ReturnType<typeof effects>,
): Promise<SignedProof> {
  if (terms.kind === 'rebalance') {
    const balanceAt = (height: bigint) =>
      client.readContract({
        abi: Abis.tip20,
        address: p.token,
        functionName: 'balanceOf',
        args: [p.treasury],
        blockNumber: height,
      })
    const [before, after] = await Promise.all([
      balanceAt(blockNumber - 1n),
      balanceAt(blockNumber),
    ])
    need(
      tokenUnits(after - before) === tokenUnits(BigInt(terms.amountUnits)),
      'Finalized treasury credit mismatch',
    )
  }

  const after = await position(client, p, blockNumber)
  return {
    state: 'finalized',
    ...common,
    after,
    validatorSpendUnits: String(spend),
    lpReceiveShares: String(shares),
    previewMatch:
      String(spend) === e.validatorSpendUnits &&
      String(shares) === e.lpReceiveShares &&
      after.userUnits === e.afterUserUnits &&
      after.validatorUnits === e.afterValidatorUnits &&
      after.shares === e.afterShares &&
      after.totalShares === e.afterTotalShares,
  }
}

export async function finality(
  client: Client,
  p: Pins,
  terms: Intent,
  hash: Hex,
  lookup: Network['lookup'],
  clock: Pick<Clock, 'now'>,
): Promise<SignedProof | null> {
  const head = await chainSnapshot(client, clock)
  let r: Receipt

  try {
    r = await client.getTransactionReceipt({ hash })
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) {
      return proveExpiry(client, p, terms, head, hash, lookup)
    }

    throw error
  }

  if (r.blockNumber > head.number) return null

  const blockNumber = r.blockNumber
  const block = await client.getBlock({ blockNumber })
  need(blockNumber >= BigInt(terms.at.block), 'Noncanonical receipt')
  need(block.number === blockNumber, 'Noncanonical receipt')
  need(block.hash === r.blockHash, 'Noncanonical receipt')
  need(block.transactions[r.transactionIndex] === hash, 'Noncanonical receipt')
  need(block.timestamp < BigInt(terms.validBefore), 'Noncanonical receipt')
  verifyIdentity(r, p, hash)
  const e = effects(terms)
  const { spend, shares } = poolEffects(r, p, terms)
  const fee = feeDebit(r, p, spend, feeUnits(BigInt(e.maximumFeeUnits)))
  const common = { block: String(blockNumber), blockHash: r.blockHash, feeUnits: fee }
  const proof: SignedProof =
    r.status === 'success'
      ? await finalizeSuccessProof(client, p, terms, blockNumber, common, spend, shares, e)
      : { state: 'reverted', ...common }

  const count = await client.getTransactionCount({ address: p.treasury, blockNumber })
  need(count > terms.nonce, 'Missing canonical treasury nonce consumption')
  need(
    (await client.getBlock({ blockNumber })).hash === r.blockHash,
    'Missing canonical treasury nonce consumption',
  )
  need(
    (await client.getBlock({ blockNumber: head.number })).hash === head.hash,
    'Missing canonical treasury nonce consumption',
  )
  return proof
}
