// Replay: RECOVERY_TEST_SEED=27 node --import tsx integration/recovery-bridge/purpose-contract.ts
// The j27 service and the separate fee-paying process must agree across the actual JSON boundary.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { AccountConfig } from 'ox/tempo'
import { zeroHash } from 'viem'
import { enrollment } from '../../chain/recovery/plan.ts'
import { authenticator } from '../../sim/domain/authenticator.ts'
import { Random } from '../../sim/random.ts'
import { system } from '../../shared/runtime/index.ts'
import { policy as base } from '../recovery-relay/world.ts'
import { deployment } from '../../sim/sponsored/world.ts'
import {
  recoveryCeremonies,
  recoveryKey,
  type PendingCeremony,
} from '../../server/recovery-credential/index.ts'
import { possessionOperation, verifiedUpdate } from '../../server/recovery-service/possession.ts'
import { makeReview } from '../../server/recovery-service/review.ts'
import type { Operation, Settings } from '../../server/recovery-service/model.ts'
import { authenticatePurpose } from '../../server/recovery-bridge/purpose.ts'
import { account, rpId, site } from '../../server/recovery-bridge/protocol.ts'

const seed = BigInt(process.env.RECOVERY_TEST_SEED ?? 27)
const random = new Random(seed)
const [a, h, b] = [authenticator(random), authenticator(random), authenticator(random)] as const
const policy = { ...base, rpId, origin: site, quoteSeconds: 60 }
const settings: Settings = {
  connectionString: 'postgresql://localhost/demousd_recovery',
  origin: site,
  generation: 1n,
  capUnits: 5n,
  recoveryPeriodSeconds: 20,
  token: policy.token,
  sponsor: deployment.sponsor,
  cosigner: account('0x' + '34'.repeat(20)),
  sessionPublicKey: generateKeyPairSync('ed25519').publicKey,
}
const key = (actor: typeof a) => recoveryKey(actor.id, actor.publicKey, rpId, 0)
const headers = new Headers({ host: rpId, origin: site })
const now = 1800000000000

for (const mode of ['upgrade', 'demo', 'legacy'] as const) {
  const replace = mode !== 'upgrade'
  const op: Operation = {
    id: '11111111-1111-4111-8111-111111111111',
    source: replace ? '22222222-2222-4222-8222-222222222222' : null,
    wallet: account(a.wallet),
    generation: '1',
    epoch: replace ? 1 : 0,
    inbox: 'holder@example.invalid',
    inbox_verified: true,
    keys: { A: key(a), H: key(h), B: replace ? key(b) : null },
    phase: 'prepare',
    expires_ms: String(now + 60000),
    review: null,
    possession: null,
    approval: null,
    final_bytes: null,
    tx_hash: null,
    config: replace
      ? AccountConfig.getCommitment(
          enrollment({ a: account(a.wallet), h: account(h.wallet), c: settings.cosigner }).config,
        )
      : zeroHash,
  }
  op.review = makeReview(
    op,
    mode === 'demo' ? { ...settings, vetoSeconds: 20 } : settings,
    {
      feeToken: settings.token,
      gas: policy.gasLimit,
      nonce: replace ? 1n : 0n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    },
    { policy, policyVersion: 'v1' },
    now,
  )
  const leadSeconds = mode === 'demo' ? 20 : mode === 'legacy' ? 86_400 + 900 : 0
  assert.equal(op.review.validAfter, Math.floor(now / 1000) + leadSeconds)
  assert.equal(op.review.vetoSeconds, replace ? (mode === 'demo' ? 20 : 86_400) : undefined)

  // The immutable JSON on disk for pre-deploy reviews lacks this field. Verify it verbatim
  // through both service possession and the fee payer's strict wire decoder.
  if (mode === 'legacy') delete op.review.vetoSeconds

  const ceremony = possessionOperation(op, settings)
  let slot: PendingCeremony | null = null
  const auth = recoveryCeremonies(
    site,
    {
      async issue(p) {
        assert.equal(slot, null)
        slot = p
        return true
      },
      async takeOnce(id, replay) {
        assert.equal(slot?.operationId, id)
        assert.equal(slot?.replayContext, replay)
        const take = slot
        slot = null
        return take
      },
    },
    {
      ...system,
      clock: { ...system.clock, now: () => now },
      entropy: { ...system.entropy, bytes: (size) => random.bytes(size) },
    },
  )
  const req = await auth.begin(headers, ceremony)
  assert.equal(req.kind, 'possess')
  const actor = replace ? b : h
  const proofJSON = JSON.stringify({
    ...actor.assert(req.options.challenge, { origin: site, rpId, counter: 1 }),
    authenticatorAttachment: replace ? 'platform' : 'cross-platform',
  })
  const verified = await auth.finish(headers, ceremony, proofJSON)
  op.keys[ceremony.role] = verified.credential
  op.possession = { previousCounter: 0, verifiedAtMs: now, pending: verified.pending, proofJSON }
  const worker = await verifiedUpdate(op, settings)
  const evidence = JSON.parse(
    JSON.stringify({ review: op.review, keys: op.keys, possession: op.possession }),
  )
  const verify = () => authenticatePurpose(evidence, op.id, '1')
  const ledger = await verify()
  assert.equal(ledger.reviewed, worker.reviewed)
  assert.deepEqual(ledger.possession.credential, worker.possession.credential)

  if (replace) {
    assert.equal(ledger.update.window.recoveryPeriodSeconds, 20)
    evidence.review.recoveryPeriodSeconds = 1
    await assert.rejects(verify())
    evidence.review.recoveryPeriodSeconds = 20
  }

  evidence.review.fee.nonce = String(BigInt(evidence.review.fee.nonce) + 1n)
  await assert.rejects(verify())
  evidence.review.fee.nonce = op.review.fee.nonce
  evidence.possession.proofJSON = JSON.stringify({
    ...actor.assert(req.options.challenge, { origin: 'https://wrong.example', rpId, counter: 1 }),
    authenticatorAttachment: 'cross-platform',
  })
  await assert.rejects(verify())
}

console.log('j27 and ledger agreed on upgrade and replacement; altered fee and origin refused.')
