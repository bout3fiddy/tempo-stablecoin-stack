import { AccountConfig } from 'ox/tempo'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { preparePromotion, verifyPromotionReceipt } from '../../chain/recovery/promotion.ts'
import { verifyConfig } from '../../chain/recovery/state.ts'
import { limitedExpiry } from '../../chain/recovery/plan.ts'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import {
  dailyOwner,
  type PaymentAuthority,
  type WalletAuthority,
} from '../relay/recovery-payment.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'

import { InvalidProof } from '../identity/login-key.ts'
import type { ReviewedPromotion } from './source.ts'
import { approvedPromotion } from './packet.ts'

type Pins = {
  sponsor: Address
  token: Address
  capUnits: bigint
  cosigner: Address
  origin: string
}
type Chain = { client: Client; clock: Pick<Clock, 'now'> }
export type SealedPromotion = {
  id: string
  source: string
  credentialId: string
  intent: ReviewedPromotion
  bytes: Hex
  hash: Hex
  proofs: { h: Hex; b: Hex }
}

// Keep the ledger pool on the identity side of private composition. The worker gets only the
// ability to reconcile verified promotion evidence, not a database or a session issuer.
export function promotionIdentity(
  db: Database,
  clock: Chain['clock'],
  pins: Pins,
  client: (signal: AbortSignal) => Client,
) {
  return async (saved: SealedPromotion, canonical: Hex, signal: AbortSignal) => {
    const apply = await verifyCutover({ client: client(signal), clock }, pins, saved, canonical)
    signal.throwIfAborted()
    return (fresh: () => Promise<void>, deadline: AbortSignal) =>
      apply(
        db,
        async () => {
          deadline.throwIfAborted()
          await fresh()
          deadline.throwIfAborted()
        },
        client(deadline),
      )
  }
}

export type PromotionIdentity = ReturnType<typeof promotionIdentity>

