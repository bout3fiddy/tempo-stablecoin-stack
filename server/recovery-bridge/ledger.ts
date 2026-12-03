import { Signature } from 'ox'
import { SignatureEnvelope } from 'ox/tempo'
import { keccak256, type Address, type Hex } from 'viem'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import type { Database, Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { recoveryRotation } from '../identity/rotation.ts'
import type { UpdateApprovals } from '../relay/recovery-update.ts'
import type { Policy } from '../relay/prepare.ts'
import { requireSender, type PurposeJournal } from './journal.ts'
import { publicPolicy } from './policy.ts'
import { inboxWitness } from './inbox.ts'
import { account, requireBridge, type LedgerBridge, type PublicPins } from './protocol.ts'

function approvals(bytes: Hex, replacement: boolean): UpdateApprovals {
  const sig = SignatureEnvelope.from(bytes)
  requireBridge(SignatureEnvelope.serialize(sig).toLowerCase() === bytes)

  if (!replacement) {
    requireBridge(sig.type === 'webAuthn')
    return { a: bytes }
  }

  requireBridge(sig.type === 'configurable')
  requireBridge(sig.signatures.length === 2)
  const h = sig.signatures.find((s) => s.type === 'webAuthn')
  const c = sig.signatures.find((s) => s.type === 'secp256k1')
  requireBridge(h)
  requireBridge(c)
  return { h: SignatureEnvelope.serialize(h), c: SignatureEnvelope.serialize(c) }
}

export function appLedger(
  db: Database,
  client: Client,
  runtime: Runtime,
  pins: PublicPins,
  policy: Policy,
  journal: PurposeJournal,
): LedgerBridge {
  requireBridge(policy.chainId === 42431)
  requireBridge(account(policy.token) === pins.token)
  const inbox = inboxWitness(db, runtime, pins)
  const load = async (tx: Sql, id: string) => {
    const work = await journal.attempt(tx, id)
    requireBridge(work)
    requireBridge(work.generation === pins.generation)
    requireBridge(work.saved.update.id === id)
    requireBridge(keccak256(work.saved.bytes) === work.saved.hash)
    const { update: u, hash } = work.saved
    requireBridge(u.purpose.kind === 'replace')
    requireBridge(u.wallet.policyVersion === journal.policyVersion)
    requireBridge(account(u.sponsor) === pins.sponsor)
    requireBridge(account(u.fee.feeToken) === pins.token)
    return {
      wallet: u.wallet.owners.a,
      operationId: id,
      transactionHash: hash,
      window: u.window,
    }
  }
  const rotation = (connection: Database) =>
    recoveryRotation({
      db: connection,
      client,
      clock: runtime.clock,
      cosigner: pins.cosigner,
      token: pins.token,
      capUnits: BigInt(pins.capUnits),
      load,
    })
  return {
    async deployment(signal) {
      await journal.ready(signal)
      await chainSnapshot(client, runtime.clock)
      signal.throwIfAborted()
      return pins
    },
    async reviewPolicy(_wallet, signal) {
      signal.throwIfAborted()
      requireBridge(policy.quoteSeconds <= 120)
      return {
        policy: publicPolicy(policy),
        policyVersion: journal.policyVersion,
      }
    },
    stageInbox: inbox.stage,
    enrollment: inbox.enrollment,
    async sponsor(id, claim, sender, evidence, signal) {
      signal.throwIfAborted()
      const bytes = await journal.seal(
        id,
        claim,
        sender,
        approvals(sender, claim !== null),
        evidence,
        signal,
        (tx) => rotation({ transaction: (work) => work(tx) }).arm(id),
      )
      signal.throwIfAborted()
      return Signature.toHex(requireSender(bytes, sender))
    },
    promotionSponsor: journal.promotion.sponsor,
    promotionSealed: journal.promotion.sealed,
    prepareOwner: journal.promotion.prepareOwner,
    commitOwner: journal.promotion.commitOwner,
    async sealed(id, claim, intent, signal) {
      const record = await db.transaction((tx) => journal.attempt(tx, id))
      signal.throwIfAborted()

      if (!record) return null

      requireBridge(record.generation === pins.generation)
      requireBridge(record.claim === claim)
      requireBridge(record.saved.reviewed === intent)
      return record.saved.bytes
    },
    deliver: journal.deliver,
    async activate(hash, signal) {
      const { rows } = await db.transaction((tx) =>
        tx.query<{
          operation_id: string
          wallet: Address
          signer: Address
        }>(
          `SELECT s.operation_id,s.wallet,b.signer FROM recovery_submissions s
        JOIN recovery_signers b USING(operation_id,wallet)
        WHERE b.role='B' AND s.transaction_hash=$1`,
          [hash],
        ),
      )
      const r = rows[0]
      requireBridge(rows.length === 1)
      requireBridge(r)
      signal.throwIfAborted()
      await rotation(db).activate(r.operation_id)
    },
  }
}
