import { createHash } from 'node:crypto'
import { Secp256k1, Signature } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  getAddress,
  decodeEventLog,
  isAddressEqual,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'

/**
 * The one operation the pool funding broker may sign: a Fee AMM `mint` of exactly
 * `mintUnits` validator-token units, paid by the dedicated float key, with the LP shares going
 * to the deployment's existing treasury. The float key sends; the treasury only receives. Every
 * other input (chain, pool, fees, expiry, nonce) is derived and bounded here, never taken from
 * a caller. Pure and deterministic: no clock, network or storage.
 */

export const poolFundingChainId = 42431

/** Validator-token units one mint adds to the pool: 0.10 of a six-decimal token. */
export const mintUnits = 100_000n

/** One mint per cooldown and at most `mintsPerDay` in any rolling 24 hours. */
export const cooldownSeconds = 60
export const mintsPerDay = 10
export const daySeconds = 86_400

/** Gas and fee caps. A fee is paid in the validator token and never exceeds `maxFeeUnits`. */
export const maxGas = 500_000n
export const maxFeePerGas = 100_000_000_000n
export const maxPriorityFeePerGas = 5_000_000_000n
export const maxFeeUnits = 50_000n

/** A reviewed mint expires this long after its finalized quote block. */
export const validitySeconds = 120

/** The finalized quote block may be at most this old by the broker's clock. */
export const quoteAgeSeconds = 30

/** Nothing is signed or sent this close to expiry. */
export const sendMarginSeconds = 15

/** The float must hold at least this much before a mint is reserved. */
export const floatRequiredUnits = mintUnits + maxFeeUnits

/** A refusal the broker records or reports; its message is safe to show a visitor. */
export class PoolRefused extends Error {}

/** A finalized receipt that does not show exactly the reviewed effects. */
export class EffectMismatch extends Error {}

export function need(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new PoolRefused(reason)
}

function invariant(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`Pool funding invariant: ${reason}`)
}

function effect(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new EffectMismatch(reason)
}

const hex32 = /^0x[\da-f]{64}$/
const manifestLimitBytes = 524_288

export type ManifestPins = {
  chainId: typeof poolFundingChainId
  manifestDigest: string
  feeManager: Address
  token: Address
  validatorToken: Address
  treasury: Address
  poolId: Hex
  codeHash: Hex
}

/** Pins plus the float address derived from the broker's KMS public key. */
export type BrokerPins = ManifestPins & { float: Address }

/**
 * The serving release's manifest, checked against its reviewed digest. Only the token pair, the
 * pool, the FeeManager code and the existing treasury are taken from it.
 */
export function manifestPins(bytes: Uint8Array, expectedDigest: string): ManifestPins {
  need(/^[a-f0-9]{64}$/.test(expectedDigest), 'Invalid manifest digest')
  need(bytes.length > 0, 'Manifest size')
  need(bytes.length <= manifestLimitBytes, 'Manifest size')
  const digest = createHash('sha256').update(bytes).digest('hex')
  need(digest === expectedDigest, 'Manifest differs from the reviewed digest')
  const m = JSON.parse(Buffer.from(bytes).toString('utf8'))
  const capability = m.lpCapability
  need(m.chainId === poolFundingChainId, 'Not Moderato')
  need(capability?.chainId === poolFundingChainId, 'Not Moderato')
  const token = getAddress(m.token)
  const validatorToken = getAddress(m.feeRoute.validatorToken)
  const treasury = getAddress(m.treasury)
  const feeManager = getAddress(capability.feeManager)
  const poolId = String(m.position.poolId).toLowerCase() as Hex
  const codeHash = String(capability.codeHash).toLowerCase() as Hex
  need(isAddressEqual(feeManager, Addresses.feeManager), 'Unexpected FeeManager')
  need(
    isAddressEqual(getAddress(capability.token), token),
    'Manifest token pair disagrees with its pool',
  )
  need(
    isAddressEqual(getAddress(capability.validatorToken), validatorToken),
    'Manifest token pair disagrees with its pool',
  )
  need(
    String(capability.poolId).toLowerCase() === poolId,
    'Manifest token pair disagrees with its pool',
  )
  need(hex32.test(poolId), 'Invalid pool or code hash')
  need(hex32.test(codeHash), 'Invalid pool or code hash')
  need(distinct([token, validatorToken, treasury, feeManager]), 'Manifest identities overlap')
  return {
    chainId: poolFundingChainId,
    manifestDigest: digest,
    feeManager,
    token,
    validatorToken,
    treasury,
    poolId,
    codeHash,
  }
}

