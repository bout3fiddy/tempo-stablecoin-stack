import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, getAddress, keccak256, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { feeCeiling } from '../submission/fees.ts'
import type { Files } from '../../shared/runtime/index.ts'
import { feeUnits, tokenUnits, type FeeUnits, type TokenUnits } from '../../shared/units.ts'

export const manifestDigest = '53cbcec1f72a72c9263ccb3a020740a518991599f84999b4722f4cdc99f5396f'
export class Refused extends Error {}

export function need(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refused(reason)
}

// A regular, nonempty file of at most 512 KiB, final symlink not followed (runtime.files).
export function pins(files: Pick<Files, 'read'>, path: string | URL) {
  const bytes = files.read(typeof path === 'string' ? path : fileURLToPath(path), 524288)

  need(
    createHash('sha256').update(bytes).digest('hex') === manifestDigest,
    'Wrong Moderato manifest',
  )
  return manifestPins(bytes)
}

/**
 * Pins from the serving release's manifest bytes, which deploy/runtime/config.ts `release` has
 * already checked against the release's own reviewed digest. The digest returned here binds a
 * Fee AMM journal to that exact deployment instead of the checkout's local manifest.
 */
export function servingPins(bytes: Buffer) {
  need(bytes.length > 0, 'Serving manifest size')
  need(bytes.length <= 524288, 'Serving manifest size')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const pinned = manifestPins(bytes)
  need(pinned.treasury !== pinned.token, 'Serving manifest identities overlap')
  return { pins: pinned, digest }
}

function manifestPins(bytes: Buffer) {
  const m = JSON.parse(bytes.toString())
  need(m.chainId === 42431, 'Expected a Moderato manifest')
  return {
    chainId: 42431 as const,
    explorerBase: String(m.explorerBase),
    token: getAddress(m.token),
    validatorToken: getAddress(m.feeRoute.validatorToken),
    treasury: getAddress(m.treasury),
    poolId: m.position.poolId as Hex,
    anchor: BigInt(m.blockNumber),
    anchorHash: m.blockHash as Hex,
    codeHash: m.lpCapability.codeHash as Hex,
  }
}

export type Pins = ReturnType<typeof pins>
export type Kind = 'mint' | 'rebalance'

/**
 * An instruction's amount: the validator-token units a mint adds to the pool, or the demoUSD
 * units a rebalance takes out of it.
 */
export type Amount = FeeUnits | TokenUnits
export const amountOf = (kind: Kind, units: bigint): Amount =>
  kind === 'mint' ? feeUnits(units) : tokenUnits(units)

/** The most one treasury instruction may pay in fees, in the validator token it pays them in. */
export const MAX_TREASURY_FEE = feeUnits(100_000n)

export function amountUnits(text: unknown) {
  need(typeof text === 'string', 'Enter a positive decimal amount (six places at most)')
  need(
    /^(0|[1-9]\d?)(\.\d{1,6})?$/.test(text),
    'Enter a positive decimal amount (six places at most)',
  )
  const [whole, fraction = ''] = text.split('.')
  const units = BigInt(whole! + fraction.padEnd(6, '0'))
  need(units > 0n, 'Demo limit: at most one token per instruction')
  need(units <= 1_000_000n, 'Demo limit: at most one token per instruction')
  return units
}

export type Position = {
  block: string
  blockHash: Hex
  timestamp: number
  validator: Address
  userUnits: string
  validatorUnits: string
  shares: string
  totalShares: string
  m: string
  n: string
  scale: string
}
export type Intent = {
  id: string
  kind: Kind
  chainId: number
  token: Address
  validatorToken: Address
  treasury: Address
  poolId: Hex
  amountUnits: string
  quoteUnits: string
  at: Position
  nonce: number
  nonceKey: 0
  validBefore: number
  gas: string
  maxFeePerGas: string
  maxPriorityFeePerGas: string
}

export function integer(text: string) {
  need(typeof text === 'string', 'Invalid unit count')
  need(/^(0|[1-9]\d{0,39})$/.test(text), 'Invalid unit count')
  return BigInt(text)
}

export function ammCall(p: Pins, kind: Kind, units: Amount) {
  need(kind === 'mint' || kind === 'rebalance', 'Unknown Fee AMM operation')
  return {
    to: Addresses.feeManager,
    value: 0n,
    data: encodeFunctionData({
      abi: Abis.feeAmm,
      functionName: kind === 'mint' ? 'mint' : 'rebalanceSwap',
      args: [p.token, p.validatorToken, units, p.treasury],
    }),
  } as const
}

export function effects(r: Intent) {
  const mint = r.kind === 'mint'

  // A mint spends its amount and receives LP shares; a rebalance spends its quote and receives
  // its amount in demoUSD.
  const spend = feeUnits(integer(mint ? r.amountUnits : r.quoteUnits))
  const received = tokenUnits(mint ? 0n : integer(r.amountUnits))
  const shares = mint ? integer(r.quoteUnits) : 0n
  return {
    validatorSpendUnits: String(spend),
    demousdReceiveUnits: String(received),
    lpReceiveShares: String(shares),
    afterUserUnits: String(tokenUnits(integer(r.at.userUnits) - received)),
    afterValidatorUnits: String(feeUnits(integer(r.at.validatorUnits) + spend)),
    afterShares: String(integer(r.at.shares) + shares),
    afterTotalShares: String(integer(r.at.totalShares) + shares),
    maximumFeeUnits: String(feeCeiling(integer(r.gas), integer(r.maxFeePerGas))),
  }
}

