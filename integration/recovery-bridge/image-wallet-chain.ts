// Simulated Moderato node for the continuous image journey. Only chain state is scripted: every
// read answers from per-block snapshots that change solely when the driver mines bytes the real
// authority broadcast. Mined blocks enforce each envelope's validity window at block time.
//
// One finalized chain view, shared by the authority, ledger and wallet edge.
import assert from 'node:assert/strict'
import { AccountConfig, SignatureEnvelope, Transaction, TxEnvelopeTempo } from 'ox/tempo'
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  isAddressEqual,
  keccak256,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Addresses, Selectors } from 'viem/tempo'
import { system } from '../../shared/runtime/index.ts'
import { finalBlock } from './image-receipt.ts'

const maxBlocks = 4096
const maxSends = 64
const word = (n: bigint | number) => toHex(BigInt(n), { size: 32 })

type LimitedKey = { b: Address; expiry: bigint; remaining: bigint; revoked: boolean }
type WalletState = {
  config: Hex
  appAllowance: bigint
  primitive: boolean
  key: LimitedKey | null
  protocolNonce: bigint
}
type Block = ReturnType<typeof finalBlock>['block']
type Receipt = ReturnType<typeof finalBlock>['receipt']
export type ChainView = 'service'

// What the reviewed terms say the mined envelope does. The driver derives it from the review the
// authority returned, never from the bytes, so a wrong packet cannot select its own effect.
export type WalletEffect =
  | { kind: 'approve-app'; spender: Address }
  | { kind: 'upgrade'; config: Hex }
  | { kind: 'replace'; config: Hex; b: Address; expiry: bigint; capUnits: bigint }
  | { kind: 'payment'; b: Address; units: bigint }
  | { kind: 'promote'; config: Hex; b: Address }
  | { kind: 'owner-payment'; b: Address }

