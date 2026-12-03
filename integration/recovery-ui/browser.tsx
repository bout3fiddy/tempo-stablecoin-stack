import { createPasskey } from '../../web/wallet/passkey'

// Bootstrap only the authenticator. All recovery screens mount through web/main.tsx.
const driver = { key: () => createPasskey('localhost') }

declare global {
  interface Window {
    recoveryUI: typeof driver
  }
}
window.recoveryUI = driver
