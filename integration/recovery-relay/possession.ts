import { createHash } from 'node:crypto'
import { P256, PublicKey, Signature } from 'ox'
import { Authenticator } from 'ox/webauthn'
import { AccountConfig } from 'ox/tempo'
import { zeroHash, type Hex } from 'viem'
import { recoveryKey } from '../../server/recovery-credential/index.ts'
import {
  updateIntent,
  updatePlan,
  type RecoveryUpdate,
} from '../../server/relay/recovery-update.ts'
import { service } from '../recovery-credential/site.ts'
import { system } from '../../shared/runtime/index.ts'
import type { Database } from '../../db/index.ts'
import { reserveRecoverySigner } from '../../server/identity/reserve.ts'
import { actors, policy } from './world.ts'

export async function possession(
  update: RecoveryUpdate,
  keys: ReturnType<typeof actors>,
  db?: Database,
) {
  const { origin, rpId } = policy
  const role = update.purpose.kind === 'enroll' ? 'H' : 'B'
  const key = role === 'H' ? keys.keyH : keys.keyB
  const credential = (k: Hex, id: string) =>
    recoveryKey(
      id,
      PublicKey.toHex(P256.getPublicKey({ privateKey: k }), { includePrefix: false }),
      rpId,
      0,
    )
  const current = updatePlan(update).current
  const op = {
    operationId: update.id,
    wallet: keys.owners.a.toLowerCase(),
    intent: updateIntent(update),
    configCommitment: current ? AccountConfig.getCommitment(current) : zeroHash,
    replayContext: '1',
    keys: {
      A: recoveryKey('YQ', keys.publicA, rpId, 0),
      H: credential(keys.keyH, 'aA'),
      B: role === 'B' ? credential(keys.keyB, 'Yg') : null,
    },
    role,
    kind: 'possess',
  } as const
  const api = service(origin, { ...system.entropy, bytes: (n) => keys.random.entropy.bytes(n) })
  const headers = new Headers({ Host: rpId, Origin: origin })
  const req = await api.begin(headers, op)
  const proof = await api.finish(
    headers,
    op,
    JSON.stringify(assertion(key, op.keys[role]!.id, req.options.challenge, 1, role)),
  )

  if (db) await db.transaction((tx) => reserveRecoverySigner(tx, origin, op, proof))

  return proof
}

export function assertion(
  key: Hex,
  id: string,
  challenge: string,
  signCount: number,
  role: string,
) {
  const { origin, rpId } = policy
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin, challenge }))
  const authenticatorData = Authenticator.getAuthenticatorData({ rpId, flag: 5, signCount })
  const auth = Buffer.from(authenticatorData.slice(2), 'hex')
  const payload = Buffer.concat([auth, createHash('sha256').update(clientData).digest()])
  const sig = P256.sign({ payload, privateKey: key, hash: true })
  return {
    id,
    rawId: id,
    type: 'public-key',
    clientExtensionResults: {},
    authenticatorAttachment: role === 'H' ? 'cross-platform' : 'platform',
    response: {
      authenticatorData: auth.toString('base64url'),
      clientDataJSON: clientData.toString('base64url'),
      signature: Buffer.from(Signature.toDerBytes(sig)).toString('base64url'),
    },
  }
}
