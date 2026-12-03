import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { P256, PublicKey } from 'ox'
import { toHex, type Hex } from 'viem'
import { publicKeyToAddress } from 'viem/accounts'
import { signCountAllowance } from '../../tools/hosted-journey/recovery/continuation.ts'

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const runner = 'tools/hosted-journey/recovery/run.ts'
const driver = 'integration/recovery-runtime/continuation-driver.ts'
const scratch = realpathSync(tmpdir())
const build = 'b'.repeat(40)
const flag = '--continue-stranded-email'
const busyRefusal = 'Refused: Reconcile the interrupted stage by hand; never replay its writes'
const hourMs = 60 * 60_000

const point = (n: number) =>
  PublicKey.toHex(P256.getPublicKey({ privateKey: toHex(n, { size: 32 }) }))
const address = (n: number) => publicKeyToAddress(point(n) as Hex)

// A published Moderato manifest shape with five distinct roles. Nothing here is contacted.
const manifestBody = JSON.stringify({
  ready: true,
  schemaVersion: 1,
  chainId: 42431,
  decimals: 6,
  explorerBase: 'https://explore.testnet.tempo.xyz',
  token: address(11),
  controller: address(12),
  sponsor: address(13),
  state: { issuer: address(14) },
  feeRoute: { validatorToken: address(15) },
  blockNumber: '8',
  blockHash: '0x' + '8'.repeat(64),
})
const manifestDigest = createHash('sha256').update(manifestBody).digest('hex')

// The checkpoint a refused `email` stage leaves: busy, the fresh wallets, nothing spent.
function stranded() {
  return {
    version: 4,
    origin: 'https://demousd.example',
    build,
    manifest: manifestDigest,
    stage: 'email',
    busy: true,
    spent: [] as string[],
    payments: {} as Record<string, string>,
    recipientPoint: point(8),
    A: {
      credentialId: Buffer.from([7]).toString('base64url'),
      isResidentCredential: true,
      rpId: 'demousd.example',
      privateKey: 'unused',
      signCount: 4,
    },
    wallet: { sender: address(7), recipient: address(8) },
  }
}

type State = ReturnType<typeof stranded> & Record<string, unknown>
const shapes = [
  'stranded',
  'codes',
  'spent',
  'payment',
  'later-stage',
  'idle',
  'extra-field',
  'verify-mail',
  'verify-reference',
  'recent',
  'continued-without-record',
  'record-without-continued',
] as const
type Shape = (typeof shapes)[number]
const finishes = ['crash', 'refuse', 'enroll', 'save-fails'] as const
type Finish = (typeof finishes)[number]

function privateFile(dir: string, name: string, body: string) {
  writeFileSync(join(dir, name), body, { mode: 0o600, flag: 'wx' })
}

// A new private run directory and manifest holding the given checkpoint shape.
function campaign(shape: Shape) {
  const dir = mkdtempSync(join(scratch, 'continuation-'))
  const manifest = join(dir, 'manifest')
  writeFileSync(manifest, manifestBody, { mode: 0o600 })
  const run = join(dir, 'run')
  mkdirSync(run)
  chmodSync(run, 0o700)
  const s: State = stranded()
  const mutate: Partial<Record<Shape, () => void>> = {
    codes: () => (s.codes = { operation: '0x' + '1'.repeat(64), locator: '0x' + '2'.repeat(64) }),
    spent: () => s.spent.push('deposit'),
    payment: () => (s.payments.deposit = '00000000-0000-4000-8000-000000000000'),
    'later-stage': () => (s.stage = 'verify'),
    idle: () => (s.busy = false),
    'extra-field': () => (s.verifyId = '00000000-0000-4000-8000-000000000001'),
    'continued-without-record': () => (s.continued = { at: 1, original: '0'.repeat(64) }),
  }
  mutate[shape]?.()
  const raw = JSON.stringify(s)
  privateFile(run, 'state.json', raw)

  if (shape === 'verify-mail') privateFile(run, 'verify.mail', 'stale')

  if (shape === 'verify-reference') privateFile(run, 'verify.reference', 'stale')

  if (shape === 'record-without-continued') privateFile(run, 'continuation.json', '{}')

  // A settled checkpoint was last written an hour ago; `recent` was written just now.
  if (shape !== 'recent') {
    const settled = new Date(Date.now() - hourMs)
    utimesSync(join(run, 'state.json'), settled, settled)
  }

  return { dir, run, manifest, raw, original: s }
}