function distinct(addresses: readonly Address[]) {
  const lower = addresses.map((a) => a.toLowerCase())
  return !lower.includes(zeroAddress) && new Set(lower).size === lower.length
}

/** DER SubjectPublicKeyInfo prefix of an uncompressed secp256k1 key, as KMS returns it. */
const secp256k1SpkiPrefix = '3056301006072a8648ce3d020106052b8104000a034200'

/** The Ethereum-style address of a KMS secp256k1 public key (GetPublicKey's DER bytes). */
export function floatAddress(spki: Uint8Array): Address {
  const text = Buffer.from(spki).toString('hex')
  need(spki.length === 88, 'Not a secp256k1 key')
  need(text.startsWith(secp256k1SpkiPrefix + '04'), 'Not a secp256k1 key')
  const point = `0x${text.slice(secp256k1SpkiPrefix.length + 2)}` as Hex
  return getAddress(`0x${keccak256(point).slice(-40)}`)
}

/** Binds the float to the manifest pins; the float must be a separate identity. */
export function bindFloat(pins: ManifestPins, float: Address): BrokerPins {
  need(
    distinct([float, pins.treasury, pins.token, pins.validatorToken, pins.feeManager]),
    'The float key must differ from the treasury, tokens and FeeManager',
  )
  return { ...pins, float: getAddress(float) }
}

/** What a reservation fixes before anything is signed. Integers are decimal strings. */
export type MintTerms = {
  nonce: number
  gas: string
  maxFeePerGas: string
  maxPriorityFeePerGas: string
  validBefore: number
  quoteBlock: string
  quoteBlockHash: Hex
  quoteTimestamp: number
  quoteLiquidity: string
}

const termKeys =
  'gas maxFeePerGas maxPriorityFeePerGas nonce quoteBlock quoteBlockHash quoteLiquidity ' +
  'quoteTimestamp validBefore'

function integer(text: unknown, reason: string) {
  need(typeof text === 'string', reason)
  need(/^(0|[1-9]\d{0,39})$/.test(text), reason)
  return BigInt(text)
}

/** Validator-token units a fee can reach: gas prices use 18 decimals, TIP-20 debits six. */
export function feeCeilingUnits(gas: bigint, pricePerGas: bigint) {
  invariant(gas > 0n, 'fee bound needs gas')
  invariant(pricePerGas > 0n, 'fee bound needs a price')
  const scale = 1_000_000_000_000n
  return (gas * pricePerGas + scale - 1n) / scale
}

/** Every cap a reserved mint must meet; journaled terms are rechecked before use. */
export function checkTerms(terms: MintTerms): MintTerms {
  need(terms, 'Unexpected mint terms')
  need(typeof terms === 'object', 'Unexpected mint terms')
  need(Object.keys(terms).sort().join(' ') === termKeys, 'Unexpected mint terms')
  const gas = integer(terms.gas, 'Invalid gas')
  const price = integer(terms.maxFeePerGas, 'Invalid fee')
  const tip = integer(terms.maxPriorityFeePerGas, 'Invalid priority fee')
  need(gas > 0n, 'Gas above the cap')
  need(gas <= maxGas, 'Gas above the cap')
  need(price > 0n, 'Fee per gas above the cap')
  need(price <= maxFeePerGas, 'Fee per gas above the cap')
  need(tip <= price, 'Priority fee above the cap')
  need(tip <= maxPriorityFeePerGas, 'Priority fee above the cap')
  need(feeCeilingUnits(gas, price) <= maxFeeUnits, 'Fee ceiling above the cap')
  need(Number.isSafeInteger(terms.nonce), 'Invalid nonce')
  need(terms.nonce >= 0, 'Invalid nonce')
  need(Number.isSafeInteger(terms.quoteTimestamp), 'Invalid quote')
  need(terms.quoteTimestamp > 0, 'Invalid quote')
  need(terms.validBefore === terms.quoteTimestamp + validitySeconds, 'Invalid expiry')
  need(integer(terms.quoteBlock, 'Invalid block') > 0n, 'Invalid block')
  need(hex32.test(terms.quoteBlockHash), 'Invalid block hash')
  need(integer(terms.quoteLiquidity, 'Invalid quote') > 0n, 'Mint would add no liquidity')
  return terms
}

/** The FeeManager call: exactly `mintUnits` from the float, LP shares to the treasury. */
export function mintCall(pins: BrokerPins) {
  return {
    to: pins.feeManager,
    value: 0n,
    data: encodeFunctionData({
      abi: Abis.feeAmm,
      functionName: 'mint',
      args: [pins.token, pins.validatorToken, mintUnits, pins.treasury],
    }),
  } as const
}

