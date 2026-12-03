import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { toHex } from 'viem'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import { envelope, pins, type Intent } from '../../server/admin/amm-policy.ts'
import { initialize, Journal } from '../../server/admin/amm-journal.ts'
import { system } from '../../shared/runtime/index.ts'

export const id = 'c83df9f1-f42d-4b02-b732-76c4dc2ff39a'
export const other = '6f27664e-d8e0-4332-bef0-5e453a0a80b3'
export const key = generatePrivateKey()
export const p = {
  ...pins(system.files, new URL('../manifests/moderato.json', import.meta.url)),
  treasury: privateKeyToAddress(key),
}
export const r: Intent = {
  id,
  kind: 'mint',
  chainId: p.chainId,
  token: p.token,
  validatorToken: p.validatorToken,
  treasury: p.treasury,
  poolId: p.poolId,
  amountUnits: '10000',
  quoteUnits: '5000',
  at: {
    block: String(p.anchor + 1n),
    blockHash: toHex(42, { size: 32 }),
    timestamp: 1000,
    validator: p.token,
    userUnits: '20000',
    validatorUnits: '25000000',
    shares: '12499000',
    totalShares: '12500000',
    m: '9970',
    n: '9985',
    scale: '10000',
  },
  nonce: 1,
  nonceKey: 0,
  validBefore: 1240,
  gas: '350000',
  maxFeePerGas: '10000000',
  maxPriorityFeePerGas: '1',
}

export function sign(
  tx: TxEnvelopeTempo.TxEnvelopeTempo = envelope(p, r),
  privateKey = key,
  extraEntropy = false,
) {
  const signature = Secp256k1.sign({
    privateKey,
    payload: TxEnvelopeTempo.getSignPayload(tx),
    extraEntropy,
  })
  return TxEnvelopeTempo.serialize(tx, {
    signature: { type: 'secp256k1', signature },
  }).toLowerCase() as `0x76${string}`
}

export function privateDirectory(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'amm-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function storage(t: TestContext) {
  const dir = privateDirectory(t)
  initialize(dir)
  const journal = new Journal(dir)
  t.after(() => journal.close())
  return { dir, journal }
}
