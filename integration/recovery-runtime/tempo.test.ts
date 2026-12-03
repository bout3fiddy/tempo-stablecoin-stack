import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { PublicKey, Secp256k1, Signature } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { encodeAbiParameters, toFunctionSelector, toHex, zeroHash, type Hex } from 'viem'
import { Account } from 'viem/tempo'
import { kmsApproval, recoveryApproval } from '../../chain/recovery/approvals.ts'
import { prepareReplacement } from '../../chain/recovery/plan.ts'
import { pinnedKms, replacementSigner, type SigningClaim } from '../../server/recovery-runtime/signing.ts'
import { verifySponsored } from '../../server/recovery-runtime/envelope.ts'
import type { PrivateTransport } from '../../server/recovery-runtime/transport.ts'

const site = { origin: 'https://demousd.example', rpId: 'demousd.example' }
const seconds = 1_800_000_000
const sec = (n: number) => toHex(n, { size: 32 })
const token = '0x20c0000000000000000000000000000000000001'
const keyArn = 'arn:aws:kms:eu-north-1:111122223333:key/00000000-0000-4000-8000-000000000001'

async function world() {

  // Public deterministic disposable keys only. No network or credentials are used.
  const h = Account.fromHeadlessWebAuthn(sec(2), site)
  const owners = {
    a: Account.fromHeadlessWebAuthn(sec(1), site).address,
    h: h.address,
    c: Account.fromSecp256k1(sec(3)).address,
  }
  const grant = {
    b: Account.fromHeadlessWebAuthn(sec(4), site).address,
    token: token as Hex,
    capUnits: 100n,
  }
  const window = { validAfter: seconds, validBefore: seconds + 120 }
  const fee = {
    feeToken: token as Hex,
    nonce: 1n,
    gas: 200000n,
    maxPriorityFeePerGas: 1n,
    maxFeePerGas: 100n,
  }
  const plan = prepareReplacement(owners, grant, window, fee)
  const claim: SigningClaim = {
    owners,
    grant,
    window,
    fee,
    generation: 9n,
    digest: plan.digest,
    h: await h.sign({ hash: plan.digest }),
  }
  const sec1 = PublicKey.toHex(Secp256k1.getPublicKey({ privateKey: sec(3) }))
  const state = { fault: '', signs: 0, nativeChecks: 0, fences: 0 }
  const calls = new Map(
    [
      ['getConfigCommitment(address)', AccountConfig.getCommitment(plan.currentConfig)],
      ['isAdminKey(address,address)', sec(0)],
      ['isTIP20(address)', sec(1)],
      ['decimals()', sec(6)],
      ['paused()', sec(0)],
      ['currency()', encodeAbiParameters([{ type: 'string' }], ['USD'])],
      ['verifyConfigurableAccount(address,bytes32,bytes)', sec(1)],
    ].map(([abi, result]) => [toFunctionSelector(abi!), result]),
  )
  const io: PrivateTransport = {
    clock: { now: () => seconds * 1000, monotonic: () => 0 },
    scheduler: { timeout: () => new AbortController().signal },
    async fetch(url, init) {
      const request = JSON.parse(String(init.body))

      if (url.startsWith('https://kms.')) {
        const target = new Headers(init.headers).get('x-amz-target')
        assert.equal(request.KeyId, keyArn)

        if (target === 'TrentService.GetPublicKey') {
          const spki = '3056301006072a8648ce3d020106052b8104000a034200' + sec1.slice(2)
          return Response.json({
            KeyId: keyArn,
            PublicKey: Buffer.from(spki, 'hex').toString('base64'),
            KeySpec: 'ECC_SECG_P256K1',
            KeyUsage: 'SIGN_VERIFY',
            SigningAlgorithms: ['ECDSA_SHA_256'],
          })
        }

        assert.equal(target, 'TrentService.Sign')
        assert.equal(request.MessageType, 'DIGEST')
        assert.equal(request.Message, Buffer.from(plan.digest.slice(2), 'hex').toString('base64'))
        state.signs++
        const signature = Secp256k1.sign({ privateKey: sec(3), payload: plan.digest })
        return Response.json({
          KeyId: keyArn,
          SigningAlgorithm: 'ECDSA_SHA_256',
          Signature: Buffer.from(Signature.toDerBytes(signature)).toString('base64'),
        })
      }

      const result = (value: unknown) =>
        Response.json({ jsonrpc: '2.0', id: request.id, result: value })
      const { method, params } = request

      if (method === 'eth_chainId') return result(toHex(state.fault === 'chain' ? 1 : 42431))

      if (method === 'eth_getBlockByNumber') {
        assert.ok(['finalized', '0x1005'].includes(params[0]))
        return result({
          number: '0x1005',
          timestamp: toHex(seconds - (state.fault === 'stale' ? 600 : 0)),
          hash: sec(33),
          transactions: [],
        })
      }

      assert.equal(params[1], '0x1005')

      if (method === 'eth_getTransactionCount')
        return result(state.fault === 'nonce' ? '0x2' : '0x1')

      assert.equal(method, 'eth_call')
      const selector = params[0].data.slice(0, 10)

      if (selector === toFunctionSelector('getKey(address,address)')) {
        const key = state.fault === 'active A' ? owners.a : toHex(0, { size: 20 })
        return result(
          encodeAbiParameters(
            [
              { type: 'uint8' },
              { type: 'address' },
              { type: 'uint64' },
              { type: 'bool' },
              { type: 'bool' },
            ],
            [2, key, 0n, false, false],
          ),
        )
      }

      const value = calls.get(selector)
      assert.notEqual(value, undefined, `unknown native selector ${selector}`)

      if (selector === toFunctionSelector('verifyConfigurableAccount(address,bytes32,bytes)')) {
        state.nativeChecks++

        if (state.fault === 'native') return result(sec(0))
      }

      return result(value)
    },
  }

  async function material() {
    if (state.fault === 'holder') return h.sign({ hash: zeroHash })

    if (['eligible', 'backed-up'].includes(state.fault)) {
      return Account.fromHeadlessWebAuthn(sec(2), {
        ...site,
        flag: state.fault === 'eligible' ? 0x0d : 0x1d,
      }).sign({ hash: plan.digest })
    }

    return claim.h
  }

  let holderSignature = claim.h
  const signer = await replacementSigner(
    io,
    async () => ({
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture',
      sessionToken: 'fixture',
      expiresAt: seconds * 1000 + 60000,
    }),
    { keyArn, sec1 },
    async () => {
      state.fences++
      return state.fault === 'rotate' && state.fences === 2 ? 10n : 9n
    },
    async (id, claimId) => {
      assert.equal(id, 'operation')
      assert.equal(claimId, 'claimed-row')
      return {
        ...claim,
        digest: state.fault === 'digest' ? zeroHash : claim.digest,
        h: holderSignature,
      }
    },
  )
  const sign = async () => {
    holderSignature = await material()
    return signer(
      {
        id: 'operation',
        claimId: 'claimed-row',
        generation: claim.generation,
        holderSignature,
        review: { digest: state.fault === 'digest' ? zeroHash : claim.digest },
      },
      new AbortController().signal,
    )
  }
  return { sign, plan, claim, state }
}

