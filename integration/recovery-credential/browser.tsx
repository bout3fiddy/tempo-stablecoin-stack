import { createRoot } from 'react-dom/client'
import type { RecoveryRequest } from '../../shared/protocol/recovery-credential.ts'
import { performRecoveryCeremony } from '../../web/recovery/ceremony.ts'
import { RecoveryCeremony } from '../../web/recovery/RecoveryCeremony.tsx'
import { createPasskey } from '../../web/wallet/passkey.ts'

const root = createRoot(document.getElementById('root')!)
const driver = {
  daily: () => createPasskey(location.hostname),
  perform: performRecoveryCeremony,
  show(request: RecoveryRequest) {
    root.render(
      <RecoveryCeremony
        request={request}
        submitProof={async (body, signal) => {
          const response = await fetch('/finish', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal,
          })

          if (!response.ok) throw Error('Rejected')
        }}
      />,
    )
  },
}

declare global {
  interface Window {
    recoveryDriver: typeof driver
  }
}
window.recoveryDriver = driver
