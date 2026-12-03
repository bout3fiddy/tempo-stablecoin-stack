// Replay: node --import tsx --test integration/recovery-kms/signer.test.ts
// Exercise the real SigV4 JSON client, KMS adapter and viem consumer. Replace only HTTPS/time
// and credential lookup. Public recovery vectors need no private key or recorded KMS signature.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { Signature } from 'ox'
import {
  hashMessage,
  isAddressEqual,
  parseSignature,
  recoverAddress,
  recoverPublicKey,
  serializeSignature,
  toHex,
  zeroAddress,
  type Hex,
} from 'viem'
import { createRecoveryKmsSigner } from '../../server/recovery-kms/index.ts'

const region = 'eu-north-1'
const keyArn = `arn:aws:kms:${region}:111122223333:key/00000000-0000-4000-8000-000000000001`
const hash = hashMessage('demoUSD/wallet-recovery/deterministic-integration/v1')
const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const algorithm = 'ECDSA_SHA_256'
const r = toHex(1, { size: 32 })

function der(s: bigint) {
  return Buffer.from(Signature.toDerBytes({ r, s: toHex(s, { size: 32 }) })).toString('base64')
}

async function world(yParity: 0 | 1, low: bigint) {
  const signature = serializeSignature({ r, s: toHex(low, { size: 32 }), yParity })
  const expectedSigner = await recoverAddress({ hash, signature })
  const point = await recoverPublicKey({ hash, signature })
  const prefix = '3056301006072a8648ce3d020106052b8104000a034200'
  const spki = Buffer.from(prefix + point.slice(2), 'hex')
  const pins = { region, keyArn, expectedSigner }
  const replies = {
    status: 200,
    key: {
      KeyId: keyArn,
      KeySpec: 'ECC_SECG_P256K1',
      KeyUsage: 'SIGN_VERIFY',
      SigningAlgorithms: [algorithm],
      PublicKey: spki.toString('base64'),
    },
    sign: { KeyId: keyArn, SigningAlgorithm: algorithm, Signature: der(low) },
  }
  const calls = { key: 0, sign: 0 }
  const deadline = new AbortController().signal

  async function fetch(url: string, init: RequestInit) {
    assert.equal(url, `https://kms.${region}.amazonaws.com/`)
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal === deadline)
    const headers = new Headers(init.headers)
    assert.equal(headers.get('x-amz-date'), '20240101T000000Z')
    assert.ok(headers.get('authorization')?.includes(`/${region}/kms/aws4_request`))
    assert.equal(headers.get('x-amz-security-token'), 'fixture-role')
    const payload = JSON.parse(String(init.body))

    if (headers.get('x-amz-target') === 'TrentService.GetPublicKey') {
      assert.deepEqual(payload, { KeyId: keyArn })
      calls.key++
      return Response.json(replies.key)
    }

    assert.equal(headers.get('x-amz-target'), 'TrentService.Sign')
    assert.deepEqual(payload, {
      KeyId: keyArn,
      MessageType: 'DIGEST',
      Message: Buffer.from(hash.slice(2), 'hex').toString('base64'),
      SigningAlgorithm: algorithm,
    })
    calls.sign++
    return Response.json(replies.sign, { status: replies.status })
  }

  const runtime = {
    fetch,
    clock: { now: () => Date.UTC(2024, 0, 1) },
    scheduler: {
      timeout(ms: number) {
        assert.equal(ms, 10_000)
        return deadline
      },
    },
    credentials: async () => ({
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture',
      sessionToken: 'fixture-role',
      expiresAt: null,
    }),
  }
  return { pins, runtime, replies, calls }
}

async function rejectUnboundKeys(low: bigint) {
  const { pins, runtime, replies, calls } = await world(0, low)

  for (const overrides of [
    { keyArn: 'alias/recovery' },
    { keyArn: keyArn + '0' },
    { region: 'us-east-1' },
    { expectedSigner: zeroAddress },
  ]) {
    await assert.rejects(createRecoveryKmsSigner({ ...pins, ...overrides }, runtime), /Expected/)
  }

  assert.equal(calls.key, 0)
  const key = replies.key

  for (const overrides of [
    { KeyId: 'another key' },
    { KeySpec: 'ECC_NIST_P256' },
    { KeyUsage: 'ENCRYPT_DECRYPT' },
    { SigningAlgorithms: [] },
    { PublicKey: key.PublicKey.slice(4) },
  ]) {
    replies.key = { ...key, ...overrides }
    await assert.rejects(createRecoveryKmsSigner(pins, runtime), /verify the pinned/)
  }

  replies.key = key
  const other = await world(1, low)
  await assert.rejects(createRecoveryKmsSigner(other.pins, runtime), /verify the pinned/)
  assert.deepEqual(calls, { key: 6, sign: 0 })
}