export function walletChain(
  genesis: Hex,
  wallet: Address,
  token: Address,
  sponsor: Address,
  clock = system.clock,
) {
  const seconds = () => Math.floor(clock.now() / 1000)
  const start: Block = {
    number: '0x0',
    hash: genesis,
    parentHash: zeroHash,
    timestamp: toHex(seconds() - 1),
    baseFeePerGas: '0x1',
    logsBloom: toHex(new Uint8Array(256)),
    transactions: [],
  }
  const blocks: Block[] = [start]
  const states: WalletState[] = [
    { config: zeroHash, appAllowance: 0n, primitive: true, key: null, protocolNonce: 0n },
  ]
  const receipts = new Map<Hex, Receipt>()

  // The exact bytes behind each receipt, so the node can answer eth_getTransactionByHash.
  const included = new Map<Hex, Hex>()
  const state = { sends: [] as Hex[], digest: null as Hex | null }

  function tip() {
    return blocks.at(-1)!
  }

  function last(view: ChainView) {
    assert.equal(view, 'service')
    return blocks.length - 1
  }

  function at(tag: unknown, view: ChainView) {
    const top = last(view)

    if (tag === undefined || ['latest', 'finalized', 'safe', 'pending'].includes(String(tag))) {
      return top
    }

    const n = Number(tag)
    assert.ok(Number.isSafeInteger(n) && n >= 0 && n <= top, 'unknown block ' + tag)
    return n
  }

  // Index of a visible block with this hash, or -1.
  function visible(hash: unknown, view: ChainView) {
    const n = blocks.findIndex((b) => b.hash === hash)
    return n <= last(view) ? n : -1
  }

  function append(block: Block, next: WalletState) {
    assert.ok(blocks.length < maxBlocks, 'simulated chain block limit')
    assert.equal(block.parentHash, tip().hash)
    assert.ok(Number(block.timestamp) >= Number(tip().timestamp))
    blocks.push(block)
    states.push(next)
  }

  // Publish a block so that the finalized head stays inside the
  // services' 120-second freshness bound after time moves.
  function tick(maxAgeSeconds: number) {
    const now = seconds()

    if (now - Number(tip().timestamp) < maxAgeSeconds) return false

    const number = blocks.length
    append(
      {
        ...start,
        number: toHex(number),
        hash: keccak256(concat([genesis, word(number)])),
        parentHash: tip().hash,
        timestamp: toHex(now),
        transactions: [],
      },
      states.at(-1)!,
    )
    return true
  }

  function keyEvent(name: 'KeyAuthorized' | 'KeyRevoked', b: Address, expiry: bigint) {
    return {
      address: Addresses.accountKeychain as Address,
      topics: encodeEventTopics({
        abi: Abis.accountKeychain,
        eventName: name,
        args: { account: wallet, publicKey: b },
      }),
      data:
        name === 'KeyRevoked'
          ? ('0x' as Hex)
          : encodeAbiParameters([{ type: 'uint8' }, { type: 'uint64' }], [2, expiry]),
    }
  }

  function apply(current: WalletState, effect: WalletEffect, keyed: boolean): WalletState {
    const protocolNonce = current.protocolNonce + (keyed ? 0n : 1n)

    switch (effect.kind) {
      case 'approve-app':
        assert.ok(current.primitive && !keyed && current.appAllowance === 0n)
        return { ...current, appAllowance: 1n, protocolNonce }
      case 'upgrade':
        assert.ok(current.primitive && !keyed)
        return { ...current, config: effect.config, primitive: false, protocolNonce }
      case 'replace':
        assert.ok(!current.primitive && !current.key && !keyed)
        return {
          ...current,
          config: effect.config,
          primitive: false,
          protocolNonce,
          key: { b: effect.b, expiry: effect.expiry, remaining: effect.capUnits, revoked: false },
        }
      case 'payment': {
        const key = current.key
        assert.ok(key && isAddressEqual(key.b, effect.b) && !key.revoked && keyed)
        assert.ok(effect.units > 0n && effect.units <= key.remaining, 'B allowance exceeded')
        return { ...current, key: { ...key, remaining: key.remaining - effect.units } }
      }
      case 'promote': {
        const key = current.key
        assert.ok(key && isAddressEqual(key.b, effect.b) && !key.revoked && keyed)
        return { ...current, config: effect.config, key: { ...key, revoked: true }, protocolNonce }
      }
      case 'owner-payment': {

        // Only after promotion revoked the wrapped key; the owner signature is checked in mine.
        const key = current.key
        assert.ok(key && isAddressEqual(key.b, effect.b) && key.revoked && !current.primitive)
        assert.ok(keyed, 'owner payment outside its nonce lane')
        return current
      }
    }
  }

  // Include exactly the broadcast bytes in a new block, at the current (fixture) time.
  function mine(bytes: Hex, effect: WalletEffect) {
    const hash = keccak256(bytes)
    assert.ok(state.sends.includes(bytes), 'mined bytes were never broadcast')
    assert.ok(!receipts.has(hash), 'bytes already mined')
    const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
    const time = seconds()
    assert.ok(tx.calls.length >= 1 && tx.chainId === 42431)
    assert.ok(tx.validAfter !== undefined && tx.validBefore !== undefined)
    assert.ok(Number(tx.validAfter) <= time && time < Number(tx.validBefore), 'outside window')
    const keyed = (tx.nonceKey ?? 0n) !== 0n
    const current = states.at(-1)!
    const parent = tip()
    assert.equal(keyed ? 0n : current.protocolNonce, keyed ? 0n : BigInt(tx.nonce ?? 0))

    if (effect.kind === 'approve-app') {
      assert.equal(tx.calls.length, 1)
      const call = tx.calls[0]!
      assert.ok(call.to && isAddressEqual(call.to, token) && call.data)
      const approval = decodeFunctionData({ abi: Abis.tip20, data: call.data })
      assert.equal(approval.functionName, 'approve')
      assert.ok(
        approval.functionName === 'approve' && isAddressEqual(approval.args[0], effect.spender),
      )
      assert.equal(approval.args[1], 1n)
      assert.ok(
        tx.signature?.type === 'webAuthn' &&
          SignatureEnvelope.verify(tx.signature, {
            address: wallet,
            payload: TxEnvelopeTempo.getSignPayload(tx),
          }),
      )
    }

    // A configured-owner payment executes only with owner weight at the current config.
    if (effect.kind === 'owner-payment') {
      const sig = tx.signature
      assert.ok(sig?.type === 'configurable', 'owner payment without an owner signature')
      const payload = TxEnvelopeTempo.getSignPayload(tx)
      const serialized = SignatureEnvelope.serialize(sig)
      assert.ok(verifyConfigurable(current, wallet, payload, serialized), 'owner weight too low')
    }

    const event =
      effect.kind === 'replace'
        ? keyEvent('KeyAuthorized', effect.b, effect.expiry)
        : effect.kind === 'promote'
          ? keyEvent('KeyRevoked', effect.b, 0n)
          : undefined
    const mined = finalBlock(
      bytes,
      parent.hash,
      wallet,
      token,
      sponsor,
      BigInt(blocks.length),
      event,
      time,
    )
    append(mined.block, apply(current, effect, keyed))
    receipts.set(hash, mined.receipt)
    included.set(hash, bytes)
    return { hash, blockHash: mined.block.hash, number: BigInt(mined.block.number), time }
  }

  function verifyConfigurable(snapshot: WalletState, account: Address, hash: Hex, bytes: Hex) {
    const sig = SignatureEnvelope.from(bytes)
    assert.ok(sig.type === 'configurable' && isAddressEqual(account, wallet))
    assert.equal(AccountConfig.getCommitment(sig.config), snapshot.config)
    const digest = AccountConfig.getSignPayload({ account, config: sig.config, payload: hash })
    let weight = 0

    for (const inner of sig.signatures) {
      const owner = sig.config.owners.find((o) =>
        SignatureEnvelope.verify(inner, { address: o.owner, payload: digest }),
      )
      assert.ok(owner, 'signature from a non-owner')
      weight += owner.weight
    }

    return weight >= sig.config.threshold
  }

  // Keychain v2: the inner signature covers keccak256(0x04 || hash || account).
  function verifyKeychain(n: number, account: Address, hash: Hex, bytes: Hex) {
    const sig = SignatureEnvelope.from(bytes)
    const key = states[n]!.key
    const time = BigInt(Number(blocks[n]!.timestamp))
    assert.ok(sig.type === 'keychain' && sig.version === 'v2')
    assert.ok(isAddressEqual(sig.userAddress, account))

    if (!key || key.revoked || time >= key.expiry || !isAddressEqual(account, wallet)) return false

    const payload = keccak256(concat(['0x04', hash, account]))
    return SignatureEnvelope.verify(sig.inner, { address: key.b, payload })
  }

  function keychain(snapshot: WalletState, data: Hex) {
    const abi = Abis.accountKeychain
    const { functionName, args } = decodeFunctionData({ abi, data })
    const [account, keyId] = args as unknown as [Address, Address]
    assert.ok(isAddressEqual(account, wallet), 'keychain read for another account')

    if (functionName === 'isAdminKey') {
      return word(isAddressEqual(keyId, account) && snapshot.primitive ? 1n : 0n)
    }

    const key = snapshot.key && isAddressEqual(snapshot.key.b, keyId) ? snapshot.key : null

    if (functionName === 'getKey')
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          signatureType: key ? 2 : 0,
          keyId: key ? key.b : zeroAddress,
          expiry: key ? key.expiry : 0n,
          enforceLimits: !!key,
          isRevoked: key?.revoked ?? false,
        },
      })

    if (functionName === 'getAllowedCalls')
      return encodeFunctionResult({
        abi,
        functionName,
        result: key
          ? [
              true,
              [
                {
                  target: token,
                  selectorRules: [{ selector: Selectors.tip20.transfer, recipients: [] }],
                },
              ],
            ]
          : [false, []],
      })

    const remaining = key && !key.revoked ? key.remaining : 0n

    if (functionName === 'getRemainingLimit') return word(remaining)

    assert.equal(functionName, 'getRemainingLimitWithPeriod')
    return encodeFunctionResult({ abi, functionName, result: [remaining, 0n] })
  }

  function read(call: { to: Address; data: Hex }, tag: unknown, view: ChainView) {
    const n = at(tag, view)
    const snapshot = states[n]!

    if (isAddressEqual(call.to, token)) {
      const { functionName } = decodeFunctionData({ abi: Abis.tip20, data: call.data })

      if (functionName === 'balanceOf') return word(1_000_000_000n)

      if (functionName === 'decimals') return word(6n)

      if (functionName === 'paused') return zeroHash

      assert.equal(functionName, 'currency')
      return encodeAbiParameters([{ type: 'string' }], ['USD'])
    }

    if (isAddressEqual(call.to, Addresses.tip20Factory)) return word(1n)

    if (isAddressEqual(call.to, Addresses.nonceManager)) return word(0n)

    if (isAddressEqual(call.to, Addresses.configurableAccount)) {
      const { args } = decodeFunctionData({ abi: Abis.configurableAccount, data: call.data })
      assert.ok(isAddressEqual(args![0] as Address, wallet))
      return snapshot.config
    }

    if (isAddressEqual(call.to, Addresses.signatureVerifier)) {
      const abi = Abis.signatureVerifier
      const { functionName, args } = decodeFunctionData({ abi, data: call.data })
      const [account, hash, bytes] = args as unknown as [Address, Hex, Hex]

      if (functionName === 'verifyConfigurableAccount')
        return word(verifyConfigurable(snapshot, account, hash, bytes) ? 1n : 0n)

      if (functionName === 'verifyKeychainAdmin') return word(0n)

      assert.equal(functionName, 'verifyKeychain')
      return word(verifyKeychain(n, account, hash, bytes) ? 1n : 0n)
    }

    assert.ok(isAddressEqual(call.to, Addresses.accountKeychain), 'unknown contract')
    return keychain(snapshot, call.data)
  }

  // A mined envelope as the node reports it: the broadcast bytes decoded (calls, window,
  // signatures, key authorization) with the inclusion coordinates of its receipt. The ledger's
  // activation (server/identity/finalized.ts) reads it. Unknown, unmined and unpublished hashes
  // are null; this node serves no mempool view.
  function transaction(hash: Hex, view: ChainView) {
    const receipt = receipts.get(hash)
    const bytes = included.get(hash)

    if (!receipt || !bytes || Number(receipt.blockNumber) > last(view)) return null

    assert.equal(keccak256(bytes), hash)
    const envelope = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
    return Transaction.toRpc({
      ...envelope,
      type: 'tempo',
      hash,
      from: wallet,
      blockHash: receipt.blockHash,
      blockNumber: BigInt(receipt.blockNumber),
      transactionIndex: Number(receipt.transactionIndex),
    } as Transaction.Transaction)
  }

  function send(bytes: Hex) {
    assert.ok(state.sends.length < maxSends, 'simulated chain send limit')
    TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
    state.sends.push(bytes)
    return keccak256(bytes)
  }

  function rpc(method: string, args: unknown[], view: ChainView) {
    switch (method) {
      case 'eth_chainId':
        return '0xa5bf'
      case 'eth_blockNumber':
        return blocks[last(view)]!.number
      case 'eth_getBlockByNumber':
        return blocks[at(args[0], view)] ?? null
      case 'eth_getBlockByHash': {
        const n = visible(args[0], view)
        return n < 0 ? null : blocks[n]!
      }
      case 'eth_getBlockTransactionCountByHash': {
        const n = visible(args[0], view)
        return toHex(n < 0 ? 0 : blocks[n]!.transactions.length)
      }
      case 'eth_getTransactionCount': {
        const own = isAddressEqual(args[0] as Address, wallet)
        return toHex(own ? states[at(args[1], view)]!.protocolNonce : 0n)
      }
      case 'eth_maxPriorityFeePerGas':
        return '0x1'
      case 'eth_getTransactionByHash':
        return transaction(args[0] as Hex, view)
      case 'eth_getTransactionReceipt': {
        const receipt = receipts.get(args[0] as Hex)
        return receipt && Number(receipt.blockNumber) <= last(view) ? receipt : null
      }
      case 'eth_call':
        return read(args[0] as { to: Address; data: Hex }, args[1], view)
      case 'eth_sendRawTransaction':
        return send(args[0] as Hex)
      default:
        throw Error('unknown chain method: ' + method)
    }
  }

  const summary = (block: Block) => ({
    number: BigInt(block.number),
    hash: block.hash,
    timestamp: Number(block.timestamp),
  })
  return {
    state,
    rpc,
    tick,
    mine,

    // The finalized head every service observes.
    head: () => summary(blocks[last('service')]!),
    tip: () => summary(tip()),
    appAllowance: () => states.at(-1)!.appAllowance,
    remaining: () => states.at(-1)!.key?.remaining ?? null,
    expectedDigest: () => state.digest ?? undefined,
  }
}

export type WalletChain = ReturnType<typeof walletChain>
