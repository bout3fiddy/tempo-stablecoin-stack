import { AccountConfig } from 'ox/tempo'
import { isAddressEqual, type Address } from 'viem'
import { enrollment, requireRecovery } from '../../chain/recovery/plan.ts'
import { chainSnapshot } from '../../chain/deploy/network.ts'
import { verifyConfig } from '../../chain/recovery/state.ts'
import type { RecoveryKey } from '../../shared/protocol/recovery-credential.ts'
import { recoveryKey, distinct } from '../recovery-credential/operation.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import type { RecoveryAuthority } from '../recovery-store/contract.ts'
import { moderato } from './tempo.ts'
import type { PrivateTransport } from './transport.ts'

// This private lookup must authenticate the original durable A/H/inbox association for THIS
// generation. An old verified bit, membership in the app database, or finalized chain config
// doesn't prove inbox possession. On absence or restore, withhold enrollment (no fallback).
export type EnrollmentOrigin = (
  wallet: Address,
  generation: bigint,
  signal: AbortSignal,
) => Promise<Readonly<{
  wallet: Address
  generation: bigint
  daily: RecoveryKey
  holder: RecoveryKey
  cosigner: Address
  inbox: string
}> | null>

export function enrollmentVerifier(
  io: PrivateTransport,
  cosigner: Address,
  association: EnrollmentOrigin,
): RecoveryAuthority['verifyEnrollment'] {
  return async (wallet, generation, signal) => {
    const record = await association(wallet, generation, signal)
    requireRecovery(record, 'Independent recovery association unavailable')
    requireRecovery(
      record.generation === generation,
      'Independent recovery association unavailable',
    )
    requireRecovery(
      isAddressEqual(wallet, record.wallet),
      'Independent recovery association unavailable',
    )
    requireRecovery(
      isAddressEqual(cosigner, record.cosigner),
      'Independent recovery association unavailable',
    )
    requireRecovery(validMailbox(record.inbox), 'Independent recovery association unavailable')
    const rpId = 'demousd.example'
    const canonical = (key: RecoveryKey) => {
      const actual = recoveryKey(key.id, key.publicKey, rpId, key.counter)
      requireRecovery(actual.address === key.address, 'Credential association mismatch')
      requireRecovery(key.rpId === rpId, 'Credential association mismatch')
      return actual
    }
    const daily = canonical(record.daily)
    const holder = canonical(record.holder)
    requireRecovery(distinct(daily, holder), 'Unexpected enrolled wallet')
    requireRecovery(daily.address === wallet.toLowerCase(), 'Unexpected enrolled wallet')
    const { config } = enrollment({ a: wallet, h: holder.address as Address, c: cosigner })
    const client = moderato(io, signal)
    const head = await chainSnapshot(client, io.clock)
    await verifyConfig(client, wallet, head.number, config)
    const block = await client.getBlock({ blockNumber: head.number })
    requireRecovery(block.hash === head.hash, 'Enrollment block no longer canonical')
    signal.throwIfAborted()
    return {
      wallet,
      holder: holder.address as Address,
      cosigner: cosigner.toLowerCase() as Address,
      inbox: record.inbox,
      config: AccountConfig.getCommitment(config),
    }
  }
}
