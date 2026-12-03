// Modelled Tempo state and call semantics for the simulated chain (S4).
// TIP-20, the fee manager, nonce manager, receive policy and our MintController are modelled here;
// their bytecode semantics are checked on the real EVM by the Hypothesis state machine in
// contracts/tests. Event shapes and ordering follow receipts recorded on Moderato (recorded.ts).
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  keccak256,
  maxUint256,
  pad,
  slice,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
} from 'viem'
import { ReceivePolicyReceipt } from 'ox/tempo'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'

export const key = (...parts: (string | bigint)[]) =>
  parts.map((p) => (typeof p === 'bigint' ? p.toString() : p.toLowerCase())).join(':')
export const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase()

export interface Token {
  address: Address
  name: string
  symbol: string
  currency: string
  decimals: number
  quoteToken: Address
  supplyCap: bigint
  transferPolicyId: bigint
}

export interface Controller {
  address: Address
  token: Address
  admin: Address
  issuer: Address
}

/** Static deployment of one simulated network. */
export interface Network {
  chainId: number
  tokens: readonly Token[]
  controller: Controller
  validators: readonly { address: Address; token: Address }[]
  /** Optional TIP-403 policy admin authorized to call modifyPolicyBlacklist on-chain. */
  policyAdmin?: Address
}

export interface Pool {
  user: Address
  validator: Address
  reserveUser: bigint
  reserveValidator: bigint
  lpSupply: bigint
}

export interface Draft {
  address: Address
  topics: Hex[]
  data: Hex
}

/** A revert inside modelled execution. `data` is the ABI revert payload. */
export class Revert extends Error {
  constructor(
    readonly data: Hex,
    reason: string,
  ) {
    super(reason)
  }
}

const CENT = 10_000n
const CALL_CAP = 100_000_000n
const SUPPLY_CAP = 10_000_000_000n
// Selector the Tempo precompiles answer for an unknown function (observed on Moderato).
const unknownSelector = '0xaa4bc69a'

function event(abi: Abi, eventName: string, args: Record<string, unknown>): Omit<Draft, 'address'> {
  const item = abi.find((i): i is AbiEvent => i.type === 'event' && i.name === eventName)

  if (!item) throw new Error(`unknown event ${eventName}`)

  const topics = encodeEventTopics({ abi: [item], eventName, args } as never) as Hex[]
  const data = item.inputs.filter((i) => !i.indexed)
  return { topics, data: encodeAbiParameters(data, data.map((i) => args[i.name!])) }
}

function revertError(abi: Abi, errorName: string, args: readonly unknown[] = []): never {
  throw new Revert(encodeErrorResult({ abi, errorName, args } as never), errorName)
}

function vyperAssert(ok: unknown, reason: string): asserts ok {
  // Vyper `assert` reverts with empty data.
  if (!ok) throw new Revert('0x', reason)
}

/** Copy-on-write world state at one block. Keys are lowercased strings. */
export class World {
  balances = new Map<string, bigint>()
  supply = new Map<string, bigint>()
  allowances = new Map<string, bigint>()
  nonces = new Map<string, bigint>()
  minted = new Set<string>()
  redeemed = new Set<string>()
  pools = new Map<string, Pool>()
  held = new Set<string>()

  // Senders on the token's TIP-403 sender blocklist (recovery's outflow lane).
  blocked = new Set<string>()
  admin: Address = zeroAddress
  issuer: Address = zeroAddress

  // Storage slots first written in the current transaction -> whether each started empty.
  journal: Map<string, boolean> | null = null

  fork() {
    const w = new World()
    w.balances = new Map(this.balances)
    w.supply = new Map(this.supply)
    w.allowances = new Map(this.allowances)
    w.nonces = new Map(this.nonces)
    w.minted = new Set(this.minted)
    w.redeemed = new Set(this.redeemed)
    w.pools = new Map([...this.pools].map(([k, v]) => [k, { ...v }]))
    w.held = new Set(this.held)
    w.blocked = new Set(this.blocked)
    w.admin = this.admin
    w.issuer = this.issuer
    w.journal = this.journal && new Map(this.journal)
    return w
  }

