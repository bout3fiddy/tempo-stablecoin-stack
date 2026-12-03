#!/usr/bin/env -S node --import tsx

// Run only on the offline treasury host. No RPC, server config, wallet transport or submit path.
import { createHash } from 'node:crypto'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { privateKeyToAddress } from 'viem/accounts'
import { readPrivate, writePrivate } from '../../chain/bootstrap/files.ts'
import { hash } from '../../chain/deploy/plans.ts'
import { need, pins, verifyInstruction, verifySigned } from '../../server/admin/amm-policy.ts'
import { system } from '../../shared/runtime/index.ts'

export function offline(args: string[]) {
  const [command, reviewPath, digest, keyPath, out] = args
  need(
    (command === 'verify' && args.length === 2) || (command === 'sign' && args.length === 5),
    'Expected verify REVIEW or sign REVIEW APPROVED_SHA256 TREASURY_KEY SIGNED_FILE',
  )
  const p = pins(system.files, new URL('../../chain/manifests/moderato.json', import.meta.url))
  const text = readPrivate(reviewPath!, 8192)
  const sha = createHash('sha256').update(text).digest('hex')
  const doc = JSON.parse(text)
  const tx = verifyInstruction(p, doc, Math.floor(Date.now() / 1000))

  if (command === 'verify') {
    console.log(
      JSON.stringify(
        {
          operation: doc.intent.kind,
          chain: tx.chainId,
          senderAndRecipient: p.treasury,
          pool: p.poolId,
          demousd: p.token,
          validatorAndFeeToken: p.validatorToken,
          nonce: doc.intent.nonce,
          lane: 0,
          validBefore: new Date(doc.intent.validBefore * 1000).toISOString(),
          gas: doc.intent.gas,
          maxFeePerGas: doc.intent.maxFeePerGas,
          priority: doc.intent.maxPriorityFeePerGas,
          reviewedSnapshot: doc.intent.at,
          simulatedEffectsInBaseUnits: doc.effects,
          approvedFileDigest: sha,
        },
        null,
        2,
      ),
    )
    return
  }

  need(digest === sha, 'Review digest mismatch')
  const key = hash(readPrivate(keyPath!, 80).trim(), 'treasury key')
  need(privateKeyToAddress(key) === p.treasury, 'Wrong treasury key')
  const signature = Secp256k1.sign({ privateKey: key, payload: TxEnvelopeTempo.getSignPayload(tx) })
  const raw = TxEnvelopeTempo.serialize(tx, { signature: { type: 'secp256k1', signature } })
  const verified = verifySigned(p, doc.intent, raw)
  writePrivate(out!, verified.bytes)
  console.log(verified.hash)
}

if (import.meta.main) {
  process.umask(0o077)

  try {
    offline(process.argv.slice(2))
  } catch {
    console.error('Offline review refused. Check file mode, amount, digest, expiry and signer.')
    process.exitCode = 1
  }
}