async function checkSigning(parity: 0 | 1, low: bigint) {
  const { pins, runtime, replies, calls } = await world(parity, low)
  const { expectedSigner } = pins
  const signer = await createRecoveryKmsSigner(pins, runtime)
  pins.keyArn = 'changed after binding'
  pins.region = 'us-east-1'
  pins.expectedSigner = zeroAddress

  for (const digest of ['0x', hash.slice(0, -2), hash + '00', hash.slice(0, -1) + 'g']) {
    await assert.rejects(signer.signDigest(digest as Hex), /32-byte/)
  }

  await assert.rejects(Reflect.apply(signer.signDigest, signer, [hash, keyArn]), /32-byte/)
  assert.equal(calls.sign, 0)
  const good = replies.sign

  for (const fault of [
    { KeyId: 'another key' },
    { SigningAlgorithm: 'ECDSA_SHA_384' },
    { Signature: der(low === 3n ? 2n : 3n) },
    { Signature: Buffer.alloc(8).toString('base64') },
    { extra: 'x'.repeat(4096) },
  ]) {
    replies.sign = { ...good, ...fault }
    await assert.rejects(signer.signDigest(hash), /Recovery KMS signing failed/)
  }

  replies.sign = good
  replies.status = 403
  await assert.rejects(signer.signDigest(hash), /Recovery KMS signing failed/)
  replies.status = 200

  for (const s of [low, order - low]) {
    replies.sign = { ...good, Signature: der(s) }
    const [first, second] = await Promise.all([signer.signDigest(hash), signer.signDigest(hash)])

    for (const signed of [first, second]) {
      const decoded = parseSignature(signed)
      assert.ok(decoded.yParity === parity && BigInt(decoded.s) === low)
      assert.ok(isAddressEqual(await recoverAddress({ hash, signature: signed }), expectedSigner))
    }
  }

  assert.deepEqual(calls, { key: 1, sign: 10 })
}

test('concurrent signDigest calls serialize FIFO and reject only past the queue bound', async () => {
  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 1n, max: 16n }), async (low) => {
      const { pins, runtime, replies } = await world(0, low)
      const orderLog: number[] = []
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let inFlight = 0
      let maxConcurrent = 0
      const baseFetch = runtime.fetch
      const gatedRuntime = {
        ...runtime,
        async fetch(url: string, init: RequestInit) {
          const target = new Headers(init.headers).get('x-amz-target')

          if (target !== 'TrentService.Sign') return baseFetch(url, init)

          inFlight++
          maxConcurrent = Math.max(maxConcurrent, inFlight)
          const seq = orderLog.length + 1
          orderLog.push(seq)

          try {
            if (seq === 1) await firstGate

            return await baseFetch(url, init)
          } finally {
            inFlight--
          }
        },
      }
      const signer = await createRecoveryKmsSigner(pins, gatedRuntime)
      replies.sign = { ...replies.sign, Signature: der(low) }
      const queued = Array.from({ length: 17 }, () => signer.signDigest(hash))
      await assert.rejects(signer.signDigest(hash), /busy/)
      releaseFirst()
      const results = await Promise.all(queued)
      assert.equal(results.length, 17)
      assert.equal(maxConcurrent, 1)
      assert.deepEqual(
        orderLog,
        Array.from({ length: 17 }, (_, i) => i + 1),
      )
    }),
    { seed: 0xc052, numRuns: 3, examples: [[3n]] },
  )
})

test('only a bound key signs; DER twins recover it with canonical low-s after faults', async () => {
  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 1n, max: order / 2n }), async (low) => {
      await rejectUnboundKeys(low)

      for (const parity of [0, 1] as const) await checkSigning(parity, low)
    }),
    { seed: 0xc051, numRuns: 8, examples: [[1n], [2n], [order / 2n]] },
  )
})
