import { ECDH } from 'node:crypto'
import type { Hex } from 'viem'
import { publicKeyToAddress } from 'viem/accounts'
import { requireRecovery } from '../../chain/recovery/plan.ts'

// Both processes know the same public key. This module has no signing or credential capability.
export function pinnedSigner(sec1: string) {
  requireRecovery(/^0x04[0-9a-fA-F]{128}$/.test(sec1), 'Expected uncompressed SEC1 pin')
  const point = sec1.slice(2).toLowerCase()
  requireRecovery(
    ECDH.convertKey(point, 'secp256k1', 'hex', 'hex', 'uncompressed') === point,
    'Invalid secp256k1 point',
  )
  return publicKeyToAddress(sec1 as Hex)
}