type Campaign = ReturnType<typeof campaign>

function drive(c: Campaign, finish: 'crash' | 'refuse' | 'enroll') {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', driver, c.run, finish], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', TMPDIR: scratch },
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 60_000,
    })
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? -1))
  })
}

// The real entrypoint, on paths that must stop before any network read.
function entry(c: Campaign, args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', runner, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      TMPDIR: scratch,
      JOURNEY_LIVE: 'disposable-recovery-deposit10-send1-promote',
      JOURNEY_RUN_DIR: c.run,
      JOURNEY_BUILD: build,
      MANIFEST_PATH: c.manifest,
    },
  })
  return { status: result.status, out: result.stdout, err: result.stderr.trim() }
}

const read = (c: Campaign, name: string) => readFileSync(join(c.run, name), 'utf8')
const sha256 = (raw: string) => createHash('sha256').update(raw).digest('hex')

// The one reservation names the exact original checkpoint, and the continued checkpoint keeps
// its release pins, wallets, credential and empty spend journal.
function assertContinued(c: Campaign, finish: Finish) {
  const record = JSON.parse(read(c, 'continuation.json'))
  assert.equal(record.from, 'email')
  assert.equal(record.original, sha256(c.raw))
  assert.deepEqual(record.checkpoint, JSON.parse(c.raw))

  if (finish === 'save-fails') {
    assert.equal(read(c, 'state.json'), c.raw)
    return
  }

  const s = JSON.parse(read(c, 'state.json'))
  assert.deepEqual(s.continued, { at: record.at, original: record.original })
  assert.equal(s.A.signCount, c.original.A.signCount + signCountAllowance)
  assert.equal(s.A.credentialId, c.original.A.credentialId)

  for (const key of ['origin', 'build', 'manifest', 'wallet', 'recipientPoint', 'spent']) {
    assert.deepEqual(s[key], c.original[key as keyof State], key)
  }

  assert.deepEqual(s.payments, {})
  assert.equal(s.stage, finish === 'enroll' ? 'verify' : 'email')
  assert.equal(s.busy, finish !== 'enroll')
}

// One schedule: a wave of concurrent invocations, the host's by-hand lock cleanup after a kill or
// fault, then sequential restarts. Only the stranded shape may reserve, exactly once.
async function schedule(
  c: Campaign,
  shape: Shape,
  racers: number,
  finish: Finish,
  restarts: number,
) {
  const before = new Map(
    ['state.json', 'continuation.json']
      .filter((name) => existsSync(join(c.run, name)))
      .map((name) => [name, read(c, name)]),
  )

  // Fault injection: a leftover state.next makes the checkpoint save after the reservation
  // fail, the gap between the record and the checkpoint naming it.
  if (finish === 'save-fails') privateFile(c.run, 'state.next', 'stale')

  const first = await Promise.all(
    Array.from({ length: racers }, () => drive(c, finish === 'save-fails' ? 'enroll' : finish)),
  )

  // The host's reconciliation never touches the checkpoint or the reservation.
  if (finish === 'crash' && shape === 'stranded') {
    assert.equal(await drive(c, 'enroll'), 3, 'a killed runner keeps its lock')
    unlinkSync(join(c.run, 'running'))
  }

  if (finish === 'save-fails') unlinkSync(join(c.run, 'state.next'))

  const later: number[] = []

  for (let i = 0; i < restarts; i++) later.push(await drive(c, 'enroll'))

  assert.ok(!existsSync(join(c.run, 'running')), 'every live runner released its lock')

  if (shape !== 'stranded') {
    assert.ok(
      [...first, ...later].every((code) => code === 3 || code === 4),
      'refused',
    )

    for (const [name, body] of before) assert.equal(read(c, name), body, name)

    assert.equal(existsSync(join(c.run, 'continuation.json')), before.has('continuation.json'))
    return
  }

  const passed = { crash: 9, refuse: 5, enroll: 0, 'save-fails': 1 }[finish]
  assert.equal(first.filter((code) => code === passed).length, 1, 'one reservation')
  assert.ok(first.every((code) => code === passed || code === 3 || code === 4))
  assert.ok(
    later.every((code) => code === 4),
    'restarts never continue again',
  )
  assertContinued(c, finish)
}

