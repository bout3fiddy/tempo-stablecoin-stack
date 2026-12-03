import type { Call, SigningTerms } from '../payments/prepare.ts'
import { actionCalls, type Operation, type Policy } from '../relay/prepare.ts'
import { tokenUnits } from '../../shared/units.ts'

/** 02 supplies immutable server terms to its read-only preparation port. 04 supplies the
 * trusted deployment policy and current SQL generation. Never build calls from the HTTP body. */
export function redemptionIntent(
  terms: Readonly<SigningTerms & { calls: readonly Call[] }>,
  generation: number,
  policy: Policy,
): Extract<Operation, { kind: 'redemption' }> {
  const route = terms.reviewedRoute

  if (
    terms.kind !== 'redemption' ||
    terms.chainId !== policy.chainId ||
    terms.token.toLowerCase() !== policy.token.toLowerCase() ||
    terms.controller.toLowerCase() !== policy.controller.toLowerCase() ||
    route.requestedAddress.toLowerCase() !== policy.controller.toLowerCase() ||
    route.resolvedReceiver.toLowerCase() !== policy.controller.toLowerCase() ||
    route.expectedDisposition !== 'delivered' ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    throw new Error('Redemption is not reviewable on this route')

  const op = {
    id: terms.operationId,
    generation,
    kind: 'redemption' as const,
    owner: terms.wallet,
    units: tokenUnits(BigInt(terms.units)),
    ref: terms.reference,
  }
  const expected = actionCalls(policy, op)

  if (
    terms.calls.length !== expected.length ||
    expected.some((call, i) => {
      const actual = terms.calls[i]!
      return (
        actual.to.toLowerCase() !== call.to.toLowerCase() ||
        actual.value !== '0' ||
        actual.data.toLowerCase() !== call.data.toLowerCase()
      )
    })
  )
    throw new Error('Prepared redemption batch differs from the relay policy')

  return op
}
