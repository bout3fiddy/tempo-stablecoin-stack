import { isAddressEqual, type Address } from 'viem'
import type { Review } from '../relay/prepare.ts'
import { preparedIntent, type Operation, type PaymentsConfig } from './operations.ts'
import type { Call, Quote, SigningTerms } from './prepare.ts'
import { PaymentError } from './terms.ts'

/** Bridge the independently constructed relay and ledger intents, not arbitrary RPC calldata. */
export function relayQuote(
  terms: SigningTerms & { calls: readonly Call[] },
  review: Review,
  payer: Address,
  quoteId: string,
): Quote {
  const tx = review.transaction

  if (
    review.id !== terms.operationId ||
    !isAddressEqual(tx.from, terms.wallet) ||
    tx.chainId !== terms.chainId ||
    !isAddressEqual(tx.feeToken, terms.token) ||
    !isAddressEqual(payer, terms.feePayer) ||
    terms.reviewedRoute.expectedDisposition !== 'delivered' ||
    review.routing.blockHash !== terms.reviewedRoute.blockHash ||
    !isAddressEqual(review.receiver, terms.reviewedRoute.resolvedReceiver) ||
    tx.calls.length !== terms.calls.length ||
    !terms.calls.every((call, n) => {
      const actual = tx.calls[n]!
      return (
        isAddressEqual(call.to, actual.to) &&
        call.data === actual.data &&
        call.value === '0' &&
        actual.value === 0n
      )
    })
  )
    throw new PaymentError(503, 'Relay review does not match the payment')

  return {
    quoteId,
    generation: review.generation,
    nonceKey: String(tx.nonceKey),
    nonce: String(tx.nonce),
    gas: String(tx.gas),
    maxFeePerGas: String(tx.maxFeePerGas),
    maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas),
    maxFeeUnits: String(review.ceiling),
    validAfter: tx.validAfter,
    validBefore: tx.validBefore,
  }
}

/** Only project signable quotes from eligible rows. Return evidence separately for all others. */
export function browserQuote(
  op: Operation,
  pins: Pick<PaymentsConfig, 'chainId' | 'token' | 'controller' | 'sponsorWallet'>,
  now: Date,
) {
  const i = preparedIntent(op, pins, now)
  const master = i.reviewedRoute.resolvedReceiver
  return {
    formatVersion: i.formatVersion,
    operationId: i.operationId,
    quoteId: i.quoteId,
    chainId: i.chainId,
    from: i.wallet,
    calls: i.calls,

    // A wallet-paid quote names its payer, the owner; a sponsored one names Demo Issuer's sponsor.
    ...(i.feePayer === i.wallet ? { payer: i.feePayer } : { sponsor: i.feePayer }),
    feeToken: i.feeToken,
    nonceKey: i.nonceKey,
    nonce: i.nonce,
    gas: i.gas,
    maxFeePerGas: i.maxFeePerGas,
    maxPriorityFeePerGas: i.maxPriorityFeePerGas,
    feeCeilingUnits: i.maxFeeUnits,
    validAfter: String(i.validAfter),
    validBefore: String(i.validBefore),
    ...(i.kind === 'transfer' && {
      route: {
        outcome: 'credit',
        entered: i.recipient,
        master,
        expectedAddress: master,
        claimAuthority: null,
      },
    }),
  }
}
