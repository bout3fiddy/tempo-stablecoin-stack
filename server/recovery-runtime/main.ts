import { system } from '../../shared/runtime/index.ts'
import { bridgePort } from '../recovery-bridge/protocol.ts'
import { privateIp, tlsIdentity } from '../recovery-bridge/tls.ts'
import { ledgerBindings } from '../recovery-bridge/client.ts'
import { connectLedger } from '../recovery-bridge/https-client.ts'
import { landingLink } from '../recovery-bridge/landing.ts'
import { publicBindings } from '../recovery-bridge/pins.ts'
import { serveAuthority } from './compose.ts'
import { authorityProcess } from './run.ts'

import { atStage, stopAuthority } from './stage.ts'

try {
  const { deployment, pins } = await atStage('process', () => {
    authorityProcess(system)
    return publicBindings(system.env)
  })

  // Local address and mounted identity first, so an unreadable key is not a network failure.
  const bridge = await atStage('bridge-identity', () => ({
    target: { host: privateIp(system.env.RECOVERY_BRIDGE_IP), port: bridgePort },
    identity: tlsIdentity(system, 'recovery'),
  }))
  const ledger = await atStage('deployment', () => {
    const call = connectLedger(system, deployment.generation, bridge.target, bridge.identity)
    return ledgerBindings(system, deployment, call)
  })
  await serveAuthority(system, { ...ledger, pins, landing: landingLink })
} catch (error) {
  stopAuthority(system.halt, error)
}
