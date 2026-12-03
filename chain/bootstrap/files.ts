import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, Stop } from './policy.ts'

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))

export function privateDir(input: string) {
  const dir = resolve(input)
  check(realpathSync(dir) === dir, 'Use a physical private directory (no symlinks)')
  check(dir !== root && !dir.startsWith(root + sep), 'Private storage must be outside checkout')
  const stat = statSync(dir)
  check(stat.isDirectory() && stat.uid === process.getuid!(), 'Wrong private directory owner')
  check((stat.mode & 0o077) === 0, 'Private directory must be mode 0700')
  return dir
}

export function privateBytes(path: string, max: number) {
  privateDir(dirname(path))
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!(), 'Unsafe input file')
    check((stat.mode & 0o077) === 0 && stat.size > 0 && stat.size <= max, 'Input mode or size')
    const buf = Buffer.alloc(stat.size)
    check(readSync(fd, buf) === stat.size, 'Incomplete private input')
    return buf
  } finally {
    closeSync(fd)
  }
}

export function readPrivate(path: string, max = 131072) {
  return privateBytes(path, max).toString('utf8')
}

export function writePrivate(path: string, text: string) {
  writeBytes(path, text + '\n')
}

export function writeBytes(path: string, bytes: string | Buffer) {
  privateDir(dirname(path))
  const fd = openSync(path, 'wx', 0o600)

  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }

  syncDirectory(dirname(path))
}

export function syncDirectory(path: string) {
  const directory = openSync(path, 'r')

  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

export const json = (x: unknown) =>
  JSON.stringify(x, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)

// Exact local planner diagnostics only. Never print nested RPC causes, parameters or stack traces.
const local = [
  'RPC is not Moderato',
  'Moderato only',
  'five distinct actors required',
  'stale finalized head or incorrect host clock',
  'missing finalized fee recipient',
  'validator has no explicit fee route',
  'unexpected validator fee route',
  'unusable gas token',
  'noncanonical receipt',
  'wrong factory caller',
  'expected one native TokenCreated',
  'unexpected factory creation arguments',
  'wrong factory-derived address',
  'expected direct CREATE',
  'unexpected controller init code',
  'missing code',
  'unexpected controller binding',
  'unexpected token metadata',
  'unexpected role administrator',
  'invalid checkpoint file',
  'incomplete checkpoint file',
  'oversized role checkpoint',
  'untrusted role checkpoint',
  'wrong checkpoint identity',
  'invalid checkpoint heights',
  'invalid checkpoint candidates',
  'invalid role history interval',
  'wrong checkpoint deployment or height',
  'role scan behind: run checkpoint command',
  'noncanonical role checkpoint',
  'too many role updates; reconcile',
  'incomplete role event',
  'too many role participants; reconcile',
  'page changed',
  'invalid controller verifier output',
  'invalid creation bytecode',
  'unexpected bootstrap issuer',
  'invalid validator-side liquidity',
  'TIP-1035 discovery failed',
  'unknown FeeManager account code: cannot establish native dispatch',
  'reconcile existing AMM allowance',
  'insufficient treasury inventory/gas',
  'expected positive simulated LP shares',
  'unexpected LP transaction',
  'unexpected LP call',
  'expected one Fee AMM mint',
  'unexpected Fee AMM mint terms',
  'unexpected approval in LP receipt',
  'missing matching validator token pull',
  'residual allowance at LP receipt',
  'missing finalized LP shares or reserve',
  'invalid salt: expected bytes32',
  'invalid plan anchor: expected bytes32',
  'invalid key file: expected bytes32',
  'invalid checkpoint blockHash: expected bytes32',
  'controller verification failed; run .venv/bin/python -I -B contracts/build.py --verify',
]

export function diagnostic(e: unknown) {
  if (e instanceof Stop) return e.message

  if (e instanceof SyntaxError) return 'Invalid JSON: check the private input and planner output'

  if (e instanceof Error) {
    if ('code' in e && e.code === 'EEXIST') return 'Output already exists; do not overwrite'

    if ('code' in e && e.code === 'ENOENT') return 'Missing private file or directory'

    const known = local.find((message) => message === e.message)

    if (known) return known

    if (
      /^(invalid|zero) (admin|deployer|treasury|sponsor|issuer|validatorToken) address$/.test(
        e.message,
      )
    )
      return 'Invalid setup account or validator token address'

    if (
      ['maxFeeUnits', 'minGas', 'minReserve', 'minSponsor', 'liquidityUnits'].some(
        (field) => e.message === `invalid ${field}: expected positive bounded decimal units`,
      )
    )
      return 'Invalid setup budget: use positive bounded decimal units'
  }

  return 'Bootstrap stopped: check input, storage and RPC (details redacted)'
}

export function failure(e: unknown) {
  console.error(diagnostic(e))
  process.exitCode = 1
}