function checkIntentDeployment(p: Pins, r: Intent) {
  need(r.chainId === 42431, 'Instruction deployment mismatch')
  need(r.poolId === p.poolId, 'Instruction deployment mismatch')
  need(r.token === p.token, 'Instruction deployment mismatch')
  need(r.validatorToken === p.validatorToken, 'Instruction deployment mismatch')
  need(r.treasury === p.treasury, 'Instruction deployment mismatch')
  need(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(r.id), 'Invalid request ID')
  need(integer(r.at.block) >= p.anchor, 'Invalid block')
  need(/^0x[\da-f]{64}$/.test(r.at.blockHash), 'Invalid block')
  need(getAddress(r.at.validator) === r.at.validator, 'Invalid route')
  need(integer(r.at.scale) > 0n, 'Invalid route')
  need(integer(r.at.n) > 0n, 'Invalid route')
  need(integer(r.at.m) > 0n, 'Invalid route')
  need(integer(r.at.shares) <= integer(r.at.totalShares), 'Invalid LP position')
  need(integer(r.at.totalShares) > 0n, 'Invalid LP position')
}

export function envelope(p: Pins, r: Intent) {
  checkIntentDeployment(p, r)
  const units = amountOf(r.kind, integer(r.amountUnits))
  const quote = integer(r.quoteUnits)
  need(units > 0n, 'Amount outside demo policy')
  need(units <= 1_000_000n, 'Amount outside demo policy')
  need(quote > 0n, 'Amount outside demo policy')

  // A rebalance takes demoUSD out of the reserve and spends at most as many validator units.
  if (r.kind === 'rebalance') {
    need(
      units <= tokenUnits(integer(r.at.userUnits)),
      'Rebalance exceeds available reserve or validator spend bound',
    )
    need(quote <= units, 'Rebalance exceeds available reserve or validator spend bound')
  }
  need(Number.isSafeInteger(r.nonce), 'Wrong nonce lane')
  need(r.nonce >= 0, 'Wrong nonce lane')
  need(r.nonceKey === 0, 'Wrong nonce lane')
  need(Number.isSafeInteger(r.at.timestamp), 'Invalid expiry')
  need(r.validBefore === r.at.timestamp + 240, 'Invalid expiry')
  const gas = integer(r.gas)
  const price = integer(r.maxFeePerGas)
  const tip = integer(r.maxPriorityFeePerGas)
  need(gas > 0n, 'Fee ceiling exceeded')
  need(gas <= 2_000_000n, 'Fee ceiling exceeded')
  need(price > 0n, 'Fee ceiling exceeded')
  need(price <= 100_000_000_000n, 'Fee ceiling exceeded')
  need(tip <= price, 'Fee ceiling exceeded')
  need(tip <= 5_000_000_000n, 'Fee ceiling exceeded')
  need(feeCeiling(gas, price) <= MAX_TREASURY_FEE, 'Fee ceiling exceeded')
  return TxEnvelopeTempo.from({
    chainId: p.chainId,
    calls: [ammCall(p, r.kind, units)],
    feeToken: p.validatorToken,
    nonce: BigInt(r.nonce),
    nonceKey: 0n,
    validBefore: r.validBefore,
    gas,
    maxFeePerGas: price,
    maxPriorityFeePerGas: tip,
  })
}

export function instruction(p: Pins, r: Intent) {
  const tx = envelope(p, r)
  return { intent: r, effects: effects(r), signingPayload: TxEnvelopeTempo.getSignPayload(tx) }
}

export function verifyInstruction(p: Pins, doc: ReturnType<typeof instruction>, now: number) {
  const exact = (value: object, keys: string) =>
    Object.keys(value).sort().join(' ') === keys.split(' ').sort().join(' ')
  need(
    exact(
      doc.intent,
      'id kind chainId token validatorToken treasury poolId amountUnits quoteUnits ' +
        'at nonce nonceKey validBefore gas maxFeePerGas maxPriorityFeePerGas',
    ),
    'Unexpected instruction fields',
  )
  need(
    exact(
      doc.intent.at,
      'block blockHash timestamp validator userUnits validatorUnits shares totalShares m n scale',
    ),
    'Unexpected instruction fields',
  )
  need(isDeepStrictEqual(doc, instruction(p, doc.intent)), 'Instruction differs from derived terms')
  need(now >= doc.intent.at.timestamp - 10, 'Instruction expired or future dated')
  need(now < doc.intent.validBefore, 'Instruction expired or future dated')
  return envelope(p, doc.intent)
}

export function verifySigned(p: Pins, r: Intent, input: unknown) {
  need(typeof input === 'string', 'Expected a signed Tempo transaction')
  need(input.length <= 4096, 'Expected a signed Tempo transaction')
  need(/^0x76(?:[\da-fA-F]{2})+$/.test(input), 'Expected a signed Tempo transaction')
  const bytes = input.toLowerCase() as `0x76${string}`
  const tx = envelope(p, r)

  try {
    const signature = TxEnvelopeTempo.deserialize(bytes).signature
    need(signature?.type === 'secp256k1', 'Signature mismatch')
    need(BigInt(signature.signature.s) > 0n, 'Signature mismatch')
    need(
      BigInt(signature.signature.s) <=
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,
      'Signature mismatch',
    )
    need(TxEnvelopeTempo.serialize(tx, { signature }).toLowerCase() === bytes, 'Signature mismatch')
    need(
      Secp256k1.verify({
        address: p.treasury,
        signature: signature.signature,
        payload: TxEnvelopeTempo.getSignPayload(tx),
      }),
      'Signature mismatch',
    )
  } catch {
    throw new Refused('Signed bytes do not match the reviewed treasury instruction')
  }

  return { bytes, hash: keccak256(bytes) }
}