  /** Begin counting newly created storage slots (Tempo charges each one). */
  track() {
    this.journal = new Map()
  }

  private occupied(slot: string) {
    const k = slot.slice(2)

    switch (slot[0]) {
      case 'b':
        return !!this.balances.get(k)
      case 's':
        return !!this.supply.get(k)
      case 'a':
        return !!this.allowances.get(k)
      case 'n':
        return !!this.nonces.get(k)
      case 'm':
        return this.minted.has(k)
      default:
        return this.redeemed.has(k)
    }
  }

  /** Slots that were empty before this transaction and are occupied now. */
  newSlots() {
    let n = 0

    for (const [slot, empty] of this.journal ?? []) if (empty && this.occupied(slot)) n++

    return n
  }

  private touch(slot: string) {
    if (this.journal && !this.journal.has(slot)) this.journal.set(slot, !this.occupied(slot))
  }

  balance(token: Address, owner: Address) {
    return this.balances.get(key(token, owner)) ?? 0n
  }
  setBalance(token: Address, owner: Address, units: bigint) {
    const k = key(token, owner)
    this.touch(`b:${k}`)
    this.balances.set(k, units)
  }
  totalSupply(token: Address) {
    return this.supply.get(key(token)) ?? 0n
  }
  setSupply(token: Address, units: bigint) {
    const k = key(token)
    this.touch(`s:${k}`)
    this.supply.set(k, units)
  }
  allowance(token: Address, owner: Address, spender: Address) {
    return this.allowances.get(key(token, owner, spender)) ?? 0n
  }
  setAllowance(token: Address, owner: Address, spender: Address, units: bigint) {
    const k = key(token, owner, spender)
    this.touch(`a:${k}`)
    this.allowances.set(k, units)
  }
  nonce(account: Address, nonceKey: bigint) {
    return this.nonces.get(key(account, nonceKey)) ?? 0n
  }
  setNonce(account: Address, nonceKey: bigint, nonce: bigint) {
    const k = key(account, nonceKey)
    this.touch(`n:${k}`)
    this.nonces.set(k, nonce)
  }
  markMinted(ref: Hex) {
    const k = key(ref)
    this.touch(`m:${k}`)
    this.minted.add(k)
  }
  markRedeemed(account: Address, ref: Hex) {
    const k = key(account, ref)
    this.touch(`r:${k}`)
    this.redeemed.add(k)
  }
  pool(user: Address, validator: Address) {
    return this.pools.get(key(user, validator))
  }
}

export interface Frame {
  net: Network
  world: World
  logs: Draft[]
  /** A deliberately broken behaviour (chain.ts `Mutant`), for mutation checks only. */
  mutant?: string | undefined
}

const tokenOf = (net: Network, address: Address | null | undefined) =>
  net.tokens.find((t) => same(t.address, address))

function selectorOf(data: Hex) {
  return data.length >= 10 ? slice(data, 0, 4) : (pad(data, { size: 4, dir: 'right' }) as Hex)
}

function decode(abi: Abi, data: Hex, precompile: boolean) {
  try {
    return decodeFunctionData({ abi, data }) as { functionName: string; args: readonly unknown[] }
  } catch {
    const selector = selectorOf(data)
    throw new Revert(
      precompile ? concat([unknownSelector, pad(selector, { size: 32, dir: 'right' })]) : '0x',
      `unknown selector ${selector}`,
    )
  }
}

const result = (abi: Abi, functionName: string, value: unknown) =>
  encodeFunctionResult({ abi, functionName, result: value } as never)

function emit(f: Frame, address: Address, abi: Abi, name: string, args: Record<string, unknown>) {
  f.logs.push({ address, ...event(abi, name, args) })
}

// ---------------------------------------------------------------- TIP-20

/** TIP-403 sender check: policy 1 allows all, 0 rejects all, the compound one its blocklist. */
export function senderAuthorized(w: World, policy: bigint, sender: Address) {
  if (policy === 1n) return true

  if (policy === 0n) return false

  return !w.blocked.has(key(sender))
}

