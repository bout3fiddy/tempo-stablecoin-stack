// Isolated local entry point: no client, transport, database, runtime secret or submit action.
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { hash } from '../deploy/plans.ts'
import {
  check,
  base,
  compatiblePlanner,
  envelope,
  match,
  stage,
  verifyBlob,
  type Compiler,
  type Review,
} from './policy.ts'
import { failure, readPrivate, writePrivate } from './files.ts'

export function offline(command: string[], compile?: Compiler) {
  const [cmd, ...args] = command

  if (cmd === 'new-key' && args.length === 1) {
    const key = generatePrivateKey()
    writePrivate(args[0]!, key)
    console.log(privateKeyToAccount(key).address)
    return
  }

  check(cmd === 'sign' && args.length === 7, 'Expected sign STAGE BASE PINS REVIEW SHA256 KEY BLOB')
  const [step, cfg, pins, reviewPath, digest, keyFile, out] = args
  const s = stage(step)
  const c = base(JSON.parse(readPrivate(cfg!)))
  const text = readPrivate(reviewPath!)
  check(
    createHash('sha256').update(text).digest('hex') === digest,
    'Review differs from approved digest',
  )
  const r = JSON.parse(text) as Review
  match(r.context, JSON.parse(readPrivate(pins!, 4096)))
  const tx = envelope(c, s, r, compile)
  const now = Math.floor(Date.now() / 1000)
  check(r.timestamp <= now + 10 && now < r.validBefore, 'Review expired or future dated')

  if (s === 'liquidity') check(now - r.timestamp <= 120, 'Stale LP capability review')

  const privateKey = hash(readPrivate(keyFile!, 100).trim(), 'key file')
  check(privateKeyToAccount(privateKey).address === r.plan.sender, 'Key does not own stage')
  const signature = Secp256k1.sign({ privateKey, payload: TxEnvelopeTempo.getSignPayload(tx) })
  const raw = TxEnvelopeTempo.serialize(tx, { signature: { type: 'secp256k1', signature } })
  const signed = verifyBlob(c, s, r, raw, compile)
  writePrivate(out!, signed.bytes)
  console.log(signed.hash)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)

  try {
    const args = process.argv.slice(2)

    if (args[0] === 'sign') compatiblePlanner()

    offline(args)
  } catch (e) {
    failure(e)
  }
}
