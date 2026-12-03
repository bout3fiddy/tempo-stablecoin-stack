import { AccountConfig } from 'ox/tempo'
import type { Address } from 'viem'
import type { PaymentSigning } from '../../shared/protocol/payment-authority'
import { firstWeekMaxUnits } from '../../shared/protocol/recovery-service'
import { address, fields, hex, list, record, requireThat, uint } from '../values'

// Allow a newer remaining balance, but no change to the principal, mode or immutable terms.
export function sameSigning(session?: PaymentSigning, quote?: PaymentSigning) {
  if (!session || !quote) return session === quote

  if (session.wallet !== quote.wallet || session.signer !== quote.signer) return false

  if (session.phase === 'limited' && quote.phase === 'limited')
    return (
      session.token === quote.token &&
      session.expires === quote.expires &&
      session.capUnits === quote.capUnits
    )

  if ('config' in session && 'config' in quote)
    return (
      session.phase === quote.phase &&
      AccountConfig.getCommitment(AccountConfig.fromRpc(session.config)) ===
        AccountConfig.getCommitment(AccountConfig.fromRpc(quote.config))
    )

  return session.phase === 'primitive' && quote.phase === 'primitive'
}

function enrolledConfig(
  raw: unknown,
  wallet: Address,
  signer: Address,
  phase: 'enrolled' | 'promoted',
) {
  const c = fields(raw, 'owners threshold salt version')
  const owners = list(c.owners, 3).map((rawOwner) => {
    const entry = fields(rawOwner, 'owner weight')
    const owner = address(entry.owner)
    const weight = owner === signer ? 2 : 1
    requireThat(entry.weight === weight, 'Unexpected owner weight.')
    return { owner, weight }
  })
  const version = phase === 'enrolled' ? 1n : 3n
  const { salt } = AccountConfig.fromUpgrade(wallet, { owners, threshold: 2 })
  const configError = 'Unexpected daily owner configuration.'
  requireThat(owners.length === 3, configError)
  requireThat(
    owners.some((entry) => entry.owner === signer),
    configError,
  )
  requireThat(
    phase !== 'promoted' || owners.every((entry) => entry.owner !== wallet),
    configError,
  )
  requireThat(c.threshold === 2, configError)
  requireThat(hex(c.salt, 32) === salt, configError)
  requireThat(c.version === (phase === 'enrolled' ? '0x1' : '0x3'), configError)
  return AccountConfig.toRpc({ owners, salt, threshold: 2, version })
}

export function signingContext(raw: unknown, wallet: Address): PaymentSigning {
  const input = record(raw)
  const { phase } = input
  const common = 'version wallet signer phase'
  const ctxErr = 'Wrong signing context.'
  requireThat(input.version === 1, ctxErr)
  requireThat(address(input.wallet) === wallet, ctxErr)
  const signer = address(input.signer)
  const base = { version: 1, wallet, signer } as const
  requireThat(
    (signer === wallet) === (phase === 'primitive' || phase === 'enrolled'),
    'Unexpected signing key.',
  )

  if (phase === 'primitive') {
    fields(input, common)
    return { ...base, phase }
  }

  if (phase === 'limited') {
    fields(input, common + ' token capUnits remainingUnits expires')
    const cap = uint(input.capUnits, firstWeekMaxUnits)
    const remaining = uint(input.remainingUnits, cap)
    const expires = input.expires
    const grantErr = 'Grant expired or unavailable.'
    requireThat(cap > 0n, grantErr)
    requireThat(typeof expires === 'number', grantErr)
    requireThat(Number.isSafeInteger(expires), grantErr)
    requireThat(expires > Math.floor(Date.now() / 1000), grantErr)
    return {
      ...base,
      phase,
      token: address(input.token),
      expires,
      capUnits: String(cap),
      remainingUnits: String(remaining),
    }
  }

  requireThat(phase === 'enrolled' || phase === 'promoted', 'Unknown signing mode.')
  fields(input, common + ' config')
  const config = enrolledConfig(input.config, wallet, signer, phase)
  return { ...base, phase, config }
}
