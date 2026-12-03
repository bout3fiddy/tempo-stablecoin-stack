import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { Address, Hex } from 'viem'
import type { Owners } from '../../chain/recovery/plan.ts'
import { enrollment } from '../../chain/recovery/plan.ts'
import { postgres } from '../../db/index.ts'
import { fixtureUrl } from '../recovery-store/world.ts'
import { system } from '../../shared/runtime/index.ts'
import type { Operation, Ports, Settings } from '../../server/recovery-service/model.ts'
import { verifiedUpdate } from '../../server/recovery-service/packet.ts'
import { recoveryDatabase } from '../../server/recovery-store/database.ts'
import type { Policy } from '../../server/relay/prepare.ts'
import { recoverySponsor, type UpdateApprovals } from '../../server/relay/recovery-update.ts'
import { journalStore } from '../recovery-relay/journal.ts'
import { History } from '../recovery-relay/world.ts'

export const sponsorSessionName = `service-sponsor-${system.entropy.uuid()}`

function approvals(sender: Hex): UpdateApprovals {
  const signature = SignatureEnvelope.from(sender)

  if (signature.type === 'webAuthn') return { a: sender }

  assert.equal(signature.type, 'configurable')
  const h = signature.signatures.find((s) => s.type === 'webAuthn')
  const c = signature.signatures.find((s) => s.type === 'secp256k1')
  assert.ok(h && c && signature.signatures.length === 2)
  return { h: SignatureEnvelope.serialize(h), c: SignatureEnvelope.serialize(c) }
}

// Run the actual sponsor and its SQL one-shot outbox against the committed service row. Only the
// finalized chain view is scripted. Use one session-private pg_temp journal; never put sponsor
// tables in the dedicated recovery schema, or grant the service access to a wallet ledger.
export async function serviceSponsor(
  resources: AsyncDisposableStack,
  settings: Settings,
  policy: Policy,
  key: Hex,
  owners: Owners,
  observer: ReturnType<typeof recoveryDatabase>,
  head: () => { nonce: number; seconds: number },
) {
  const pool = new Pool({
    connectionString: fixtureUrl(),
    application_name: sponsorSessionName,
    max: 1,

    // Keep the temp journal for this schedule; bound acquisition and queries, not its lifetime.
    idleTimeoutMillis: 0,
    connectionTimeoutMillis: 3000,
    query_timeout: 6000,
    options: '-c search_path=pg_temp -c statement_timeout=5000',
  })
  resources.defer(() => pool.end())
  const store = await journalStore(postgres(pool))
  const history = new History()
  const wallet = { owners, policyVersion: 'service-v1' }
  const pins = {
    sponsor: settings.sponsor,
    cap: settings.capUnits,
    policyVersion: wallet.policyVersion,
    wallet: async (address: Address) => {
      assert.equal(address, owners.a)
      return wallet
    },
  }
  const journal = store.restart()
  const bind = recoverySponsor(history.client, history.clock, policy, pins, key, journal)
  const sponsorPacket: Ports['sponsorPacket'] = async ({ id, senderSignature }) => {
    const current = head()
    history.timestamp = current.seconds
    history.nonce = current.nonce
    history.config = current.nonce ? enrollment(owners).config : null
    const op = await observer.transaction(async (tx) => {
      const { rows } = await tx.query<Operation>('SELECT * FROM recovery.operation WHERE id=$1', [
        id,
      ])
      assert.equal(rows.length, 1)
      return rows[0]!
    })
    const work = await verifiedUpdate(op, settings)
    assert.equal(work.update.id, id)
    assert.equal(work.possession.intent, op.review?.intent)
    assert.equal(work.possession.role, op.source ? 'B' : 'H')
    const signatures = approvals(senderSignature)
    const identityOnly = { ...work.possession, intent: op.source ? 'replace' : 'upgrade' }
    await store.write({ ...work, possession: identityOnly })
    await assert.rejects(bind(id, signatures), /Rejected recovery sponsorship/)
    assert.equal(await journal.read(id), null)
    await store.write(work)
    const hash = await bind(id, signatures)
    const saved = await store.restart().read(id)
    assert.ok(saved && saved.hash === hash)
    await assert.rejects(bind(id, signatures), /no longer pending/)
    const final = TxEnvelopeTempo.deserialize(saved.bytes as `0x76${string}`)
    assert.ok(final.feePayerSignature)
    return final.feePayerSignature
  }
  return {
    sponsorPacket,
    boundPacket: (id: string) => journal.read(id),
  }
}
