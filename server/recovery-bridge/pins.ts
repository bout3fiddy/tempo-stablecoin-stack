import { createPublicKey } from 'node:crypto'
import { firstWeekMaxUnits } from '../../shared/protocol/recovery-service.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { pinnedSigner } from './cosigner.ts'
import { account, height, requireBridge, type PublicPins } from './protocol.ts'

export function publicBindings(env: Runtime['env']) {
  const generation = height(env.RECOVERY_GENERATION)
  const capUnits = height(env.RECOVERY_CAP_UNITS)
  requireBridge(generation > 0n)
  requireBridge(capUnits > 0n)
  requireBridge(capUnits <= firstWeekMaxUnits)
  const sponsor = account(env.RECOVERY_SPONSOR)
  const token = account(env.RECOVERY_TOKEN)
  const cosigner = account(pinnedSigner(env.RECOVERY_EXPECTED_SIGNER ?? ''))
  requireBridge(new Set([sponsor, token, cosigner]).size === 3)
  const sessionSpki = env.RECOVERY_SESSION_SPKI
  requireBridge(sessionSpki)
  requireBridge(/^[A-Za-z0-9+/]{59}=$/.test(sessionSpki))
  const sessionPublicKey = createPublicKey({
    key: Buffer.from(sessionSpki, 'base64'),
    format: 'der',
    type: 'spki',
  })
  requireBridge(sessionPublicKey.asymmetricKeyType === 'ed25519')
  requireBridge(
    sessionPublicKey.export({ format: 'der', type: 'spki' }).toString('base64') === sessionSpki,
  )
  const deployment: PublicPins = {
    generation: String(generation),
    capUnits: String(capUnits),
    sponsor,
    token,
    cosigner,
    sessionSpki,
  }
  return { deployment, pins: { sessionPublicKey, capUnits, sponsor, token } }
}