function move(
  f: Frame,
  token: Token,
  from: Address,
  to: Address,
  units: bigint,
  memo: Hex = zeroHash,
) {
  const w = f.world

  // Tempo checks the transfer policy before the balance (tip20 validate_transfer).
  if (!senderAuthorized(w, token.transferPolicyId, from)) revertError(Abis.tip20, 'PolicyForbids')

  const available = w.balance(token.address, from)

  if (available < units)
    revertError(Abis.tip20, 'InsufficientBalance', [available, units, token.address])

  w.setBalance(token.address, from, available - units)
  const held = same(token.address, f.net.controller.token) && w.held.has(key(to))
  const credited = held ? Addresses.receivePolicyGuard : to
  w.setBalance(token.address, credited, w.balance(token.address, credited) + units)
  emit(f, token.address, Abis.tip20, 'Transfer', { from, to: credited, amount: units })

  if (held) {
    // Recorded shape from the payment-chain fake: the guard keeps the credit and a claim receipt.
    const receipt = ReceivePolicyReceipt.encode({
      version: 1,
      token: token.address,
      recipient: to,
      originator: from,
      recoveryAuthority: zeroAddress,
      blockedReason: 'receivePolicy',
      kind: 'transfer',
      memo,
      blockedAt: 0n,
      blockedNonce: 1n,
    })
    emit(f, Addresses.receivePolicyGuard, Abis.receivePolicyGuard, 'TransferBlocked', {
      token: token.address,
      receiver: to,
      blockedNonce: 1n,
      amount: units,
      receiptVersion: 1,
      receipt,
    })
  }
}

function mintTo(f: Frame, token: Token, to: Address, units: bigint, memo: Hex) {
  const w = f.world
  const supply = w.totalSupply(token.address)

  if (to === zeroAddress) revertError(Abis.tip20, 'InvalidRecipient')

  if (supply + units > token.supplyCap) revertError(Abis.tip20, 'SupplyCapExceeded')

  if (f.mutant !== 'mint-skips-supply') w.setSupply(token.address, supply + units)

  const credited = w.held.has(key(to)) ? Addresses.receivePolicyGuard : to
  w.setBalance(token.address, credited, w.balance(token.address, credited) + units)
  // Order recorded on Moderato: Transfer, TransferWithMemo, Mint.
  emit(f, token.address, Abis.tip20, 'Transfer', { from: zeroAddress, to: credited, amount: units })
  emit(f, token.address, Abis.tip20, 'TransferWithMemo', {
    from: zeroAddress,
    to: credited,
    amount: units,
    memo,
  })
  emit(f, token.address, Abis.tip20, 'Mint', { to: credited, amount: units })
}

function burnFrom(f: Frame, token: Token, from: Address, units: bigint) {
  const w = f.world
  const available = w.balance(token.address, from)

  if (available < units)
    revertError(Abis.tip20, 'InsufficientBalance', [available, units, token.address])

  w.setBalance(token.address, from, available - units)
  w.setSupply(token.address, w.totalSupply(token.address) - units)
  emit(f, token.address, Abis.tip20, 'Transfer', { from, to: zeroAddress, amount: units })
  emit(f, token.address, Abis.tip20, 'Burn', { from, amount: units })
}

function spend(f: Frame, token: Token, owner: Address, spender: Address, units: bigint) {
  const allowed = f.world.allowance(token.address, owner, spender)

  if (allowed < units) revertError(Abis.tip20, 'InsufficientAllowance')

  if (allowed !== maxUint256) f.world.setAllowance(token.address, owner, spender, allowed - units)
}