// Every shape and every finish at least once; random runs vary races and restarts. fast-check
// counts these examples within numRuns.
const examples: [Shape, number, Finish, number][] = [
  ['stranded', 3, 'crash', 1],
  ['stranded', 2, 'save-fails', 1],
  ['stranded', 2, 'refuse', 2],
  ['stranded', 3, 'enroll', 1],
  ['codes', 2, 'enroll', 1],
  ['spent', 1, 'enroll', 1],
  ['payment', 1, 'enroll', 1],
  ['later-stage', 1, 'refuse', 1],
  ['idle', 1, 'enroll', 1],
  ['extra-field', 1, 'enroll', 1],
  ['verify-mail', 2, 'enroll', 1],
  ['verify-reference', 1, 'crash', 1],
  ['recent', 2, 'enroll', 1],
  ['continued-without-record', 1, 'enroll', 1],
  ['record-without-continued', 1, 'save-fails', 1],
]

// The real entrypoint, before any network read: wrong invocations change nothing, a used
// continuation stays used, and a continued campaign resumes its later stages bound to the
// original credential.
async function entrypoint(made: string[]) {
  const c = campaign('stranded')
  made.push(c.dir)
  const plain = entry(c, [])
  assert.equal(plain.status, 1)
  assert.equal(plain.err, busyRefusal)
  assert.match(plain.out, /Interrupted write in email; reserved spend: none\./)
  const unknown = entry(c, ['--continue'])
  assert.equal(
    unknown.err,
    'Refused: Unknown argument; the only option is --continue-stranded-email',
  )
  privateFile(c.run, 'verify.mail', 'stale')
  const stale = entry(c, [flag])
  assert.equal(stale.err, 'Refused: Remove mail inputs left from the stranded setup')
  unlinkSync(join(c.run, 'verify.mail'))
  assert.equal(read(c, 'state.json'), c.raw)
  assert.ok(!existsSync(join(c.run, 'continuation.json')))

  // After one continuation the entrypoint refuses another, and still refuses the busy fence.
  assert.equal(await drive(c, 'refuse'), 5)
  assert.equal(entry(c, [flag]).err, 'Refused: Continuation already used')
  assert.equal(entry(c, []).err, busyRefusal)

  // A continued enrollment resumes its later stages without the flag. `verify` waits for mail
  // offline. A checkpoint swapped to another credential or wallet is refused.
  const d = campaign('stranded')
  made.push(d.dir)
  assert.equal(await drive(d, 'enroll'), 0)
  const resumed = entry(d, [])
  assert.equal(resumed.status, 75, resumed.err)
  assert.match(resumed.out, /Waiting for the delivered message in verify\.mail\./)
  assert.equal(entry(d, [flag]).err, 'Refused: Continuation already used')
  const continued = read(d, 'state.json')
  const swapped = JSON.parse(continued)
  swapped.A.credentialId = Buffer.from([9]).toString('base64url')
  unlinkSync(join(d.run, 'state.json'))
  privateFile(d.run, 'state.json', JSON.stringify(swapped))
  assert.equal(entry(d, []).err, 'Refused: Continuation bound to another campaign')
}

test('a stranded email stage continues once across races, crashes and restarts', async () => {
  const made: string[] = []

  try {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...shapes),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom(...finishes),
        fc.integer({ min: 1, max: 2 }),
        async (shape, racers, finish, restarts) => {
          const c = campaign(shape)
          made.push(c.dir)
          await schedule(c, shape, racers, finish, restarts)
        },
      ),
      { seed: Number(process.env.REPLAY_SEED ?? 5293), numRuns: examples.length + 6, examples },
    )
    await entrypoint(made)
  } finally {
    for (const dir of made) rmSync(dir, { recursive: true, force: true })
  }
})
