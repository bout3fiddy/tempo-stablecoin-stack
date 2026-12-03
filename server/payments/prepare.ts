import { isDeepStrictEqual } from 'node:util'
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'
import { intentFormatVersion } from '../../shared/protocol/intent.ts'
import type { Scheduler, Timer } from '../../shared/runtime/index.ts'
import { feeCeiling } from '../submission/fees.ts'
import type { ReviewedRoute } from './delivery.ts'
import { operationRef, PaymentError, uuidPattern } from './terms.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

function check(ok: unknown, status: 409 | 503, message: string): asserts ok {
  if (!ok) throw new PaymentError(status, message)
}

const abi = parseAbi([
  'function transfer(address recipient,uint256 units)',
  'function transferWithMemo(address recipient,uint256 units,bytes32 memo)',
  'function approve(address spender,uint256 units)',
  'function redeem(bytes32 ref,uint256 units)',
])
export type Call = { to: Address; data: Hex; value: '0' }
export type SigningTerms = {
  reviewedRoute: ReviewedRoute
  operationId: string
  reference: Hex
  kind: 'transfer' | 'redemption'
  wallet: Address
  feePayer: Address
  recipient: Address
  units: string
  chainId: number
  token: Address
  controller: Address

  /** A payment-link checkout signs transferWithMemo with this stored memo. Absent otherwise. */
  memo?: Hex
}
export type Quote = {
  // Immutable pair scoped to operationId: public quoteId selects the relay generation.
  quoteId: string
  generation: number
  nonceKey: string
  nonce: string
  gas: string
  maxFeePerGas: string
  maxPriorityFeePerGas: string
  maxFeeUnits: string
  validAfter: number
  validBefore: number
}
export type Intent = SigningTerms &
  Quote & {
    formatVersion: typeof intentFormatVersion
    calls: Call[]
    feeToken: Address
  }
export interface RelayPreparation {
  /** Read-only. No signing, persistence or broadcast: admission may still roll back. */
  prepare(
    terms: Readonly<SigningTerms & { calls: readonly Call[] }>,
    signal: AbortSignal,
  ): Promise<Quote>
}

/** Don't hold a wallet lock or a pool connection indefinitely, even if an adapter stalls. */
export async function boundedPreparation<T>(
  scheduler: Pick<Scheduler, 'after'>,
  read: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController()
  let timer: Timer | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = scheduler.after(5000, () => {
      controller.abort()
      reject(new PaymentError(503, 'Payment preparation timed out'))
    })
  })

  try {
    return await Promise.race([read(controller.signal), deadline])
  } finally {
    timer?.cancel()
  }
}

function callsFor(terms: SigningTerms): Call[] {
  const { chainId, token, controller, recipient, reference, kind, operationId } = terms
  check(
    reference === operationRef(chainId, controller, kind, operationId),
    409,
    'Incompatible operation reference',
  )
  const call = (to: Address, data: Hex): Call => ({ to, data, value: '0' })
  const amount = tokenUnits(BigInt(terms.units))
  check(amount > 0n, 409, 'Incompatible operation amount')

  if (kind === 'transfer' && terms.memo !== undefined) {
    check(/^0x[\da-f]{64}$/.test(terms.memo), 409, 'Invalid payment memo')
    return [
      call(
        token,
        encodeFunctionData({
          abi,
          functionName: 'transferWithMemo',
          args: [recipient, amount, terms.memo],
        }),
      ),
    ]
  }

  if (kind === 'transfer') {
    return [
      call(token, encodeFunctionData({ abi, functionName: 'transfer', args: [recipient, amount] })),
    ]
  }

  check(kind === 'redemption', 409, 'Not a signing operation')
  check(terms.memo === undefined, 409, 'Not a signing operation')
  return [
    call(token, encodeFunctionData({ abi, functionName: 'approve', args: [controller, amount] })),
    call(
      controller,
      encodeFunctionData({ abi, functionName: 'redeem', args: [reference, amount] }),
    ),
  ]
}