test('WebAuthn, KMS and sponsor bind exactly one native replacement', async () => {
  const { sign, plan, claim, state } = await world()

  const faults = [
    'chain',
    'stale',
    'nonce',
    'digest',
    'holder',
    'active A',
  ]

  for (const fault of [...faults, 'native', 'rotate']) {
    state.fault = fault
    state.fences = state.signs = 0
    await assert.rejects(sign(), /Unable to authorize/)
    assert.equal(state.signs, fault === 'native' || fault === 'rotate' ? 1 : 0, fault)
  }

  // A synced backup key (backup-eligible, backed up) is signed for like any other.
  for (const synced of ['eligible', 'backed-up']) {
    state.fault = synced
    state.fences = state.signs = 0
    await sign()
    assert.equal(state.signs, 1, synced)
  }

  state.fault = ''
  const c = kmsApproval(plan.digest, claim.owners.c, await sign())
  const signature = recoveryApproval(
    claim.owners,
    plan.currentConfig,
    plan.payload,
    { h: claim.h, c },
    site,
  )
  const feePayerSignature = Secp256k1.sign({
    privateKey: sec(5),
    payload: TxEnvelopeTempo.getFeePayerSignPayload(plan.transaction, { sender: claim.owners.a }),
  })
  const seal = (gas: bigint) =>
    TxEnvelopeTempo.serialize(
      { ...plan.transaction, gas },
      {
        signature,
        feePayerSignature,
      },
    ).toLowerCase() as Hex
  const bytes = seal(claim.fee.gas)
  const sponsor = Account.fromSecp256k1(sec(5)).address
  assert.equal(verifySponsored(claim, sponsor, bytes).digest, claim.digest)
  assert.throws(() => verifySponsored(claim, claim.owners.c, bytes))
  fc.assert(
    fc.property(
      fc.bigInt({ min: 1n, max: (1n << 64n) - 1n }).filter((gas) => gas !== claim.fee.gas),
      (gas) => {
        const changed = seal(gas)
        assert.throws(() => verifySponsored(claim, sponsor, changed))
      },
    ),
    { examples: [[claim.fee.gas + 1n]], seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 12 },
  )
})

