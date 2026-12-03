// Startup input checks that need no chain or wallet code, so offline tools can share them without
// loading viem. config.ts re-exports it. Input files are read through runtime.files
// (shared/runtime), which has the same bounded, no-follow contract.
import { isIP } from 'node:net'

// Same contract as chain/deploy/network.ts `requireThat`, kept local so this module stays light.
function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

export function site(rp: string | undefined, origin: string | undefined) {
  requireThat(rp && rp.length <= 253 && !isIP(rp), 'invalid RP')
  const labels = rp.split('.')
  requireThat(labels.length >= 2 && /^[a-z]{2,63}$/.test(labels.at(-1)!), 'expected DNS name')
  requireThat(
    labels.every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)),
    'bad RP',
  )
  requireThat(origin === `https://${rp}`, 'origin must match RP exactly')
  return { rp, origin }
}