function checkQuoteWindow(q: Quote, sec: number) {
  check(q, 503, 'Missing or stale relay quote')
  check(Number.isSafeInteger(sec), 503, 'Missing or stale relay quote')
  check(Number.isSafeInteger(q.validAfter), 503, 'Missing or stale relay quote')
  check(Number.isSafeInteger(q.validBefore), 503, 'Missing or stale relay quote')
  check(q.validAfter > 0, 503, 'Missing or stale relay quote')
  check(q.validAfter <= sec, 503, 'Missing or stale relay quote')
  check(q.validBefore > sec, 503, 'Missing or stale relay quote')
  check(q.validBefore - q.validAfter <= 300, 503, 'Missing or stale relay quote')
  check(typeof q.quoteId === 'string', 503, 'Missing or stale relay quote')
  check(uuidPattern.test(q.quoteId), 503, 'Missing or stale relay quote')
  check(q.quoteId === q.quoteId.toLowerCase(), 503, 'Missing or stale relay quote')
  check(Number.isSafeInteger(q.generation), 503, 'Missing or stale relay quote')
  check(q.generation >= 1, 503, 'Missing or stale relay quote')
}

function checkedQuote(q: Quote, now: Date): Quote {
  const sec = Math.floor(+now / 1000)
  checkQuoteWindow(q, sec)
  const {
    quoteId,
    generation,
    nonceKey,
    nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    maxFeeUnits,
    validAfter,
    validBefore,
  } = q

  for (const v of [nonceKey, nonce, gas, maxFeePerGas, maxPriorityFeePerGas, maxFeeUnits]) {
    check(typeof v === 'string', 503, 'Invalid relay quote')
    check(/^(0|[1-9]\d{0,77})$/.test(v), 503, 'Invalid relay quote')
    check(BigInt(v) < 2n ** 256n, 503, 'Invalid relay quote')
  }

  check(BigInt(nonce) <= Number.MAX_SAFE_INTEGER, 503, 'Invalid relay bounds')
  check(nonceKey !== '0', 503, 'Invalid relay bounds')
  check(BigInt(nonceKey) < (1n << 192n) - 1n, 503, 'Invalid relay bounds')
  check(gas !== '0', 503, 'Invalid relay bounds')
  check(BigInt(gas) < 1n << 64n, 503, 'Invalid relay bounds')
  check(maxFeePerGas !== '0', 503, 'Invalid relay bounds')
  check(BigInt(maxPriorityFeePerGas) <= BigInt(maxFeePerGas), 503, 'Invalid relay bounds')
  check(
    feeUnits(BigInt(maxFeeUnits)) === feeCeiling(BigInt(gas), BigInt(maxFeePerGas)),
    503,
    'Invalid relay bounds',
  )
  return {
    quoteId,
    generation,
    nonceKey,
    nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    maxFeeUnits,
    validAfter,
    validBefore,
  }
}

/** Also use when projecting a stored row; do not fill missing legacy fields with defaults. */
export function checkStoredIntent(intent: Intent, terms: SigningTerms, now: Date) {
  check(intent.formatVersion === intentFormatVersion, 409, 'Unsupported signing intent format')
  const expected = {
    formatVersion: intentFormatVersion,
    ...terms,
    ...checkedQuote(intent, now),
    calls: callsFor(terms),
    feeToken: terms.token,
  }
  check(isDeepStrictEqual(expected, intent), 409, 'Stored intent mismatch')
  return intent
}

export async function prepare(
  terms: SigningTerms,
  relay: RelayPreparation,
  now: () => Date,
  scheduler: Pick<Scheduler, 'after'>,
): Promise<Intent> {
  const calls = callsFor(terms)
  check(calls.length > 0, 409, 'Missing signing calls')
  const quote = await boundedPreparation(scheduler, (signal) =>
    relay.prepare(structuredClone({ ...terms, calls }), signal),
  )
  return {
    ...terms,
    ...checkedQuote(quote, now()),
    formatVersion: intentFormatVersion,
    calls,
    feeToken: terms.token,
  }
}