test('pinnedKms serializes concurrent callers FIFO and honors AbortSignal while queued', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (extra) => {
      const cKey = sec(3)
      const cPub = PublicKey.toHex(Secp256k1.getPublicKey({ privateKey: cKey }))
      const spki = Buffer.from(
        '3056301006072a8648ce3d020106052b8104000a034200' + cPub.slice(2),
        'hex',
      )
      const keyArn =
        'arn:aws:kms:eu-north-1:111122223333:key/00000000-0000-4000-8000-000000000001'
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const signedOrder: Hex[] = []
      let active = 0
      let maxActive = 0
      const io: PrivateTransport = {
        clock: { now: () => 1_750_000_000_000, monotonic: () => 0 },
        scheduler: { timeout: () => new AbortController().signal },
        async fetch(_url, init) {
          const target = new Headers(init.headers).get('x-amz-target')

          if (target === 'TrentService.GetPublicKey') {
            return Response.json({
              KeyId: keyArn,
              KeySpec: 'ECC_SECG_P256K1',
              KeyUsage: 'SIGN_VERIFY',
              SigningAlgorithms: ['ECDSA_SHA_256'],
              PublicKey: spki.toString('base64'),
            })
          }

          active++
          maxActive = Math.max(maxActive, active)
          const body = JSON.parse(String(init.body)) as { Message: string }
          const digest = `0x${Buffer.from(body.Message, 'base64').toString('hex')}` as Hex
          signedOrder.push(digest)

          try {
            if (signedOrder.length === 1) await firstGate

            const sig = Secp256k1.sign({ payload: digest, privateKey: cKey })
            return Response.json({
              KeyId: keyArn,
              SigningAlgorithm: 'ECDSA_SHA_256',
              Signature: Buffer.from(Signature.toDerBytes(sig)).toString('base64'),
            })
          } finally {
            active--
          }
        },
      }
      const sign = await pinnedKms(
        io,
        async () => ({
          accessKeyId: 'fixture',
          secretAccessKey: 'fixture',
          sessionToken: 'fixture',
          expiresAt: 1_750_000_060_000,
        }),
        { keyArn, sec1: cPub },
      )
      const d1 = sec(11)
      const dCancelled = sec(12)
      const tail = Array.from({ length: extra }, (_, i) => sec(20 + i))
      const p1 = sign(d1, new AbortController().signal)
      const abortCancelled = new AbortController()
      const pCancelled = sign(dCancelled, abortCancelled.signal)
      const tailPromises = tail.map((d) => sign(d, new AbortController().signal))
      abortCancelled.abort(new Error('cancelled while queued'))
      await assert.rejects(pCancelled, /cancelled while queued/)
      releaseFirst()
      const results = await Promise.all([p1, ...tailPromises])
      assert.equal(results.length, 1 + extra)
      assert.equal(maxActive, 1)
      assert.deepEqual(signedOrder, [d1, ...tail])
    }),
    { seed: Number(process.env.REPLAY_SEED ?? 714), numRuns: 3, examples: [[1]] },
  )
})
