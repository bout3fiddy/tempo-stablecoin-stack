import { isAddressEqual, isHash, parseEventLogs, zeroAddress, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Deployment, MintTerms, Receipt, ReceiptSource } from '../main/ports.ts'
import { settlement, type FinalizedEvidence } from '../submission/broadcast.ts'
import type { Attempt } from '../submission/outbox.ts'
import { feeUnits } from '../../shared/units.ts'

export async function canonicalHeader(
  source: ReceiptSource,
  chainId: number,
  hash: Hex,
  cached?: Receipt,
) {
  requireThat((await source.chainId()) === chainId, 'Unexpected RPC chain')
  requireThat(isHash(hash), 'Invalid transaction hash')
  const r = cached?.transactionHash === hash ? cached : await source.receipt(hash)

  if (!r || r.status === 'pending' || r.blockNumber > (await source.head())) return null

  requireThat(
    r.transactionHash === hash &&
      isHash(r.blockHash) &&
      (await source.blockHash(r.blockNumber)) === r.blockHash,
    'Receipt is not canonical',
  )
  return r
}

export function validateLogs(r: Receipt, logs = r.logs) {
  requireThat(
    logs.every(
      (l) =>
        !l.removed &&
        l.blockHash === r.blockHash &&
        l.blockNumber === r.blockNumber &&
        l.transactionHash === r.transactionHash &&
        Number.isSafeInteger(l.logIndex) &&
        l.logIndex >= 0,
    ) && uniqueIndices(logs),
    'Invalid receipt log set',
  )
}

// Protocol receipts use contiguous log indices. Avoid an additional receipt-sized allocation;
// tolerate arbitrary ordering in a short provider response, and either direction otherwise.
function uniqueIndices(logs: Receipt['logs']) {
  if (logs.length <= 256) return new Set(logs.map((l) => l.logIndex)).size === logs.length

  const base = logs[0]!.logIndex
  const direction = logs[1]!.logIndex > base ? 1 : -1
  return logs.every((l, i) => l.logIndex === base + i * direction)
}

export async function canonical(source: ReceiptSource, chainId: number, hash: Hex, hint?: Receipt) {
  const r = await canonicalHeader(source, chainId, hash, hint)

  if (r) validateLogs(r)

  return r
}

export interface MintEvidence extends FinalizedEvidence {
  mint: null | { controllerIndex: number; mintIndex: number; memoIndex: number }
}

// Raised only after all required token/controller evidence has matched. It is safe to index
// activity, but never to settle the obligation, when the separate validator-token debit is unclear.
export class UnverifiedIssuerFee extends Error {}

export function mintEvidence(
  p: Deployment,
  a: Attempt,
  terms: MintTerms,
  r: Receipt,
): MintEvidence {
  requireThat(
    a.kind === 'mint' &&
      a.chainId === p.chainId &&
      isAddressEqual(r.from, p.issuer) &&
      isAddressEqual(a.payer, p.issuer) &&
      isAddressEqual(a.feeToken, p.feeToken) &&
      r.blockNumber >= p.startBlock &&
      r.transactionHash === a.hash &&
      (r.status === 'success' || r.status === 'reverted'),
    'Unexpected issuer transaction',
  )
  const mint = r.status === 'success' ? matchedMint(p, terms, r) : null

  if (
    (r.feePayer && !isAddressEqual(r.feePayer, a.payer)) ||
    (r.feeToken && !isAddressEqual(r.feeToken, a.feeToken))
  )
    throw new UnverifiedIssuerFee('Unexpected fee routing')

  const fees = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs: r.logs.filter((l) => isAddressEqual(l.address, a.feeToken)),
  }).filter(
    (l) => isAddressEqual(l.args.from, a.payer) && isAddressEqual(l.args.to, Addresses.feeManager),
  )

  if (fees.length !== 1) throw new UnverifiedIssuerFee('Missing or ambiguous fee debit')

  const fee = fees[0]!
  const e: MintEvidence = {
    chainId: a.chainId,
    hash: a.hash,
    blockNumber: r.blockNumber,
    blockHash: r.blockHash,
    result: r.status,
    debit: {
      token: fee.address,
      from: fee.args.from,
      to: fee.args.to,
      units: feeUnits(fee.args.amount),
      logIndex: fee.logIndex,
    },
    mint,
  }

  if (settlement(a, e).state !== 'terminal') throw new UnverifiedIssuerFee('Invalid fee debit')

  return e
}

export function matchedMint(p: Deployment, terms: MintTerms, r: Receipt) {
  const logs = (address: string) =>
    r.logs.filter((l) => l.address.toLowerCase() === address.toLowerCase())

  const ctl = parseEventLogs({ abi: controllerAbi, eventName: 'Minted', logs: logs(p.controller) })
  const mint = parseEventLogs({ abi: Abis.tip20, eventName: 'Mint', logs: logs(p.token) })
  const memo = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'TransferWithMemo',
    logs: logs(p.token),
  })
  requireThat(
    ctl.length === 1 &&
      ctl[0]!.args.ref === terms.ref &&
      isAddressEqual(ctl[0]!.args.account, terms.recipient) &&
      ctl[0]!.args.units === terms.units &&
      mint.length === 1 &&
      mint[0]!.args.amount === terms.units &&
      isAddressEqual(mint[0]!.args.to, terms.recipient) &&
      memo.length === 1 &&
      memo[0]!.args.memo === terms.ref &&
      memo[0]!.args.amount === terms.units &&
      memo[0]!.args.from === zeroAddress &&
      isAddressEqual(memo[0]!.args.to, terms.recipient),
    'Missing matched controller mint and recipient credit',
  )
  return {
    controllerIndex: ctl[0]!.logIndex,
    mintIndex: mint[0]!.logIndex,
    memoIndex: memo[0]!.logIndex,
  }
}
