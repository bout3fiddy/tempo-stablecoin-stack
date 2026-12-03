import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { address, hex, record, uint } from '../../web/values.ts'

export class Refusal extends Error {}

export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Refusal(message)
}

export function localOrigin(raw: string | undefined) {
  check(
    raw && /^https?:\/\/localhost(:[1-9]\d{0,4})?$/.test(raw),
    'Explicit localhost origin required',
  )
  check(raw === new URL(raw).origin, 'Expected canonical localhost origin')
  return raw
}

export function checkBrowserEnvironment(env: NodeJS.ProcessEnv) {
  const unsafe = /^(selenium_|pw|playwright_|npm_config_pw|npm_package_config_pw)/i
  check(
    !Object.keys(env).some(
      (k) => env[k] && unsafe.test(k) && k !== 'PWD' && k !== 'PLAYWRIGHT_BROWSERS_PATH',
    ),
    'Disable browser automation overrides',
  )
  check(
    !env.DEBUG &&
      !env.NODE_OPTIONS &&
      !env.NODE_DEBUG &&
      !env.SSLKEYLOGFILE &&
      !env.NODE_USE_ENV_PROXY &&
      env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
    'Disable debugging, TLS overrides and protocol logging',
  )
}

export function options(env: NodeJS.ProcessEnv) {
  const sendOnly = env.JOURNEY_LIVE === 'moderato-42431-deposit10-send1'
  check(
    sendOnly || env.JOURNEY_LIVE === 'moderato-42431-deposit10-send1-redeem3',
    'Live opt-in required',
  )
  checkBrowserEnvironment(env)
  const origin = localOrigin(env.APP_ORIGIN)
  const revision = env.JOURNEY_BUILD
  check(revision && /^[a-f0-9]{40}$/.test(revision), 'Expected service build commit')
  const dir = env.JOURNEY_RUN_DIR
  const manifest = env.MANIFEST_PATH
  check(dir && isAbsolute(dir) && manifest && isAbsolute(manifest), 'Absolute paths required')
  return { origin, revision, dir, manifest, sendOnly }
}

export const explorer = 'https://explore.testnet.tempo.xyz'

export function readManifest(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.size > 0 && stat.size <= 512_000, 'Invalid manifest size')
    const bytes = Buffer.alloc(stat.size + 1)
    check(readSync(fd, bytes) === stat.size, 'Manifest changed')
    const body = bytes.subarray(0, stat.size)
    const m = record(JSON.parse(body.toString('utf8')))
    check(
      m.ready === true &&
        m.schemaVersion === 1 &&
        m.chainId === 42431 &&
        m.decimals === 6 &&
        m.explorerBase === explorer,
      'Expected published Moderato deployment',
    )
    const pins = {
      token: address(m.token),
      controller: address(m.controller),
      sponsor: address(m.sponsor),
      issuer: address(record(m.state).issuer),
      feeToken: address(record(m.feeRoute).validatorToken),
    }
    check(new Set(Object.values(pins)).size === 5, 'Overlapping deployment roles')
    return {
      ...pins,
      block: uint(m.blockNumber),
      blockHash: hex(m.blockHash, 32),
      digest: createHash('sha256').update(body).digest('hex'),
    }
  } finally {
    closeSync(fd)
  }
}

export type Pins = ReturnType<typeof readManifest>

// Permanent exclusive creation is both the lock and the tombstone. Never truncate or resume.
export function createJournal(dir: string) {
  const directory = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  let fd: number

  try {
    const stat = fstatSync(directory)
    check(
      stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0,
      'Private directory required',
    )
    fd = openSync(join(dir, 'journey.jsonl'), 'wx', 0o600)
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }

  let count = 0

  // Callers project fixed records, never pass an Error, DTO, environment or browser object.

  function append(event: string, data: object = {}) {
    const json =
      JSON.stringify({ time: new Date().toISOString(), event, ...data }, (_, v) =>
        typeof v === 'bigint' ? v.toString() : v,
      ) + '\n'
    const bytes = Buffer.from(json)
    check(++count <= 100 && bytes.length <= 4096, 'Journal budget exceeded')
    check(writeSync(fd, bytes) === bytes.length, 'Incomplete journal write')
    fsyncSync(fd)
  }

  return { append, close: () => closeSync(fd) }
}

export type Journal = ReturnType<typeof createJournal>

export async function boundedJson(response: Response, limit: number): Promise<unknown> {
  check(
    response.ok && response.body && Number(response.headers.get('content-length')) <= limit,
    'Read unavailable or too large',
  )
  const reader = response.body.getReader()
  const bytes = Buffer.alloc(limit)
  let size = 0

  try {
    for (let i = 0; i < 4096; i++) {
      const chunk = await reader.read()

      if (chunk.done) return JSON.parse(bytes.toString('utf8', 0, size))

      check(size + chunk.value.length <= limit, 'Response exceeds byte budget')
      bytes.set(chunk.value, size)
      size += chunk.value.length
    }

    throw new Error('Too many chunks')
  } finally {
    await reader.cancel()
  }
}
