import assert from 'node:assert/strict'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Abis } from 'viem/tempo'
import type { Hex } from 'viem'
import { address } from '../../server/payments/terms.ts'
import { localOrigin, readManifest } from '../local-journey/safety.ts'
import { chainInventory } from '../../server/admin/chain.ts'
import { createReport } from '../../server/admin/report.ts'
import { reportDatabase } from '../../server/storage/report-database.ts'
import type { StandaloneContext } from '../../server/main/index.ts'
import { system } from '../../shared/runtime/index.ts'

export type Kind = 'deposit' | 'redemption' | 'transfer'
export const amount = { deposit: '2', redemption: '1', transfer: '1' } as const
export const alias = 'fake:checking'

export function launchSettings(env: NodeJS.ProcessEnv) {
  assert.equal(env.RECOVERY_LIVE, 'moderato-42431-deposit2-redeem1-send1')
  const origin = localOrigin(env.APP_ORIGIN)
  const port = Number(env.PORT ?? '3000')
  assert.equal(origin, `http://localhost:${port}`)
  assert.equal(env.HOST, '127.0.0.1')
  const db = new URL(env.DATABASE_URL ?? '')
  assert.ok(['postgres:', 'postgresql:'].includes(db.protocol) && db.hostname === '127.0.0.1')
  assert.ok(/^\/[a-zA-Z0-9_-]+$/.test(db.pathname) && db.pathname !== '/demousd_recovery')
  assert.ok(!db.search && !db.hash && !env.RECOVERY_DATABASE_URL && !env.PGOPTIONS)
  assert.ok(!env.NODE_OPTIONS && !env.NODE_DEBUG && !env.DEBUG && !env.SSLKEYLOGFILE)
  assert.ok(env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && !env.NODE_USE_ENV_PROXY)
  const dir = env.RECOVERY_RUN_DIR!,
    manifest = env.MANIFEST_PATH!
  assert.ok(isAbsolute(dir) && isAbsolute(manifest))
  const pins = readManifest(manifest)
  assert.equal(pins.digest, env.RECOVERY_MANIFEST_SHA256)
  assert.match(env.JOURNEY_BUILD ?? '', /^[0-9a-f]{40}$/)
  const recipient = address(env.RECOVERY_RECIPIENT)
  assert.ok(
    ![pins.sponsor, pins.controller, pins.token, pins.issuer, pins.feeToken]
      .map(address)
      .includes(recipient),
  )
  return { dir, recipient, pins, port, origin }
}

export function settings(env: NodeJS.ProcessEnv) {
  const config = launchSettings(env)
  const { recipient, pins } = config
  const owner = address(env.RECOVERY_OWNER)
  assert.equal(
    new Set([
      owner,
      recipient,
      ...[pins.sponsor, pins.controller, pins.token, pins.issuer, pins.feeToken].map(address),
    ]).size,
    7,
  )
  return { ...config, owner }
}

export type Config = ReturnType<typeof settings>

// One trusted, private run directory. Exclusive, durable public projections only.
export function save(dir: string, name: string, value: object) {
  const data = JSON.stringify(value)
  assert.ok(data.length <= 4096)
  const fd = openSync(join(dir, name + '.json'), 'wx', 0o600)

  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }

  const parent = openSync(dir, 'r')

  try {
    fsyncSync(parent)
  } finally {
    closeSync(parent)
  }
}

export function load<T>(dir: string, name: string): T {
  const fd = openSync(
    join(dir, name + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )

  try {
    const stat = fstatSync(fd)
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 4096)
    const bytes = Buffer.alloc(stat.size + 1)
    assert.equal(readSync(fd, bytes), stat.size)
    return JSON.parse(bytes.toString('utf8', 0, stat.size)) as T
  } finally {
    closeSync(fd)
  }
}

export interface Original {
  id: string
  key: string
  hash: Hex
  ref: Hex
  credit: string | null
}

export async function sheet(c: StandaloneContext, config: Config, minimum: bigint) {
  const report = createReport(
    await reportDatabase(c.db),
    { ...c.p, ...c.operator, validatorToken: c.p.feeToken },
    chainInventory(c.client, system.clock),
  )

  for (let i = 0; i < 30; i++) {
    await c.service.scanOnce()
    const r = await report()
    assert.equal(r.state, 'available')

    if (BigInt(r.pin.number) < minimum) continue

    assert.equal(r.differenceUnits, '0')
    assert.equal(r.unpaidCents, '0')
    assert.equal(r.fundedCents, '0')
    assert.equal(r.postPinDebitCents, '0')
    assert.equal(r.sourceCounts.discrepancies, '0')
    assert.equal(r.sourceCounts.open, '0')
    assert.ok(!r.truncated.holdings && !r.truncated.sources)
    const balance = async (wallet: typeof config.owner) => {
      const units = await c.client.readContract({
        address: c.p.token,
        abi: Abis.tip20,
        functionName: 'balanceOf',
        args: [wallet],
        blockHash: r.pin.hash,
        requireCanonical: true,
      })
      assert.equal(r.holdings.find((h) => h.wallet === wallet)?.units ?? '0', String(units))
      return String(units)
    }
    return {
      pin: r.pin,
      totals: {
        owner: await balance(config.owner),
        recipient: await balance(config.recipient),
        sponsor: await balance(address(c.p.sponsor)),
        supply: r.supplyUnits,
        cash: r.cashCents,
        fees: r.feeUnits,
        sources: r.sourceCounts.total,
      },
      sources: r.sources,
    }
  }

  throw Error('Incomplete settlement checkpoint')
}

export type Totals = Awaited<ReturnType<typeof sheet>>['totals']

export function verifyDelta(kind: Kind, before: Totals, after: Totals, fee: bigint) {
  assert.ok(fee > 0n)
  const cash = { deposit: 200n, redemption: -100n, transfer: 0n }[kind]
  const sponsored = kind !== 'deposit' ? fee : 0n
  const deltas = {
    cash,
    supply: cash * 10000n,
    owner: kind === 'deposit' ? 2000000n : -1000000n,
    recipient: kind === 'transfer' ? 1000000n : 0n,
    fees: sponsored,
    sponsor: -sponsored,
    sources: kind === 'transfer' ? 0n : 1n,
  }

  for (const key of Object.keys(deltas) as (keyof Totals)[])
    assert.equal(BigInt(after[key]) - BigInt(before[key]), deltas[key], `Wrong ${key} delta`)
}
