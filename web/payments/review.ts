import { decodeFunctionData, encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'
import { sameSigning, signingContext } from '../wallet/authority'
import { signPayment } from '../wallet/sign-payment'
import { intentFormatVersion } from '../../shared/protocol/intent'
import { operationRef, type OperationKind } from '../../shared/protocol/reference'
import type { Deployment } from '../deployment'
import { address, fields, hex, list, requireThat, uint, uuid } from '../values'
import { cancelled, type Identity } from '../wallet/passkey'
import { prediction } from './routing'
import { units, walletPaid, type Terms } from './terms'
import { feeUnits } from '../../shared/units'

export const paymentAbi = parseAbi([
  'function transfer(address recipient, uint256 units) returns (bool)',
  'function transferWithMemo(address recipient, uint256 units, bytes32 memo)',
  'function approve(address spender, uint256 units) returns (bool)',
  'function redeem(bytes32 ref, uint256 units)',
])

export function reference(m: Deployment, id: string, kind: OperationKind) {
  return operationRef(m.chainId, m.controller, kind, uuid(id))
}

type Call = { to: Address; value: bigint; data: Hex }

function checkedCall(raw: unknown, to: Address, expected: Hex, name: string): Call {
  const c = fields(raw, 'to value data')
  const destErr = 'Unexpected destination or call value.'
  requireThat(address(c.to) === to, destErr)
  requireThat(c.value === '0', destErr)
  const data = hex(c.data, (expected.length - 2) / 2)
  const decoded = decodeFunctionData({ abi: paymentAbi, data })
  const dataErr = 'Encoded payment differs from your instruction. Do not sign.'
  requireThat(decoded.functionName === name, dataErr)
  requireThat(data === expected.toLowerCase(), dataErr)
  return { to, data, value: 0n }
}

function checkedCalls(raw: unknown, t: Terms, m: Deployment, ref: Hex) {
  const n = units(t.amount, t.kind)
  const calls = list(raw, 2)

  // A payment-link checkout pays exactly the stored link: recipient, amount and its memo.
  if (t.kind === 'transfer' && t.link !== undefined) {
    requireThat(calls.length === 1, 'Expected exactly one payment-link transfer.')
    return [
      checkedCall(
        calls[0],
        m.token,
        encodeFunctionData({
          abi: paymentAbi,
          functionName: 'transferWithMemo',
          args: [t.recipient, n, t.memo],
        }),
        'transferWithMemo',
      ),
    ]
  }

  if (t.kind === 'transfer') {
    requireThat(calls.length === 1, 'Expected exactly one transfer.')
    return [
      checkedCall(
        calls[0],
        m.token,
        encodeFunctionData({ abi: paymentAbi, functionName: 'transfer', args: [t.recipient, n] }),
        'transfer',
      ),
    ]
  }

  requireThat(t.kind === 'redemption', 'Expected an atomic redemption.')
  requireThat(calls.length === 2, 'Expected an atomic redemption.')
  return [
    checkedCall(
      calls[0],
      m.token,
      encodeFunctionData({ abi: paymentAbi, functionName: 'approve', args: [m.controller, n] }),
      'approve',
    ),
    checkedCall(
      calls[1],
      m.controller,
      encodeFunctionData({ abi: paymentAbi, functionName: 'redeem', args: [ref, n] }),
      'redeem',
    ),
  ]
}

/** Bounded client clock-skew tolerance matching `outflowClockSkewSeconds` (30s). */
export const clientClockSkewSeconds = 30

export type Instruction = { id: string; owner: Address; terms: Terms }

function checkedQuoteTerms(
  q: Record<string, unknown>,
  instruction: Instruction,
  m: Deployment,
  payment: 'wallet' | 'sponsor',
  now: number,
) {
  const { id, owner } = instruction
  const matchErr = 'Prepared operation, wallet or chain mismatch.'
  requireThat(q.formatVersion === intentFormatVersion, 'Unsupported signing quote format.')
  requireThat(q.operationId === uuid(id), matchErr)
  requireThat(address(q.from) === owner, matchErr)
  requireThat(q.chainId === m.chainId, matchErr)
  const payerError =
    payment === 'wallet'
      ? 'The network fee must be paid by this wallet in demoUSD.'
      : 'demoUSD sponsorship is unavailable.'
  requireThat(address(q.feeToken) === m.token, payerError)
  requireThat(
    payment === 'wallet' ? address(q.payer) === owner : address(q.sponsor) === m.sponsor,
    payerError,
  )
  const gas = uint(q.gas, (1n << 64n) - 1n)
  const maxFeePerGas = uint(q.maxFeePerGas)
  const maxPriorityFeePerGas = uint(q.maxPriorityFeePerGas)
  const feeCeiling = feeUnits(uint(q.feeCeilingUnits))
  const scale = 1_000_000_000_000n // 18-decimal gas price → six-decimal fee token.
  const gasErr = 'Gas terms exceed the demoUSD fee ceiling.'
  requireThat(gas > 0n, gasErr)
  requireThat(maxFeePerGas > 0n, gasErr)
  requireThat(maxPriorityFeePerGas <= maxFeePerGas, gasErr)
  requireThat(feeUnits((gas * maxFeePerGas + scale - 1n) / scale) <= feeCeiling, gasErr)
  requireThat(feeCeiling <= m.maxFeeUnits, gasErr)
  const nonce = Number(uint(q.nonce, BigInt(Number.MAX_SAFE_INTEGER)))
  const nonceKey = uint(q.nonceKey)
  const nonceErr = 'Expected allocated nonce lane.'
  requireThat(nonceKey > 0n, nonceErr)
  requireThat(nonceKey < (1n << 192n) - 1n, nonceErr)
  const validAfter = Number(uint(q.validAfter, BigInt(Number.MAX_SAFE_INTEGER)))
  const validBefore = Number(uint(q.validBefore, BigInt(Number.MAX_SAFE_INTEGER)))
  const seconds = Math.floor(now / 1000)
  const rangeErr = 'Quote expired or out of range.'
  requireThat(validAfter > 0, rangeErr)
  requireThat(validAfter <= seconds + clientClockSkewSeconds, rangeErr)
  requireThat(validBefore > seconds, rangeErr)
  requireThat(validBefore > validAfter, rangeErr)
  requireThat(validBefore - validAfter <= 300, rangeErr)
  return {
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    feeCeiling,
    nonce,
    nonceKey,
    validAfter,
    validBefore,
  }
}

function checkLimitedGrant(
  signing: ReturnType<typeof signingContext> | undefined,
  terms: Terms,
  payment: 'wallet' | 'sponsor',
  m: Deployment,
  validBefore: number,
) {
  if (signing?.phase !== 'limited') return

  const denied = 'This payment is outside the remaining recovery grant.'
  requireThat(terms.kind === 'transfer', denied)
  requireThat(terms.link === undefined, denied)
  requireThat(payment === 'sponsor', denied)
  requireThat(signing.token === m.token, denied)
  requireThat(validBefore <= signing.expires, denied)
  requireThat(units(terms.amount, terms.kind) <= BigInt(signing.remainingUnits), denied)
}

export function review(raw: unknown, instruction: Instruction, m: Deployment, now = Date.now()) {
  const { id, owner, terms } = instruction

  // A sponsored quote names Demo Issuer's `sponsor`. A wallet-paid quote names its `payer`: only this
  // wallet, and only for an instruction the owner explicitly made to pay its own fee.
  const payment = walletPaid(terms) ? 'wallet' : 'sponsor'
  const q = fields(
    raw,
    'signing formatVersion operationId from chainId calls feeToken gas maxFeePerGas ' +
      'maxPriorityFeePerGas feeCeilingUnits nonce nonceKey validAfter validBefore quoteId ' +
      (payment === 'wallet' ? 'payer' : 'sponsor') +
      (terms.kind === 'transfer' ? ' route' : ''),
  )
  const { feeCeiling, ...params } = checkedQuoteTerms(q, instruction, m, payment, now)
  const signing = q.signing === undefined ? undefined : signingContext(q.signing, owner)
  checkLimitedGrant(signing, terms, payment, m, params.validBefore)
  const ref = reference(m, id, terms.kind)
  const calls = checkedCalls(q.calls, terms, m, ref)
  const tx = {
    type: 'tempo' as const,
    from: owner,

    // Wallet-paid: no fee payer; the passkey signs the demoUSD fee token itself.
    ...(payment === 'sponsor' && { feePayer: true as const }),
    feeToken: m.token,
    chainId: m.chainId,
    ...params,
    calls,
  }
  const quoteId = uuid(q.quoteId)
  const route = terms.kind === 'transfer' ? prediction(q.route, terms.recipient) : null

  // Fixed-order, validated values: JSON property order in a response is not a revision.
  const payer = payment === 'wallet' ? owner : m.sponsor
  const summary =
    payment === 'wallet'
      ? { signing, formatVersion: q.formatVersion, quoteId, tx, ref, feeCeiling, route, payer }
      : {
          signing,
          formatVersion: q.formatVersion,
          quoteId,
          tx,
          ref,
          feeCeiling,
          route,
          sponsor: payer,
        }
  const key = JSON.stringify(summary, (_, value: unknown) =>
    typeof value === 'bigint' ? String(value) : value,
  )
  return { tx, ref, feeCeiling, quoteId, route, key, payment, payer, signing }
}

export type Review = ReturnType<typeof review>

export async function signReviewed(
  reviewedKey: string,
  currentQuote: () => Promise<unknown>,
  instruction: Instruction,
  m: Deployment,
  wallet: Identity,
  submit: (signed: Hex, quoteId: string) => Promise<void>,
  sign = (tx: Review['tx']) => signPayment(tx, wallet),
  assertActive = () => {},
) {
  requireThat(wallet.address === instruction.owner, 'Signer does not own this operation.')

  async function checkCurrent() {
    const checked = review(await currentQuote(), instruction, m)
    requireThat(sameSigning(wallet.signing, checked.signing), 'Signing authority changed.')
    requireThat(
      checked.key === reviewedKey,
      'Quote changed. Review the updated terms before signing.',
    )
    requireThat(
      instruction.terms.kind === 'redemption' || checked.route?.outcome === 'credit',
      'Delivery is not safe to sign.',
    )
    return checked
  }

  const { tx, quoteId } = await checkCurrent()
  assertActive()
  const signed = await sign(tx).catch((error: unknown) => {

    // Only an authenticator cancellation, before handoff, proves no signature was submitted.
    if (cancelled(error)) {
      throw new Error('Verification cancelled. No signature was submitted. Review remains open.', {
        cause: error,
      })
    }

    throw new Error('The passkey could not sign. Review remains open.', { cause: error })
  })
  requireThat(tx.validBefore > Math.floor(Date.now() / 1000), 'Quote expired during verification.')
  requireThat(
    signed.startsWith(tx.feePayer ? '0x78' : '0x76'),
    tx.feePayer
      ? 'Expected a sponsored Tempo handoff.'
      : 'Expected a wallet-paid Tempo transaction.',
  )

  // Policy or fee terms may change while the authenticator prompt is open.
  await checkCurrent()
  await submit(signed, quoteId)
}
