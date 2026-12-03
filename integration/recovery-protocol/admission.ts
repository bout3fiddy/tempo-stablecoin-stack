import { BaseError, RpcRequestError } from 'viem'
import { ExecutionError } from 'viem/tempo'

type Denial = 'signer' | 'scope' | 'cap'

const diagnosticWords = new Set(
  (
    'invalid transaction sender signature signer signed not allowed must use cannot account ' +
    'configurable primitive root key retired upgraded code eoa nonce fee funds expired scope ' +
    'call limit exceeded unsupported required rejected reverted gas timeout authorization type'
  ).split(' '),
)

// Construct only at the signed submission boundary. Receipt, finality, and transport errors
// are not authorization outcomes. Never include request bodies, signatures or RPC data in logs.
export class AdmissionError extends Error {
  constructor(
    readonly denial: Denial | undefined,
    diagnostic: string,
  ) {
    super(diagnostic)
  }
}

function classify(name: string, reason: string): Denial | undefined {
  if (name === 'RootKeyRetired' || name === 'InvalidSignature') return 'signer'

  if (name === 'CallNotAllowed') return 'scope'

  if (name === 'SpendingLimitExceeded') return 'cap'

  if (/call.?not.?allowed|call scope violation/i.test(reason)) return 'scope'

  if (/spending.?limit.?exceeded/i.test(reason)) return 'cap'

  // Admission errors need not carry ABI revert data. Match signing failures only, not a generic
  // "invalid transaction" (which could just mean a bad fee, nonce, time window or gas limit).
  const invalidSigner = /invalid (?:transaction )?(?:signature|sender)\b/i
  const retiredRoot = /root(?: key)?[^\n]{0,96}retired|retired (?:primitive |root )?key/i
  const needsConfig = /(?:require[sd]?|must use) (?:a )?configurable(?: account)? sign/i
  const forbidsPrimitive = /(?:primitive|root) signature[^\n]{0,96}(?:not allowed|forbidden)/i
  const notEoa = /sender (?:is )?not (?:an? )?eoa\b/i

  if (
    [invalidSigner, retiredRoot, needsConfig, forbidsPrimitive, notEoa].some((rule) =>
      rule.test(reason),
    )
  ) {
    return 'signer'
  }

  return undefined
}

export function admissionError(error: unknown) {
  if (!(error instanceof BaseError)) return error

  const rpc = error.walk((cause) => cause instanceof RpcRequestError)

  if (!(rpc instanceof RpcRequestError)) return error

  const extra = rpc.data
  const detail = typeof extra === 'object' && extra && 'message' in extra ? extra.message : extra
  const raw = typeof extra === 'object' && extra && 'data' in extra ? extra.data : extra
  const message = typeof detail === 'string' && !detail.startsWith('0x') ? detail.slice(0, 512) : ''
  const reason = `${rpc.details.slice(0, 512)} ${message}`
  const data =
    typeof raw === 'string' && /^0x(?:[a-f0-9]{2}){4,36}$/i.test(raw)
      ? (raw as `0x${string}`)
      : undefined
  const { errorName } = ExecutionError.from({ message: reason, ...(data ? { data } : {}) })
  const admission = rpc.status === undefined && [-32000, -32003, 3].includes(rpc.code)
  const denial = admission ? classify(errorName, reason) : undefined

  // Unknown wording fails closed. Only protocol vocabulary, the numeric RPC code and a decoded
  // ABI error name may cross the diagnostic boundary, even if the node echoes the entire request.
  const words = reason.toLowerCase().match(/\b[a-z]+\b/g) ?? []
  const summary = words
    .filter((word) => diagnosticWords.has(word))
    .slice(0, 24)
    .join(' ')
  return new AdmissionError(denial, `RPC ${rpc.code}, ${errorName}, ${summary || 'unclassified'}`)
}