export function mintEnvelope(pins: BrokerPins, terms: MintTerms) {
  checkTerms(terms)
  return TxEnvelopeTempo.from({
    chainId: pins.chainId,
    calls: [mintCall(pins)],
    feeToken: pins.validatorToken,
    nonce: BigInt(terms.nonce),
    nonceKey: 0n,
    validBefore: terms.validBefore,
    gas: BigInt(terms.gas),
    maxFeePerGas: BigInt(terms.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(terms.maxPriorityFeePerGas),
  })
}

/** The 32-byte digest KMS signs for these terms. */
export function signingDigest(pins: BrokerPins, terms: MintTerms) {
  const payload = TxEnvelopeTempo.getSignPayload(mintEnvelope(pins, terms))
  invariant(hex32.test(payload), 'signing payload is 32 bytes')
  return Uint8Array.from(Buffer.from(payload.slice(2), 'hex'))
}

const curveOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/**
 * A KMS DER signature as the serialized, low-s Tempo transaction signed by the float. Refuses a
 * signature from any other key, so a misconfigured key can never produce sendable bytes.
 */
export function signedMint(pins: BrokerPins, terms: MintTerms, der: Uint8Array) {
  need(der.length >= 8, 'Unexpected DER signature size')
  need(der.length <= 72, 'Unexpected DER signature size')
  const parsed = Signature.fromDerBytes(der)
  const r = BigInt(parsed.r)
  const high = BigInt(parsed.s)
  need(r > 0n, 'Invalid signature')
  need(r < curveOrder, 'Invalid signature')
  need(high > 0n, 'Invalid signature')
  need(high < curveOrder, 'Invalid signature')
  const s = toHex(high > curveOrder / 2n ? curveOrder - high : high, { size: 32 })
  const payload = TxEnvelopeTempo.getSignPayload(mintEnvelope(pins, terms))
  const signature = [0, 1]
    .map((yParity) => ({ r: parsed.r, s, yParity }))
    .find((candidate) =>
      isAddressEqual(Secp256k1.recoverAddress({ payload, signature: candidate }), pins.float),
    )
  need(signature, 'The signing key is not the bound float key')
  const bytes = TxEnvelopeTempo.serialize(mintEnvelope(pins, terms), {
    signature: { type: 'secp256k1', signature },
  }).toLowerCase() as Hex
  return { bytes, hash: verifySignedMint(pins, terms, bytes) }
}

/** Journaled bytes must still be exactly these terms signed by the float; returns their hash. */
export function verifySignedMint(pins: BrokerPins, terms: MintTerms, bytes: Hex): Hex {
  need(/^0x76(?:[\da-f]{2}){1,2048}$/.test(bytes), 'Expected a signed Tempo transaction')
  const signature = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`).signature
  const tx = mintEnvelope(pins, terms)
  need(signature?.type === 'secp256k1', 'Stored bytes are not the reviewed float mint')
  need(
    BigInt(signature.signature.s) <= curveOrder / 2n,
    'Stored bytes are not the reviewed float mint',
  )
  need(
    TxEnvelopeTempo.serialize(tx, { signature }).toLowerCase() === bytes,
    'Stored bytes are not the reviewed float mint',
  )
  need(
    Secp256k1.verify({
      address: pins.float,
      signature: signature.signature,
      payload: TxEnvelopeTempo.getSignPayload(tx),
    }),
    'Stored bytes are not the reviewed float mint',
  )
  return keccak256(bytes)
}

export type ReceiptLog = {
  address: Address
  topics: readonly Hex[]
  data: Hex
  logIndex: number
  transactionHash: Hex
  blockHash: Hex
  removed: boolean
}

export type MintReceipt = {
  transactionHash: Hex
  blockNumber: bigint
  blockHash: Hex
  status: 'success' | 'reverted'
  from: Address
  feeToken: Address | null
  logs: readonly ReceiptLog[]
}

function topics(log: ReceiptLog) {
  effect(log.topics.length > 0, 'Unexpected log topics')
  effect(log.topics.length <= 4, 'Unexpected log topics')
  return log.topics as [Hex, ...Hex[]]
}

function decoded<T>(decode: () => T): T {
  try {
    return decode()
  } catch {
    throw new EffectMismatch('Unexpected event in the receipt')
  }
}

/** Reads around the receipt's block that prove the treasury received shares. */
export type MintEvidence = { lpBefore: bigint; lpAfter: bigint; floatNonceAfter: number }

export type MintEffects = {
  status: 'success' | 'reverted'
  block: string
  liquidity: string
  feeUnits: string
}

function verifyMintReceiptHeader(
  pins: BrokerPins,
  terms: MintTerms,
  hash: Hex,
  receipt: MintReceipt,
  evidence: MintEvidence,
) {
  effect(receipt.transactionHash === hash, 'Receipt is not the float transaction')
  effect(isAddressEqual(receipt.from, pins.float), 'Receipt is not the float transaction')
  const validFeeToken =
    receipt.feeToken === null || isAddressEqual(receipt.feeToken, pins.validatorToken)
  effect(validFeeToken, 'Receipt is not the float transaction')
  effect(receipt.logs.length <= 8, 'Unexpected receipt logs')
  for (const l of receipt.logs) {
    effect(!l.removed, 'Unexpected receipt logs')
    effect(l.transactionHash === hash, 'Unexpected receipt logs')
    effect(l.blockHash === receipt.blockHash, 'Unexpected receipt logs')
    const knownEmitter =
      isAddressEqual(l.address, pins.feeManager) || isAddressEqual(l.address, pins.validatorToken)
    effect(knownEmitter, 'Unexpected receipt logs')
  }
  effect(evidence.floatNonceAfter > terms.nonce, 'Float nonce was not consumed')
}

function verifyMintedEvent(pins: BrokerPins, managerLogs: readonly ReceiptLog[]) {
  effect(managerLogs.length === 1, 'Mint event differs from the reviewed mint')
  const minted = decoded(() =>
    decodeEventLog({
      abi: Abis.feeAmm,
      eventName: 'Mint',
      data: managerLogs[0]!.data,
      topics: topics(managerLogs[0]!),
    }),
  ).args
  effect(isAddressEqual(minted.sender, pins.float), 'Mint event differs from the reviewed mint')
  effect(isAddressEqual(minted.to, pins.treasury), 'Mint event differs from the reviewed mint')
  effect(isAddressEqual(minted.userToken, pins.token), 'Mint event differs from the reviewed mint')
  effect(
    isAddressEqual(minted.validatorToken, pins.validatorToken),
    'Mint event differs from the reviewed mint',
  )
  effect(minted.amountValidatorToken === mintUnits, 'Mint event differs from the reviewed mint')
  effect(minted.liquidity > 0n, 'Mint event differs from the reviewed mint')
  return minted
}

/**
 * The finalized effects of the float's own bytes: on success exactly one Mint of `mintUnits`
 * from the float to the treasury, the matching validator-token pull, one bounded fee debit and
 * the treasury's LP shares rising by at least the minted liquidity; on revert only the fee.
 */
export function verifyMintEffects(
  pins: BrokerPins,
  terms: MintTerms,
  hash: Hex,
  receipt: MintReceipt,
  evidence: MintEvidence,
): MintEffects {
  verifyMintReceiptHeader(pins, terms, hash, receipt, evidence)
  const managerLogs = receipt.logs.filter((l) => isAddressEqual(l.address, pins.feeManager))
  const tokenLogs = receipt.logs.filter((l) => isAddressEqual(l.address, pins.validatorToken))
  const transfers = tokenLogs.map((l) =>
    decoded(() =>
      decodeEventLog({ abi: Abis.tip20, eventName: 'Transfer', data: l.data, topics: topics(l) }),
    ),
  )
  for (const t of transfers) {
    effect(isAddressEqual(t.args.from, pins.float), 'Unexpected validator-token movement')
    effect(isAddressEqual(t.args.to, pins.feeManager), 'Unexpected validator-token movement')
  }
  const ceiling = feeCeilingUnits(BigInt(terms.gas), BigInt(terms.maxFeePerGas))
  const block = String(receipt.blockNumber)

  if (receipt.status === 'reverted') {
    effect(!managerLogs.length, 'Unexpected effects on revert')
    effect(transfers.length === 1, 'Unexpected effects on revert')
    const fee = transfers[0]!.args.amount
    effect(fee > 0n, 'Fee debit outside the cap')
    effect(fee <= ceiling, 'Fee debit outside the cap')
    return { status: 'reverted', block, liquidity: '0', feeUnits: String(fee) }
  }

  const minted = verifyMintedEvent(pins, managerLogs)
  const principal = transfers.findIndex((t) => t.args.amount === mintUnits)
  effect(transfers.length === 2, 'Missing the exact validator-token pull')
  effect(principal >= 0, 'Missing the exact validator-token pull')
  const fee = transfers[1 - principal]!.args.amount
  effect(fee > 0n, 'Fee debit outside the cap')
  effect(fee <= ceiling, 'Fee debit outside the cap')
  effect(
    evidence.lpAfter - evidence.lpBefore >= minted.liquidity,
    'Treasury LP shares did not rise by the minted liquidity',
  )
  return { status: 'success', block, liquidity: String(minted.liquidity), feeUnits: String(fee) }
}
