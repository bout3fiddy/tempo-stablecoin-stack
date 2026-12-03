import assert from 'node:assert/strict'
import type { Hex } from 'viem'
import type { FeeTerms } from '../../chain/recovery/plan.ts'
import type { Database } from '../../db/index.ts'
import { sponsorPolicy } from '../../server/main/config.ts'
import { recoveryCeremonies, type PendingCeremony } from '../../server/recovery-credential/index.ts'
import type { Operation, Settings } from '../../server/recovery-service/model.ts'
import { makeReview, reviewed } from '../../server/recovery-service/review.ts'
import { packet, verifiedUpdate } from '../../server/recovery-service/packet.ts'
import { possessionOperation } from '../../server/recovery-service/possession.ts'
import { recoverySponsor } from '../../server/relay/recovery-update.ts'
import { system } from '../../shared/runtime/index.ts'
import type { Authenticator } from '../../sim/domain/authenticator.ts'
import { deployment } from '../../sim/sponsored/world.ts'
import { journalStore } from '../recovery-relay/journal.ts'
import { History } from '../recovery-relay/world.ts'

async function possession(op: Operation, settings: Settings, b: Authenticator, now: number) {
  const operation = possessionOperation(op, settings)
  const origin = settings.origin
  const rpId = new URL(origin).hostname
  const headers = new Headers({ host: rpId, origin })
  let issued = false
  let slot: PendingCeremony | null = null
  const ceremonies = recoveryCeremonies(
    origin,
    {
      async issue(pending) {
        if (issued) return false

        issued = true
        slot = pending
        return true
      },
      async takeOnce(id, replay) {
        assert.equal(slot?.operationId, id)
        assert.equal(slot?.replayContext, replay)
        const taken = slot
        slot = null
        return taken
      },
    },
    { ...system, clock: { ...system.clock, now: () => now } },
  )
  const { options } = await ceremonies.begin(headers, operation)
  const proofJSON = JSON.stringify(b.assert(options.challenge, { origin, rpId, counter: 1 }))
  const result = await ceremonies.finish(headers, operation, proofJSON)
  assert.equal(result.kind, 'possession-verified')
  assert.equal(result.role, 'B')
  assert.equal(result.intent, op.review?.intent)
  op.possession = {
    pending: result.pending,
    previousCounter: operation.keys.B!.counter,
    verifiedAtMs: now,
    proofJSON,
  }
  op.keys.B = result.credential
}

type Sign = (input: { hash: Hex }) => Promise<Hex>

// Only the chain view and authenticators are scripted. The one-shot sponsor loads the exact
// reviewed operation and emits the bytes later imported into the finalized recovery journal.
export async function replacementSource(
  db: Database,
  op: Operation,
  settings: Settings,
  fee: FeeTerms,
  keys: { b: Authenticator; h: Sign; c: Sign; payer: Hex },
) {
  const policy = sponsorPolicy({ ...deployment, token: settings.token }, settings.origin, {
    gasLimit: fee.gas,
    feePerGasLimit: fee.maxFeePerGas,
    priorityLimit: fee.maxPriorityFeePerGas,
    perWalletDay: deployment.maxFeeUnits,
  })
  const pins = { policy, policyVersion: 'service-v1' }
  const now = 1_800_000_000_000
  const review = makeReview(op, settings, fee, pins, now)
  op.review = review
  await possession(op, settings, keys.b, now)
  const work = await verifiedUpdate(op, settings)
  op.approval = await keys.h({ hash: review.digest })
  const approvals = { h: op.approval, c: await keys.c({ hash: review.digest }) }
  const store = await journalStore(db)
  const history = new History()
  history.timestamp = review.validAfter
  history.nonce = Number(fee.nonce)
  history.config = reviewed(op, settings).plan.current
  const bind = recoverySponsor(
    history.client,
    history.clock,
    policy,
    {
      sponsor: settings.sponsor,
      cap: settings.capUnits,
      policyVersion: pins.policyVersion,
      wallet: async () => work.update.wallet,
    },
    keys.payer,
    store.restart(),
  )
  await store.write(work)
  const surplus = { ...approvals, b: keys.b.id }
  await assert.rejects(bind(op.id, surplus), /Rejected recovery sponsorship/)
  assert.equal(await store.restart().read(op.id), null)
  const hash = await bind(op.id, approvals)
  const saved = await store.restart().read(op.id)
  assert.ok(saved && saved.hash === hash)
  const signed = packet(op, settings)
  signed.verifyEnvelope(saved.bytes)
  return { review, pins, signed, replacementBytes: saved.bytes }
}
