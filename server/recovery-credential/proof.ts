import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import {
  cose,
  decodeAttestationObject,
  decodeCredentialPublicKey,
  isoCBOR,
} from '@simplewebauthn/server/helpers'
import {
  recoveryProofLimitBytes,
  type RecoveryKey,
} from '../../shared/protocol/recovery-credential.ts'
import {
  distinct,
  recoveryKey,
  requireProof,
  validId,
  type RecoveryOperation,
} from './operation.ts'

type Expectations = {
  expectedChallenge: string
  expectedOrigin: string
  expectedRPID: string
}

function readProof(text: string) {
  requireProof(typeof text === 'string')
  requireProof(text.length <= recoveryProofLimitBytes)
  requireProof(Buffer.byteLength(text) <= recoveryProofLimitBytes)
  const proof = JSON.parse(text)
  requireProof(validId(proof.id))
  requireProof(proof.rawId === proof.id)
  requireProof(proof.type === 'public-key')
  const clientData = proof.response.clientDataJSON
  requireProof(typeof clientData === 'string')
  requireProof(/^[\w-]{1,4096}$/.test(clientData))
  const bytes = Buffer.from(clientData, 'base64url')
  requireProof(bytes.toString('base64url') === clientData)
  const client = JSON.parse(bytes.toString('utf8'))
  requireProof(client.crossOrigin === undefined || client.crossOrigin === false)
  requireProof(client.topOrigin === undefined)
  return proof
}

function encodeCose(key: RecoveryKey) {
  const xy = Buffer.from(key.publicKey.slice(2), 'hex')
  return isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, xy.subarray(0, 32)],
      [-3, xy.subarray(32)],
    ]),
  )
}

async function register(
  response: RegistrationResponseJSON,
  expected: Expectations,
  op: RecoveryOperation,
) {

  // No certificate chains or metadata lookups are needed to register an unattested key.
  const encoded = response.response.attestationObject
  requireProof(typeof encoded === 'string')
  requireProof(/^[\w-]{1,8192}$/.test(encoded))
  const object = decodeAttestationObject(Buffer.from(encoded, 'base64url'))
  requireProof(object.get('fmt') === 'none')
  const result = await verifyRegistrationResponse({
    response,
    ...expected,
    supportedAlgorithmIDs: [-7],
    requireUserVerification: true,
  })
  requireProof(result.verified)
  requireProof(result.registrationInfo.userVerified)
  const { credential } = result.registrationInfo
  requireProof(credential.id === response.id)
  const point = decodeCredentialPublicKey(credential.publicKey)
  requireProof(cose.isCOSEPublicKeyEC2(point))
  requireProof(point.get(3) === -7)
  requireProof(point.get(-1) === 1)
  const x = point.get(-2)
  const y = point.get(-3)
  requireProof(x instanceof Uint8Array)
  requireProof(x.length === 32)
  requireProof(y instanceof Uint8Array)
  requireProof(y.length === 32)
  const xy = Buffer.concat([x, y]).toString('hex')
  const key = recoveryKey(credential.id, `0x${xy}`, expected.expectedRPID, credential.counter)

  for (const other of [op.keys.A, op.keys.H, op.keys.B]) {
    requireProof(!other || distinct(key, other))
  }

  return key
}

export async function verifyCredential(
  text: string,
  expected: Expectations,
  op: RecoveryOperation,
) {
  const response = readProof(text)

  // The backup key may live on any authenticator, synced or not: neither the browser's attachment
  // report nor the single-device flag is required. What keeps it apart from the wallet's other
  // keys is the exclusion list at registration and the distinct-key check below.
  if (op.kind === 'register') return register(response, expected, op)

  const key = op.keys[op.role]
  requireProof(key)
  requireProof(response.id === key.id)
  const result = await verifyAuthenticationResponse({
    response: response as AuthenticationResponseJSON,
    ...expected,
    requireUserVerification: true,
    credential: { id: key.id, publicKey: encodeCose(key), counter: key.counter },
  })
  const info = result.authenticationInfo
  requireProof(result.verified)
  requireProof(info.userVerified)
  requireProof(info.credentialID === key.id)
  return { ...key, counter: info.newCounter }
}
