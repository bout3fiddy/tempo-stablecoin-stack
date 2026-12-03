import { system } from '../../shared/runtime/index.ts'
import assert from 'node:assert/strict'
import { TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, toHex, type Address, type Hex } from 'viem'
import type { LapseProof, LapseTerms } from '../../chain/recovery/lapse.ts'
import {
  recoveryStore,
  type IntentScope,
  type IntentTerms,
  type RecoveryAuthority,
  type RecoveryIamConnection,
  type RecoveryStore,
  type VerifiedTerms,
} from '../../server/recovery-store/index.ts'

// The gate's database lane exports only its disposable ledger URL. Use the sibling test database
// it provisions, never the ledger. Production has no such fallback. Never print either URL.
export function fixtureUrl() {
  const supplied = process.env.RECOVERY_DATABASE_URL
  const url = URL.parse(supplied ?? process.env.DATABASE_URL ?? '')
  assert.ok(url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.ok(url.pathname === (supplied ? '/demousd_recovery' : '/demousd_test'))
  assert.ok(!url.search && !url.hash)
  url.pathname = '/demousd_recovery'
  return url.href
}

export function deferred() {
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { done, release }
}

export function world() {
  const namespace = system.entropy.uuid()
  const wallet = `0x${keccak256(toHex(namespace)).slice(-40)}` as Address
  const config = keccak256(toHex('enrolled config'))
  const blocks = [keccak256(toHex('orphan')), keccak256(toHex('canonical'))] as const
  const clock = { ms: 1_800_000_000_000 }
  const state = {
    generation: 1n,
    canVerify: true,
    config,
    deliveries: 0,
    evidence: true,
    evidenceReads: 0,
    receiptId: '',
    token: undefined as Hex | undefined,
    mailFault: false,
    sendFault: false,
    broadcasts: [] as Hex[],
    head: 19n,
    receipt: false,
    canonical: blocks[1] as Hex,
    key: '0x33' as Hex,
    chainId: 42431,
    verifications: 0,

    // What the chain proves about a packet's absence; null while not final or not past its window.
    lapse: null as LapseProof | null,
    lapseReads: [] as LapseTerms[],
  }
  const materials = new Map<Hex, VerifiedTerms>()
  const envelopes = new Map<Hex, VerifiedTerms>()
  const decode = (map: Map<Hex, VerifiedTerms>, bytes: Hex) => {
    const terms = map.get(bytes)
    assert.ok(terms, 'unrecognized fixture packet')
    return terms
  }
  const authority: RecoveryAuthority = {
    currentGeneration: () => state.generation,
    async verifyEnrollment() {
      state.verifications++
      assert.ok(state.canVerify, 'verification refused')
      return { wallet, holder: '0x11', cosigner: '0x22', config, inbox: 'test@example.invalid' }
    },
    async currentConfig() {
      return state.config
    },
    verifyMaterial: (bytes) => decode(materials, bytes),
    verifyEnvelope: (bytes) => decode(envelopes, bytes),
    async deliver(notice) {
      state.deliveries++
      state.token = notice.vetoToken

      if (state.mailFault) throw new Error('lost delivery reply')
    },

    // Authenticated provider evidence arrives independently of the send reply.
    async delivered(notice) {
      state.evidenceReads++
      assert.equal(notice.inbox, 'test@example.invalid')
      return state.evidence
        ? { intentId: notice.id, deliveryId: state.receiptId || notice.id }
        : null
    },
    async broadcast(bytes) {
      state.broadcasts.push(bytes)

      if (state.sendFault) throw new Error('lost broadcast reply')

      return keccak256(bytes)
    },
    async receipt(transactionHash) {
      return state.receipt
        ? { transactionHash, status: 'success', number: 20n, blockHash: blocks[1] }
        : null
    },
    async finalizedHeight() {
      return { number: state.head, chainId: state.chainId }
    },
    async blockHash(height) {
      assert.equal(height, 20n)
      return state.canonical
    },
    async lapse(terms) {
      state.lapseReads.push(terms)
      return state.lapse
    },
    async installedKey(account, _, blockHash) {
      assert.ok(blockHash === blocks[1])
      return { wallet: account, replacement: state.key }
    },
  }
  let sequence = 0

  function packet(epoch = 1, earliestMs = clock.ms) {
    const id = system.entropy.uuid()
    const material = toHex(`${namespace}:material:${++sequence}`)

    // A real (unsigned) envelope: lapse reads its lane, nonce and window from the bytes.
    const bytes = TxEnvelopeTempo.serialize(
      TxEnvelopeTempo.from({
        chainId: 42431,
        calls: [{ to: wallet, data: toHex(`${namespace}:envelope:${sequence}`) }],
        nonce: BigInt(sequence),
        validBefore: Math.ceil((clock.ms + 100) / 1000),
        gas: 21000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
      }),
    ) as Hex
    const scope: IntentScope = { wallet, id, epoch, digest: keccak256(material) }
    const terms: IntentTerms = {
      ...scope,
      material,
      replacement: '0x33',
      earliestMs,
      expiresMs: clock.ms + 100,
    }
    const verified = { ...terms, config, chainId: 42431 }
    materials.set(material, verified)
    envelopes.set(bytes, verified)
    return { scope, terms, bytes }
  }

  const workers = new Set<RecoveryStore>()

  function worker(scheduler = system.scheduler, database?: RecoveryIamConnection) {
    const target = database ? { database } : { connectionString: fixtureUrl() }
    const instance = recoveryStore(
      { ...target, generation: state.generation, chainId: 42431, waitMs: 10 },
      authority,
      { entropy: system.entropy, scheduler },
      () => clock.ms,
    )
    workers.add(instance)
    return instance
  }

  async function stop(instance: RecoveryStore) {
    assert.ok(workers.delete(instance))
    await instance.close()
  }

  async function close() {
    await Promise.all([...workers].map(stop))
  }

  return { authority, worker, stop, close, state, clock, wallet, config, blocks, packet }
}