// Private journal consumer only. The caller holds the source epoch fence. Never insert a new
// credential or change the wallet address. Lost cross-database acknowledgements are repairable.
export async function verifyCutover(
  chain: Chain,
  pins: Pins,
  saved: SealedPromotion,
  canonical: Hex,
) {
  const { intent, bytes, hash, id, source, credentialId } = saved
  check(isAddressEqual(intent.owners.c, pins.cosigner))
  check(isAddressEqual(intent.grant.token, pins.token))
  check(intent.grant.capUnits === pins.capUnits)
  check(isAddressEqual(intent.fee.feeToken, pins.token))
  const identities = [...Object.values(intent.owners), intent.grant.b, pins.sponsor]
  check(new Set(identities.map((a) => a.toLowerCase())).size === identities.length)
  approvedPromotion(intent, pins.origin, saved.proofs).verify(bytes, pins.sponsor)
  const final = await verifyPromotionReceipt(chain.client, chain.clock, intent, {
    bytes,
    hash,
    sponsor: pins.sponsor,
  })
  check(final.blockHash === canonical)
  const anchor = { block_number: String(final.blockNumber), block_hash: final.blockHash }
  const { validAfter, validBefore } = intent.replacementWindow
  check(BigInt(limitedExpiry(intent.replacementWindow)) === intent.original.expiry)
  check(BigInt(validAfter) <= intent.original.finalizedAt)
  check(intent.original.finalizedAt < BigInt(validBefore))
  const limitedCommitment = AccountConfig.getCommitment(preparePromotion(intent).currentConfig)
  const next = AccountConfig.getCommitment(final.config)

  // Keep receipt verification outside the journal lock. Recheck live ownership and the generation
  // inside the short, idempotent identity commit under that lock.
  return async (db: Database, current: () => Promise<void>, client: Client) =>
    db.transaction(async (tx) => {
      await current()
      await live({ ...chain, client }, intent.owners.a, intent.grant.b, final.config, anchor)
      await lock(tx, `credential:${credentialId}`)
      const eligible = await tx.query(
        `SELECT 1 FROM recovery_activations a JOIN recovery_signers b USING(id)
       JOIN recovery_signers h ON h.wallet=b.wallet AND h.role='H'
       WHERE a.id=$1 AND b.role='B' AND a.operation_id=$2 AND a.transaction_hash=$3
       AND a.token=$4 AND a.cap_units=$5 AND a.config_commitment=$6 AND b.wallet=$7
       AND b.signer=$8 AND h.signer=$9 AND a.expires_at=to_timestamp($10)`,
        [
          credentialId,
          source,
          intent.original.transactionHash,
          pins.token.toLowerCase(),
          String(pins.capUnits),
          limitedCommitment,
          intent.owners.a.toLowerCase(),
          intent.grant.b.toLowerCase(),
          intent.owners.h.toLowerCase(),
          String(intent.original.expiry),
        ],
      )
      check(eligible.rows.length === 1)
      const existing = await tx.query(
        `SELECT 1 FROM recovery_promotions WHERE id=$1 AND operation_id=$2 AND transaction_hash=$3
       AND block_hash=$4 AND block_number=$5 AND config_commitment=$6
       AND replacement_valid_before=$7`,
        [credentialId, id, hash, anchor.block_hash, anchor.block_number, next, validBefore],
      )

      if (existing.rows.length === 1) return anchor.block_hash

      await lock(tx, 'login:challenge-capacity')
      await tx.query(
        `INSERT INTO recovery_promotions(id,operation_id,transaction_hash,block_hash,block_number,
        config_commitment,replacement_valid_before) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [credentialId, id, hash, anchor.block_hash, anchor.block_number, next, validBefore],
      )
      await tx.query('DELETE FROM wallet_sessions WHERE recovered_id=$1', [credentialId])
      await current()
      return anchor.block_hash
    })
}

async function live(
  chain: Chain,
  wallet: Address,
  signer: Address,
  config: AccountConfig.Config,
  anchor: { block_number: string; block_hash: Hex },
) {
  const { client, clock } = chain
  const head = await chainSnapshot(client, clock)
  check(head.number >= BigInt(anchor.block_number))
  const [block, key, admin] = await Promise.all([
    client.getBlock({ blockNumber: BigInt(anchor.block_number) }),
    client.readContract({
      address: Addresses.accountKeychain,
      abi: Abis.accountKeychain,
      functionName: 'getKey',
      args: [wallet, signer],
      blockNumber: head.number,
    }),
    client.readContract({
      address: Addresses.accountKeychain,
      abi: Abis.accountKeychain,
      functionName: 'isAdminKey',
      args: [wallet, signer],
      blockNumber: head.number,
    }),
    verifyConfig(client, wallet, head.number, config),
  ])
  check(block.hash === anchor.block_hash)
  check(key.isRevoked)
  check(!admin)
  check((await client.getBlock({ blockNumber: head.number })).hash === head.hash)
}

// Install the same loader for simulation and final payment verification. Only absence can
// delegate to the prior registry, which cannot declare B promoted on its own.
export function promotedPaymentAuthority(
  db: Database,
  chain: Chain,
  pins: Pick<Pins, 'token' | 'capUnits' | 'cosigner'>,
  prior: PaymentAuthority['load'],
): PaymentAuthority {
  async function load(wallet: Address) {
    const state = await db.transaction(async (tx) => {
      const result = await tx.query<{ id: string }>(
        `SELECT p.id FROM recovery_promotions p JOIN recovery_signers b USING(id)
         WHERE b.wallet=$1 AND b.role='B'`,
        [wallet.toLowerCase()],
      )
      const b = result.rows[0]
      return b ? requireDailyOwner(tx, chain, pins, b.id) : null
    })

    if (state) return state

    const previous = await prior(wallet)
    check(previous.phase !== 'promoted')
    return previous
  }

  return { ...chain, load }
}

// Login passes issuedOrder; session and relay reads omit it. Call only for a PROMOTED B: absence,
// stale head or changed configuration is a refusal, never a fallback to limited or primitive.
export async function requireDailyOwner(
  tx: Sql,
  chain: Chain,
  pins: Pick<Pins, 'token' | 'capUnits' | 'cosigner'>,
  id: string,
  issuedOrder?: bigint,
) {
  const result = await tx.query<{
    wallet: Address
    b: Address
    h: Address
    cutover_order: string
    block_number: string
    block_hash: Hex
    config_commitment: Hex
  }>(
    `SELECT b.wallet,b.signer AS b,h.signer AS h,p.cutover_order,p.block_number,
       p.block_hash,p.config_commitment FROM recovery_promotions p
       JOIN recovery_activations a USING(id)
       JOIN recovery_signers b USING(id) JOIN recovery_signers h ON h.wallet=b.wallet AND h.role='H'
       WHERE p.id=$1 AND b.role='B' AND a.token=$2 AND a.cap_units=$3`,
    [id, pins.token.toLowerCase(), String(pins.capUnits)],
  )
  const row = result.rows[0]
  check(row)

  if (issuedOrder !== undefined && issuedOrder <= BigInt(row.cutover_order))
    throw new InvalidProof()

  const authority = {
    phase: 'promoted',
    owners: { a: row.wallet, h: row.h, c: pins.cosigner },
    grant: { b: row.b, token: pins.token, capUnits: pins.capUnits },
  } satisfies WalletAuthority
  const owner = dailyOwner(authority)
  check(AccountConfig.getCommitment(owner.config) === row.config_commitment)
  await live(chain, row.wallet, owner.key, owner.config, row)
  return authority
}