function tokenCall(f: Frame, token: Token, sender: Address, data: Hex): Hex {
  const abi = Abis.tip20 as Abi
  const { functionName: fn, args } = decode(abi, data, true)
  const w = f.world
  const a = args as unknown as [never, never, never]
  const views: Record<string, () => unknown> = {
    name: () => token.name,
    symbol: () => token.symbol,
    currency: () => token.currency,
    decimals: () => token.decimals,
    quoteToken: () => token.quoteToken,
    paused: () => false,
    supplyCap: () => token.supplyCap,
    transferPolicyId: () => token.transferPolicyId,
    logoURI: () => '',
    totalSupply: () => w.totalSupply(token.address),
    balanceOf: () => w.balance(token.address, a[0]),
    allowance: () => w.allowance(token.address, a[0], a[1]),
  }
  const view = views[fn]

  if (view) return result(abi, fn, view())

  const controller = f.net.controller

  switch (fn) {
    case 'transfer':
      move(f, token, sender, a[0], a[1])
      return result(abi, fn, true)
    case 'transferWithMemo':
      move(f, token, sender, a[0], a[1], a[2])
      emit(f, token.address, abi, 'TransferWithMemo', {
        from: sender,
        to: a[0],
        amount: a[1],
        memo: a[2],
      })
      return '0x'
    case 'approve':
      w.setAllowance(token.address, sender, a[0], a[1])
      emit(f, token.address, abi, 'Approval', { owner: sender, spender: a[0], amount: a[1] })
      return result(abi, fn, true)
    case 'transferFrom':
      spend(f, token, a[0], sender, a[2])
      move(f, token, a[0], a[1], a[2])
      return result(abi, fn, true)
    case 'mintWithMemo':
      // The deployment grants the issuer role only to the controller.
      if (!same(sender, controller.address) || !same(token.address, controller.token))
        revertError(abi, 'Unauthorized')

      mintTo(f, token, a[0], a[1], a[2])
      return '0x'
    case 'burn':
      if (!same(sender, controller.address) || !same(token.address, controller.token))
        revertError(abi, 'Unauthorized')

      burnFrom(f, token, sender, a[0])
      return '0x'
    default:
      revertError(abi, 'Unauthorized')
  }
}

// ---------------------------------------------------------------- MintController.vy

function validate(ref: Hex, units: bigint) {
  vyperAssert(ref !== zeroHash, 'empty reference')
  vyperAssert(units > 0n && units <= CALL_CAP && units % CENT === 0n, 'invalid units')
}

function controllerCall(f: Frame, sender: Address, data: Hex): Hex {
  const abi = controllerAbi as Abi
  const { functionName: fn, args } = decode(abi, data, false)
  const c = f.net.controller
  const w = f.world
  const token = tokenOf(f.net, c.token)!
  const a = args as unknown as [never, never, never]

  switch (fn) {
    case 'token':
      return result(abi, fn, c.token)
    case 'admin':
      return result(abi, fn, w.admin === zeroAddress ? c.admin : w.admin)
    case 'issuer':
      return result(abi, fn, w.issuer)
    case 'setAdmin': {
      const next = a[0] as unknown as Address
      const current = w.admin === zeroAddress ? c.admin : w.admin
      vyperAssert(same(sender, current), 'not admin')
      vyperAssert(next !== zeroAddress, 'zero admin')
      w.admin = next
      return '0x'
    }
    case 'setIssuer': {
      const next = a[0] as unknown as Address
      const current = w.admin === zeroAddress ? c.admin : w.admin
      vyperAssert(same(sender, current), 'not admin')
      vyperAssert(next !== zeroAddress, 'zero issuer')
      w.issuer = next
      return '0x'
    }
    case 'minted':
      return result(abi, fn, w.minted.has(key(a[0])))
    case 'redeemed':
      return result(abi, fn, w.redeemed.has(key(a[0], a[1])))
    case 'CALL_CAP':
      return result(abi, fn, CALL_CAP)
    case 'SUPPLY_CAP':
      return result(abi, fn, SUPPLY_CAP)
    case 'mint': {
      const [ref, recipient, units] = a as unknown as [Hex, Address, bigint]
      vyperAssert(same(sender, w.issuer) && recipient !== zeroAddress, 'not issuer')
      validate(ref, units)
      const replayed = f.mutant === 'duplicate-reexecutes'
      vyperAssert(replayed || !w.minted.has(key(ref)), 'reference minted')
      w.markMinted(ref)
      vyperAssert(w.totalSupply(token.address) <= SUPPLY_CAP - units, 'supply cap')
      const before = w.balance(token.address, recipient)
      tokenCall(f, token, c.address, selector(Abis.tip20, 'mintWithMemo', [recipient, units, ref]))
      vyperAssert(w.balance(token.address, recipient) === before + units, 'credit not delivered')
      emit(f, c.address, abi, 'Minted', { ref, account: recipient, units })
      return '0x'
    }
    case 'redeem': {
      const [ref, units] = a as unknown as [Hex, bigint]
      validate(ref, units)
      vyperAssert(!w.redeemed.has(key(sender, ref)), 'reference already redeemed')
      w.markRedeemed(sender, ref)
      vyperAssert(w.allowance(token.address, sender, c.address) === units, 'inexact allowance')
      const before = w.balance(token.address, c.address)
      const pull = selector(Abis.tip20, 'transferFrom', [sender, c.address, units])
      tokenCall(f, token, c.address, pull)
      vyperAssert(w.balance(token.address, c.address) === before + units, 'pull not delivered')
      tokenCall(f, token, c.address, selector(Abis.tip20, 'burn', [units]))
      emit(f, c.address, abi, 'Redeemed', { ref, account: sender, units })
      return '0x'
    }
    default:
      throw new Revert('0x', `controller ${fn} not modelled`)
  }
}

