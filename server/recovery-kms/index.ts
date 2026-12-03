import { Secp256k1, Signature } from 'ox'
import { isAddress, isAddressEqual, serializeSignature, toHex, zeroAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { awsJson } from '../pool-funding/aws.ts'
import { floatAddress as addressFromKmsSpki } from '../pool-funding/terms.ts'
import { kmsTransport, type RecoveryKmsRuntime } from './transport.ts'

const algorithm = 'ECDSA_SHA_256'
const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const keyArnPrefix = /^arn:aws:kms:([a-z]{2}(?:-[a-z]+)+-\d):\d{12}:key\//
const keyId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const signerQueueMax = 16

type Pins = Readonly<{ region: string; keyArn: string; expectedSigner: Address }>

function requireKms(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function validatePins({ region, keyArn, expectedSigner }: Pins) {
  const arnMessage = 'Expected an immutable recovery key ARN in the pinned region'
  requireKms(typeof keyArn === 'string', arnMessage)
  requireKms(keyArn.length <= 160, arnMessage)
  const prefix = keyArn.match(keyArnPrefix)
  requireKms(prefix !== null, arnMessage)
  requireKms(prefix[1] === region, arnMessage)
  requireKms(keyId.test(keyArn.slice(prefix[0].length)), arnMessage)
  requireKms(isAddress(expectedSigner), 'Expected a public recovery signer address')
  requireKms(expectedSigner !== zeroAddress, 'Expected a public recovery signer address')
}

function base64(value: unknown, minBytes: number, maxBytes: number) {
  requireKms(minBytes > 0, 'Invalid KMS encoding bounds')
  requireKms(maxBytes >= minBytes, 'Invalid KMS encoding bounds')
  requireKms(typeof value === 'string', 'Invalid KMS encoding')
  requireKms(value.length <= Math.ceil(maxBytes / 3) * 4, 'Invalid KMS encoding')
  const bytes = Buffer.from(value, 'base64')
  requireKms(bytes.length >= minBytes, 'Invalid KMS encoding')
  requireKms(bytes.length <= maxBytes, 'Invalid KMS encoding')
  requireKms(bytes.toString('base64') === value, 'Invalid KMS encoding')
  return bytes
}

function recoveredSignature(digest: Hex, der: Uint8Array, signer: Address): Hex {
  requireKms(/^0x[\da-fA-F]{64}$/.test(digest), 'Expected only a 32-byte recovery digest')
  requireKms(der.length >= 8, 'Invalid ECDSA DER length')
  const signature = Signature.fromDerBytes(der)
  const r = BigInt(signature.r)
  const s = BigInt(signature.s)
  requireKms(r > 0n, 'Invalid ECDSA scalars')
  requireKms(r < order, 'Invalid ECDSA scalars')
  requireKms(s > 0n, 'Invalid ECDSA scalars')
  requireKms(s < order, 'Invalid ECDSA scalars')

  const low = toHex(s > order / 2n ? order - s : s, { size: 32 })

  for (const yParity of [0, 1] as const) {
    const candidate = { r: signature.r, s: low, yParity }
    const address = Secp256k1.recoverAddress({ payload: digest, signature: candidate })

    if (isAddressEqual(address, signer)) return serializeSignature(candidate)
  }

  throw new Error('Unexpected recovery signer')
}

function verifyKeyMetadata(
  key: Record<string, unknown>,
  keyArn: string,
  expectedSigner: Address,
) {
  requireKms(key.KeyId === keyArn, 'Key mismatch')
  requireKms(key.KeySpec === 'ECC_SECG_P256K1', 'Key mismatch')
  requireKms(key.KeyUsage === 'SIGN_VERIFY', 'Key mismatch')
  requireKms(Array.isArray(key.SigningAlgorithms), 'Key mismatch')
  requireKms(key.SigningAlgorithms.includes(algorithm), 'Key mismatch')
  const address = addressFromKmsSpki(base64(key.PublicKey, 88, 88))
  requireKms(isAddressEqual(address, expectedSigner), 'Key mismatch')
}

function createFifoQueue(limit: number) {
  requireKms(Number.isSafeInteger(limit), 'Invalid queue limit')
  requireKms(limit > 0, 'Invalid queue limit')
  let active = false
  const waiters: (() => void)[] = []

  async function acquire() {
    if (!active) {
      active = true
      return
    }

    requireKms(waiters.length < limit, 'Recovery signer busy')
    await new Promise<void>((resolve) => {
      waiters.push(resolve)
    })
  }

  function release() {
    requireKms(active, 'Recovery signer queue underflow')
    const next = waiters.shift()

    if (next) {
      next()
    } else {
      active = false
    }
  }

  return { acquire, release }
}

/**
 * Internal wallet recovery capability. Supply deployment pins and a role limited to this key.
 * The caller verifies recovery policy and computes the canonical payload before calling signDigest.
 * Never expose this method to a network caller or attach it to a general-purpose wallet account.
 */
export async function createRecoveryKmsSigner(
  { region, keyArn, expectedSigner }: Pins,
  runtime: RecoveryKmsRuntime,
) {
  validatePins({ region, keyArn, expectedSigner })
  const deps = kmsTransport(region, runtime)

  try {
    const key = await awsJson(deps, 'kms', 'TrentService.GetPublicKey', { KeyId: keyArn })
    verifyKeyMetadata(key, keyArn, expectedSigner)
  } catch {

    // Neither transport errors nor decoder diagnostics are safe to log verbatim.
    throw new Error('Unable to verify the pinned recovery KMS key')
  }

  const queue = createFifoQueue(signerQueueMax)
  return Object.freeze({
    async signDigest(digest: Hex): Promise<Hex> {
      requireKms(arguments.length === 1, 'Expected only a 32-byte recovery digest')
      requireKms(typeof digest === 'string', 'Expected only a 32-byte recovery digest')
      requireKms(/^0x[\da-fA-F]{64}$/.test(digest), 'Expected only a 32-byte recovery digest')

      await queue.acquire()

      try {
        const reply = await awsJson(deps, 'kms', 'TrentService.Sign', {
          KeyId: keyArn,
          MessageType: 'DIGEST',
          SigningAlgorithm: algorithm,
          Message: Buffer.from(digest.slice(2), 'hex').toString('base64'),
        })
        requireKms(reply.KeyId === keyArn, 'Unexpected KMS signature metadata')
        requireKms(reply.SigningAlgorithm === algorithm, 'Unexpected KMS signature metadata')
        return recoveredSignature(digest, base64(reply.Signature, 8, 72), expectedSigner)
      } catch {
        throw new Error('Recovery KMS signing failed')
      } finally {
        queue.release()
      }
    },
  })
}
