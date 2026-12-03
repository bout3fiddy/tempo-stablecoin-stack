import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { Secp256k1 } from 'ox'
import { AccountConfig } from 'ox/tempo'
import { bytesToHex, getAddress, keccak256, toHex, type Address } from 'viem'
import { Account } from 'viem/tempo'
import { enrollment, limitedExpiry, recoveryPeriod } from '../../chain/recovery/plan.ts'
import type { ReviewedPromotion } from '../../server/recovery-promotion/source.ts'
import { preparePromotion } from '../../chain/recovery/promotion.ts'
import { recoveryKey } from '../../server/recovery-credential/index.ts'
import { system } from '../../shared/runtime/index.ts'
import { approvedPromotion } from '../../server/recovery-promotion/packet.ts'
import type { Operation, Settings } from '../../server/recovery-service/model.ts'
import { authenticator } from '../../sim/domain/authenticator.ts'
import { Random } from '../../sim/random.ts'
import type { Database } from '../../db/index.ts'
import { replacementSource } from './replacement.ts'
import { chainWorld } from '../recovery-promotion/world.ts'

export const origin = 'https://localhost'
export const rpId = 'localhost'
const scalar = (n: bigint) => toHex(n, { size: 32 })

function key(seed: bigint) {
  const auth = authenticator(new Random(seed))
  const account = Account.fromHeadlessWebAuthn(bytesToHex(new Random(seed).bytes(32)), {
    rpId,
    origin,
  })
  assert.equal(account.address.toLowerCase(), auth.wallet)
  return { auth, account, key: recoveryKey(auth.id, auth.publicKey, rpId, 0) }
}

export async function fixture(db: Database, seed = 461n, recoveryPeriodSeconds?: number) {
  const a = key(seed),
    h = key(seed + 1n),
    b = key(seed + 2n)
  const limited = Account.fromHeadlessWebAuthn(bytesToHex(new Random(seed + 2n).bytes(32)), {
    rpId,
    origin,
    access: a.account,
  })
  const c = Account.fromSecp256k1(scalar(11n))
  const payer = scalar(12n)
  const settings: Settings = {
    origin,
    connectionString: '',
    generation: seed,
    cosigner: c.address,
    sponsor: Account.fromSecp256k1(payer).address,
    token: getAddress('0x20c0000000000000000000000000000000000001'),
    capUnits: 99n,
    ...(recoveryPeriodSeconds !== undefined && { recoveryPeriodSeconds }),
    sessionPublicKey: generateKeyPairSync('ed25519').publicKey,
  }
  const owners = { a: a.account.address, h: h.account.address, c: c.address }
  const grant = { b: b.account.address, token: settings.token, capUnits: settings.capUnits }
  const originalConfig = AccountConfig.getCommitment(enrollment(owners).config)
  const op: Operation = {
    id: system.entropy.uuid(),
    source: system.entropy.uuid(),
    epoch: 1,
    generation: String(seed),
    wallet: a.key.address as Address,
    keys: { A: a.key, H: h.key, B: b.key },
    inbox: 'test@example.invalid',
    inbox_verified: true,
    expires_ms: '0',
    config: originalConfig,
    phase: 'limited',
    possession: null,
    approval: null,
    final_bytes: null,
    tx_hash: null,
    review: null,
  }
  const fee = {
    nonce: 1n,
    gas: 3_000_000n,
    maxFeePerGas: 2n,
    maxPriorityFeePerGas: 1n,
    feeToken: settings.token,
  }
  const { pins, review, signed, replacementBytes } = await replacementSource(
    db,
    op,
    settings,
    fee,
    { b: b.auth, h: h.account.sign, c: c.sign, payer },
  )
  const original = {
    epoch: 1,
    transactionHash: keccak256(replacementBytes),
    finalizedAt: BigInt(review.validAfter + 7),
    expiry: BigInt(limitedExpiry(review)),
  }
  const validAfter = Math.max(
    Number(original.expiry),
    Number(original.finalizedAt) + recoveryPeriod(review.recoveryPeriodSeconds),
  )
  const intent: ReviewedPromotion = {
    replacementWindow: {
      validAfter: review.validAfter,
      validBefore: review.validBefore,
      ...(recoveryPeriodSeconds !== undefined && { recoveryPeriodSeconds }),
    },
    owners,
    grant,
    original,
    currentEpoch: 1,
    intentNonce: scalar(seed),
    window: { validAfter, validBefore: validAfter + pins.policy.quoteSeconds },
    fee,
  }
  const chain = chainWorld(intent, settings.sponsor)
  const plan = preparePromotion(intent)
  const proofs = {
    b: await b.account.sign({ hash: plan.possession }),
    h: await h.account.sign({ hash: plan.digest }),
  }
  const approval = approvedPromotion(intent, origin, proofs)
  const bytes = approval.envelope(
    await c.sign({ hash: plan.digest }),
    Secp256k1.sign({ payload: approval.feePayload, privateKey: payer }),
    settings.sponsor,
  )
  return {
    a,
    h,
    b,
    c,
    payer,
    settings,
    op,
    review,
    replacementBytes,
    limited,
    fee,
    intent,
    chain,
    plan,
    proofs,
    bytes,
    hash: keccak256(bytes),
    signed,
    pins,
  }
}

export type Fixture = Awaited<ReturnType<typeof fixture>>