function selector(abi: Abi, functionName: string, args: readonly unknown[]) {
  return encodeFunctionData({ abi, functionName, args } as never)
}

// ---------------------------------------------------------------- precompiles

function nonceCall(f: Frame, data: Hex): Hex {
  const abi = Abis.nonce as Abi
  const { functionName: fn, args } = decode(abi, data, true)
  const [account, nonceKey] = args as [Address, bigint]

  if (fn !== 'getNonce') revertError(abi, 'InvalidNonceKey')

  if (nonceKey === 0n) revertError(abi, 'ProtocolNonceNotSupported')

  return result(abi, fn, f.world.nonce(account, nonceKey))
}

const feeAbi = [...Abis.feeManager, ...Abis.feeAmm] as Abi

/** Directional pool id, as viem computes it and as the Moderato manifest records it. */
export const poolId = (user: Address, validator: Address) =>
  keccak256(concat([pad(user, { size: 32 }), pad(validator, { size: 32 })]))

function feeCall(f: Frame, data: Hex): Hex {
  const { functionName: fn, args } = decode(feeAbi, data, true)
  const a = args as unknown as [never, never, never]
  const byId = (id: Hex) =>
    [...f.world.pools.values()].find(
      (p) => poolId(p.user, p.validator) === id.toLowerCase(),
    )

  switch (fn) {
    case 'userTokens':
      return result(feeAbi, fn, zeroAddress)
    case 'validatorTokens':
      return result(
        feeAbi,
        fn,
        f.net.validators.find((v) => same(v.address, a[0]))?.token ?? zeroAddress,
      )
    case 'getPoolId':
      return result(feeAbi, fn, poolId(a[0], a[1]))
    case 'getPool':
    case 'pools': {
      const p = fn === 'pools' ? byId(a[0]) : f.world.pool(a[0], a[1])
      return result(feeAbi, fn, {
        reserveUserToken: p?.reserveUser ?? 0n,
        reserveValidatorToken: p?.reserveValidator ?? 0n,
      })
    }
    case 'totalSupply':
      return result(feeAbi, fn, byId(a[0])?.lpSupply ?? 0n)
    case 'liquidityBalances':
      return result(feeAbi, fn, 0n)
    default:
      throw new Revert('0x', `fee manager ${fn} not modelled`)
  }
}

function factoryCall(f: Frame, data: Hex): Hex {
  const abi = Abis.tip20Factory as Abi
  const { functionName: fn, args } = decode(abi, data, true)

  if (fn !== 'isTIP20') throw new Revert('0x', `factory ${fn} not modelled`)

  return result(abi, fn, !!tokenOf(f.net, args[0] as Address))
}

