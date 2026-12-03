import assert from 'node:assert/strict'
import { P256, PublicKey } from 'ox'
import { AccountConfig, SignatureEnvelope } from 'ox/tempo'
import { toHex, TransactionReceiptNotFoundError, zeroAddress, zeroHash, type Hex } from 'viem'
import { Account, Selectors } from 'viem/tempo'
import { chainId } from '../../chain/protocol.ts'
import type { Client } from '../../chain/deploy/network.ts'
import type { LimitedKey } from '../../chain/recovery/plan.ts'
import { policy as base } from '../../sim/sponsored/world.ts'
import { streams } from '../../sim/random.ts'

export const policy = { ...base, rpId: 'localhost', origin: 'http://localhost' }

export function actors(seed: number) {
  const random = streams(BigInt(seed))
  const next = () => toHex(random.entropy.bytes(31), { size: 32 })
  const keyA = next()
  const keyH = next()
  const a = Account.fromHeadlessWebAuthn(keyA, policy)
  const h = Account.fromHeadlessWebAuthn(keyH, policy)
  const c = Account.fromSecp256k1(next())
  const keyB = next()
  const b = Account.fromHeadlessWebAuthn(keyB, { ...policy, access: a })
  const owners = { a: a.address, h: h.address, c: c.address }
  const grant = { b: b.accessKeyAddress, token: policy.token, capUnits: 10n }
  const publicA = PublicKey.toHex(P256.getPublicKey({ privateKey: keyA }), { includePrefix: false })
  return { a, h, c, b, owners, grant, random, publicA, keyA, keyH, keyB }
}

// Only the chain is scripted. Transactions, configurable owner digests, signer envelopes,
// service budgets and SQL outbox all use the production components.
export class History {
  timestamp = 1800000000
  block = 7n
  nonce = 0
  config: AccountConfig.Config | null = null
  activeDailyKey = false
  revoked = false
  original: Record<string, unknown> | undefined
  grant: LimitedKey | undefined
  remaining = 10n
  expiry = 0n
  replacementBlock = 0n
  replacementTime = 0
  issued: Hex | undefined
  sends: Hex[] = []
  receipt: Record<string, unknown> | null = null
  failSend = false
  readonly clock = { now: () => this.timestamp * 1000 }
  readonly client = {
    chain: { id: chainId, testnet: true },
    getChainId: async () => chainId,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => ({
      number: blockNumber ?? this.block,
      transactions:
        this.receipt?.blockNumber === (blockNumber ?? this.block)
          ? [this.receipt.transactionHash]
          : [],
      hash: toHex(blockNumber ?? this.block, { size: 32 }),
      timestamp: BigInt(
        blockNumber === this.replacementBlock ? this.replacementTime : this.timestamp,
      ),
    }),
    getTransaction: async () => this.original,
    getTransactionCount: async () => this.nonce,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (!this.receipt) throw new TransactionReceiptNotFoundError({ hash })

      return this.receipt
    },
    request: async ({ method, params }: { method: string; params: Hex[] }) => {
      if (method === 'eth_chainId') return toHex(chainId)

      if (method === 'eth_getTransactionByHash') return null

      assert.equal(method, 'eth_sendRawTransaction')
      this.sends.push(params[0]!)

      if (this.failSend) throw Error('lost response')

      const { keccak256 } = await import('viem')
      return keccak256(params[0]!)
    },
    getLogs: async ({ event, fromBlock }: { event: { name: string }; fromBlock: bigint }) =>
      this.issued && fromBlock <= this.replacementBlock && event.name === 'KeyAuthorized'
        ? [{ args: { publicKey: this.grant!.b }, transactionHash: this.issued }]
        : [],
    readContract: async ({ functionName: name, args }: { functionName: string; args: Hex[] }) => {
      if (name === 'getConfigCommitment')
        return this.config ? AccountConfig.getCommitment(this.config) : zeroHash

      if (name === 'isAdminKey') return !this.config && args[0] === args[1]

      if (name === 'isTIP20') return true

      if (name === 'decimals') return 6

      if (name === 'currency') return 'USD'

      if (name === 'getRemainingLimitWithPeriod') return [this.remaining, 0n]

      if (name === 'getKey' && args[0] === args[1]) {
        return { keyId: this.activeDailyKey ? args[0] : zeroAddress, isRevoked: false, expiry: 0n }
      }

      if (name === 'getKey')
        return {
          keyId: this.grant!.b,
          signatureType: 2,
          enforceLimits: true,
          isRevoked: this.revoked,
          expiry: this.expiry,
        }

      if (name === 'getAllowedCalls')
        return [
          true,
          [
            {
              target: this.grant!.token,
              selectorRules: [{ selector: Selectors.tip20.transfer, recipients: [] }],
            },
          ],
        ]

      if (name === 'verifyKeychainAdmin') return false

      if (name === 'verifyKeychain') return true

      assert.equal(name, 'verifyConfigurableAccount')
      const [account, payload, encoded] = args
      const sig = SignatureEnvelope.from(encoded!)
      assert.ok(sig.type === 'configurable' && this.config && account && payload)
      const digest = AccountConfig.getSignPayload({ account, config: this.config, payload })
      const weight = sig.signatures.reduce((sum, signature) => {
        const owner = SignatureEnvelope.extractAddress({ signature, payload: digest })
        assert.ok(SignatureEnvelope.verify(signature, { address: owner, payload: digest }))
        return (
          sum +
          (this.config!.owners.find((o) => o.owner.toLowerCase() === owner.toLowerCase())?.weight ??
            0)
        )
      }, 0)
      return weight >= this.config.threshold
    },
  } as unknown as Client
}
