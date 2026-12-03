import { transfer as legacySample } from '../tests/samples'
export { id, m, owner, recipient } from '../tests/samples'

// Scoped until the shared UI sample adopts the allocated-lane quote contract.
export function transfer(...args: Parameters<typeof legacySample>) {
  const sample = legacySample(...args)
  return {
    ...sample,
    quote: {
      ...sample.quote,
      formatVersion: 1,
      nonceKey: '1',
      validAfter: String(Number(sample.quote.validBefore) - 120),
    },
  }
}
