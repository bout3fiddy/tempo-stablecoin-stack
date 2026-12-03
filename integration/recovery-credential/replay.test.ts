import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { PublicKey } from 'ox'
import { Authenticator } from 'ox/webauthn'
import { authenticator, type Authenticator as SimKey } from '../../sim/domain/authenticator.ts'
import { streams } from '../../sim/random.ts'
import { system } from '../../shared/runtime/index.ts'
import {
  InvalidRecoveryProof,
  recoveryKey,
  type RecoveryOperation,
} from '../../server/recovery-credential/index.ts'
import { recoveryTimeoutMs } from '../../shared/protocol/recovery-credential.ts'
import { service } from './site.ts'

const origin = 'http://localhost:3000'
const headers = new Headers({ Host: 'localhost:3000', Origin: origin })

function registration(key: SimKey, challenge: string, flag: number) {
  const credential = {
    id: Buffer.from(key.id, 'base64url'),
    publicKey: PublicKey.fromHex(key.publicKey),
  }
  const authData = Authenticator.getAuthenticatorData({ rpId: 'localhost', credential, flag })
  const object = Authenticator.getAttestationObject({ authData })
  const clientData = JSON.stringify({ type: 'webauthn.create', challenge, origin })
  return JSON.stringify({
    type: 'public-key',
    id: key.id,
    rawId: key.id,
    authenticatorAttachment: 'cross-platform',
    clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(clientData).toString('base64url'),
      attestationObject: Buffer.from(object.slice(2), 'hex').toString('base64url'),
    },
  })
}

// Exercise the same verifier with the project's seeded authenticator, including the key material
// not observable through a browser. One-use state, entropy, clock and delivery order are local.
async function replay(seed: number) {
  const random = streams(BigInt(seed))
  const a = authenticator(random.workload)
  const h = authenticator(random.workload)
  const A = recoveryKey(a.id, a.publicKey, 'localhost', 0)
  const base = {
    operationId: 'setup',
    intent: 'add-backup',
    configCommitment: `0x${'aa'.repeat(32)}`,
    wallet: A.address,
    keys: { A, H: null, B: null },
    kind: 'register',
    role: 'H',
  } as const
  const api = service(origin, { ...system.entropy, bytes: (n) => random.entropy.bytes(n) })
  let step = 0

  // Equal ID, equal coordinates under another ID, missing UV, off-curve point. A backup key may
  // be a synced passkey, so backup eligibility (0x4d) is accepted below, not refused here.

  for (const [candidate, flag] of [
    [{ ...h, id: a.id }, 0x45],
    [{ ...h, publicKey: a.publicKey }, 0x45],
    [h, 0x41],
    [{ ...h, publicKey: `0x${'00'.repeat(64)}` as const }, 0x45],
  ] as const) {
    const op = { ...base, replayContext: String(++step) }
    const { options } = await api.begin(headers, op)
    const json = registration(candidate, options.challenge, flag)
    await assert.rejects(api.finish(headers, op, json), InvalidRecoveryProof)
  }

  const op = { ...base, replayContext: String(++step) }
  const { options } = await api.begin(headers, op)
  const birth = await api.finish(headers, op, registration(h, options.challenge, seed % 2 ? 0x45 : 0x4d))
  assert.equal(birth.kind, 'registered')
  assert.equal(birth.credential.address, h.wallet)
  const keys = { ...base.keys, H: birth.credential }
  const elapsed = [recoveryTimeoutMs - 1, recoveryTimeoutMs, recoveryTimeoutMs + 1]

  for (const flags of [0x01, 0x0d, 0x05, 0x05]) {
    const prove: RecoveryOperation = {
      ...base,
      keys,
      kind: 'possess',
      replayContext: String(++step),
    }
    const req = await api.begin(headers, prove)
    const proof = h.assert(req.options.challenge, { flags, origin, counter: step })
    const json = JSON.stringify({ ...proof, authenticatorAttachment: 'cross-platform' })
    const delay = random.scheduling.pick(elapsed)
    api.advanceDuringVerification(delay)
    const results = await Promise.allSettled([
      api.finish(headers, prove, json),
      api.finish(headers, prove, json),
    ])
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      Number((flags & 4) !== 0 && delay < recoveryTimeoutMs),
    )

    for (const result of results) {
      if (result.status === 'rejected') assert.ok(result.reason instanceof InvalidRecoveryProof)
      else {
        assert.equal(result.value.kind, 'possession-verified')
        assert.equal(result.value.credential.counter, step)
        keys.H = result.value.credential
      }
    }
  }
}

test('seeded local recovery registrations, signed assertions and expiry races', async () => {
  await fc.assert(fc.asyncProperty(fc.nat(), replay), {
    seed: Number(process.env.RECOVERY_TEST_SEED ?? 42231),
    numRuns: 6,
    endOnFailure: true,
  })
})
