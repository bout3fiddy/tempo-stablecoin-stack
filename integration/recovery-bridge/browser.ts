import { Account } from 'viem/tempo'
import type { RecoveryReview } from '../../shared/protocol/recovery-service.ts'
import { performRecoveryCeremony } from '../../web/recovery/ceremony.ts'

// Only this disposable page exposes the driver. Both operations use Chromium's authenticator;
// the separate native owner signature is never obtained from the recovery challenge adapter.
const driver = {
  perform: performRecoveryCeremony,
  sign(review: RecoveryReview) {
    const { credentialId: id, publicKey } = review
    return Account.fromWebAuthnP256({ id, publicKey }, { rpId: location.hostname }).sign({
      hash: review.digest,
    })
  },
}
declare global {
  interface Window {
    bridgeDriver: typeof driver
  }
}
window.bridgeDriver = driver
