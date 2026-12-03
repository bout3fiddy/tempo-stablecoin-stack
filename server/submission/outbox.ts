import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from 'viem'
import { operationRef } from '../../shared/protocol/reference.ts'
import { feeCeiling } from './fees.ts'
import type { FeeUnits, TokenUnits } from '../../shared/units.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

/** Private worker data. Never return an Attempt to a route or include bytes in exceptions. */
export interface Attempt {
  generation: number
  kind: 'transfer' | 'redemption' | 'mint'
  operationId: string
  chainId: number
  sender: Address
  nonceKey: bigint
  nonce: number
  validBefore: number
  payer: Address
  feeToken: Address
  ceiling: FeeUnits
  bytes: Hex
  hash: Hex
}

export function signedAttempt(fields: Omit<Attempt, 'hash'>): Attempt {
  check(fields.bytes.startsWith('0x76'), 'Invalid outbox envelope')
  check(fields.bytes.length <= 32_770, 'Invalid outbox envelope')
  check(fields.ceiling > 0n, 'Invalid outbox ceiling')
  return { ...fields, hash: keccak256(fields.bytes) }
}

export interface Bound {
  generation: number
  operationId: string
  hash: Hex
  status: 'queued' | 'submitted' | 'unknown' | 'stalled' | 'finalized' | 'reverted'
}

/** Server-only entry for 05. No calldata, address, fee, amount or ref from a route. */
export interface FundedMint {
  generation: number
  depositId: string
  nonce: number // Reserved issuer lane nonce from the locked work row.
  ref: Hex
  recipient: Address
  units: TokenUnits
}

export interface IssuerOutbox {
  // Lock funded work and issuer lane; invoke build once, or return the existing binding.
  bindMint(
    id: string,
    generation: number,
    build: (work: FundedMint) => Promise<Attempt>,
  ): Promise<Bound>
}

export interface IssuerPolicy {
  chainId: number
  issuer: Address
  controller: Address
  feeToken: Address
  nonceKey: bigint
  maxFeeUnits: FeeUnits
}

const mintAbi = parseAbi(['function mint(bytes32,address,uint256)'])

function verifyFundedWork(
  p: IssuerPolicy,
  depositId: string,
  generation: number,
  work: FundedMint,
) {
  check(work.depositId === depositId, 'Not funded work')
  check(work.ref === operationRef(p.chainId, p.controller, 'deposit', depositId), 'Not funded work')
  check(work.units > 0n, 'Not funded work')
  check(work.generation === generation, 'Not funded work')
  check(Number.isSafeInteger(generation), 'Not funded work')
  check(generation >= 1, 'Not funded work')
}

function verifyMintEnvelope(
  p: IssuerPolicy,
  work: FundedMint,
  bytes: Hex,
  time: number,
): { nonce: number; validBefore: number; ceiling: FeeUnits } {
  check(bytes.startsWith('0x76'), 'Invalid envelope prefix')
  check(bytes.length <= 32_770, 'Oversized envelope')
  const tx = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)
  const calldata = encodeFunctionData({
    abi: mintAbi,
    functionName: 'mint',
    args: [work.ref, work.recipient, work.units],
  })
  const call = tx.calls[0]
  const nonce = Number(tx.nonce)
  const ceiling = feeCeiling(tx.gas ?? 0n, tx.maxFeePerGas ?? 0n)

  check(TxEnvelopeTempo.serialize(tx) === bytes, 'Non-canonical envelope')
  check(tx.chainId === p.chainId, 'Chain mismatch')
  check(tx.nonceKey === p.nonceKey, 'Nonce key mismatch')
  check(nonce === work.nonce, 'Nonce mismatch')
  check(Number.isSafeInteger(nonce), 'Unsafe nonce')
  check(nonce >= 0, 'Negative nonce')
  check(tx.validBefore, 'Missing validBefore')
  check(tx.validBefore > time, 'Expired validBefore')
  check(tx.validBefore <= time + 300, 'Excessive validBefore')
  check((tx.validAfter ?? 0) <= time, 'Future validAfter')
  check(tx.feePayerSignature === undefined, 'Unexpected fee payer signature')
  check(tx.feeToken, 'Missing fee token')
  check(isAddressEqual(tx.feeToken, p.feeToken), 'Fee token mismatch')
  check(ceiling <= p.maxFeeUnits, 'Ceiling exceeds maxFeeUnits')
  check(!tx.accessList, 'Unexpected accessList')
  check(!tx.authorizationList, 'Unexpected authorizationList')
  check(!tx.keyAuthorization, 'Unexpected keyAuthorization')
  check(tx.calls.length === 1, 'Unexpected call count')
  check(call?.to, 'Missing call target')
  check(isAddressEqual(call.to, p.controller), 'Controller mismatch')
  check((call.value ?? 0n) === 0n, 'Non-zero call value')
  check(call.data === calldata, 'Calldata mismatch')
  check(tx.signature?.type === 'secp256k1', 'Unexpected signature type')
  check(
    SignatureEnvelope.verify(tx.signature, {
      address: p.issuer,
      payload: TxEnvelopeTempo.getSignPayload(tx),
    }),
    'Invalid issuer signature',
  )
  return { nonce, validBefore: tx.validBefore, ceiling }
}

/** 05 supplies a mint-only local signer. Derive outbox metadata from its output, not estimates. */
export function issuerEntry(
  store: IssuerOutbox,
  p: IssuerPolicy,
  now: () => number,
  signOnly: (work: FundedMint) => Promise<Hex>,
) {
  check(Number.isSafeInteger(p.chainId), 'Invalid issuer chain')
  check(p.maxFeeUnits > 0n, 'Invalid issuer fee cap')
  return (depositId: string, generation: number) =>
    store.bindMint(depositId, generation, async (work) => {
      verifyFundedWork(p, depositId, generation, work)

      try {
        const bytes = await signOnly(work)
        const { nonce, validBefore, ceiling } = verifyMintEnvelope(p, work, bytes, now())
        return signedAttempt({
          kind: 'mint',
          generation,
          operationId: depositId,
          chainId: p.chainId,
          sender: p.issuer,
          nonceKey: p.nonceKey,
          nonce,
          validBefore,
          payer: p.issuer,
          feeToken: p.feeToken,
          ceiling,
          bytes,
        })
      } catch {
        throw new Error('Invalid signed issuer attempt')
      }
    })
}