function registryCall(f: Frame, sender: Address, data: Hex): Hex {
  const abi = Abis.tip403Registry as Abi
  const { functionName: fn, args } = decode(abi, data, true)

  if (fn === 'isAuthorizedSender') {
    const [policy, user] = args as unknown as [bigint, Address]
    return result(abi, fn, senderAuthorized(f.world, policy, user))
  }

  if (fn === 'modifyPolicyBlacklist') {
    const [policyId, account, restricted] = args as unknown as [bigint, Address, boolean]

    if (policyId <= 1n) revertError(abi, 'Unauthorized')

    if (f.net.policyAdmin && !same(sender, f.net.policyAdmin)) revertError(abi, 'Unauthorized')

    if (restricted) f.world.blocked.add(key(account))
    else f.world.blocked.delete(key(account))

    emit(f, Addresses.tip403Registry, abi, 'BlacklistUpdated', {
      policyId,
      updater: sender,
      account,
      restricted,
    })
    return '0x'
  }

  if (fn !== 'validateReceivePolicy') throw new Revert('0x', `registry ${fn} not modelled`)

  const held = f.world.held.has(key(args[2] as Address))
  return result(abi, fn, [!held, held ? 1 : 0])
}

/** Executes one call as `sender`. Mutates `f.world` and appends logs; throws Revert. */
export function execute(f: Frame, sender: Address, to: Address | null | undefined, data: Hex): Hex {
  const token = tokenOf(f.net, to)

  if (token) return tokenCall(f, token, sender, data)

  if (same(to, f.net.controller.address)) return controllerCall(f, sender, data)

  if (same(to, Addresses.nonceManager)) return nonceCall(f, data)

  if (same(to, Addresses.feeManager)) return feeCall(f, data)

  if (same(to, Addresses.tip20Factory)) return factoryCall(f, data)

  if (same(to, Addresses.tip403Registry)) return registryCall(f, sender, data)

  // An account without code accepts any call and returns nothing.
  return '0x'
}

/** Code reported by eth_getCode. TIP-20 tokens and precompiles answer 0xef on Moderato. */
export function codeAt(net: Network, address: Address): Hex {
  if (
    tokenOf(net, address) ||
    [
      Addresses.nonceManager,
      Addresses.feeManager,
      Addresses.tip20Factory,
      Addresses.tip403Registry,
      Addresses.receivePolicyGuard,
    ].some((a) => same(a, address))
  )
    return '0xef'

  // A stand-in for the Vyper runtime; the bytes themselves are not executed here.
  if (same(address, net.controller.address)) return '0x5f3560e01c'

  return '0x'
}

// ---------------------------------------------------------------- gas

/** Calibrated against the three receipts in recorded.ts; see that file for the arithmetic. */
export const gasModel = {
  intrinsic: 21_000n,
  signature: { secp256k1: 0n, p256: 5_000n, webAuthn: 6_930n } as Record<string, bigint>,
  newSlot: 250_000n,
  call: {
    mint: 45_656n,
    redeem: 38_832n,
    transfer: 15_000n,
    transferWithMemo: 15_000n,
    transferFrom: 15_000n,
    approve: 12_000n,
  } as Record<string, bigint>,
  other: 5_000n,
}

const callNames = new Map<Hex, string>()

for (const abi of [Abis.tip20, controllerAbi] as Abi[]) {
  for (const item of abi) {
    if (item.type === 'function' && gasModel.call[item.name] !== undefined) {
      callNames.set(toFunctionSelector(item), item.name)
    }
  }
}

export function callGas(data: Hex | null | undefined) {
  const name = data && data.length >= 10 ? callNames.get(data.slice(0, 10) as Hex) : undefined
  return name ? gasModel.call[name]! : gasModel.other
}

export function gasUsed(
  signature: string,
  calls: readonly { data?: Hex | null | undefined }[],
  newSlots: number,
) {
  return (
    gasModel.intrinsic +
    (gasModel.signature[signature] ?? 0n) +
    calls.reduce((sum, c) => sum + callGas(c.data), 0n) +
    BigInt(newSlots) * gasModel.newSlot
  )
}

/** TIP-20 fee units (6 decimals) for gas priced in 18-decimal attodollars, rounded up. */
export const feeUnits = (gas: bigint, price: bigint) => (gas * price + 10n ** 12n - 1n) / 10n ** 12n

export { event as encodeEvent }
