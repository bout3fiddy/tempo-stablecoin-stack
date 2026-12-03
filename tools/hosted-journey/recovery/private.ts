import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check } from '../../local-journey/safety.ts'

const repository = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
const budget = 48 * 1024

export function privateDirectory(path: string) {
  const dir = realpathSync(path)
  const stat = lstatSync(dir)
  check(
    dir === resolve(path) && dir !== repository && !dir.startsWith(repository + sep),
    'Use a canonical directory outside the repository',
  )
  check(
    stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700,
    'Directory must be owner-only',
  )
  return dir
}

export function privateInput(dir: string, name: string, limit = budget): string | undefined {
  let fd: number

  try {
    fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined

    throw error
  }

  try {
    const s = fstatSync(fd)
    check(
      s.isFile() &&
        s.uid === process.getuid?.() &&
        s.nlink === 1 &&
        (s.mode & 0o777) === 0o600 &&
        s.size > 0 &&
        s.size <= limit,
      'Unsafe private input',
    )
    const bytes = Buffer.alloc(s.size + 1)
    check(readSync(fd, bytes) === s.size, 'Private input changed')
    return bytes.toString('utf8', 0, s.size).trim()
  } finally {
    closeSync(fd)
  }
}

// The lock survives a killed process. Never automatically reclaim it or retry an uncertain write.
export function exclusive(dir: string) {
  const lock = join(dir, 'running')
  closeSync(openSync(lock, 'wx', 0o600))
  const directory = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)

  function save(state: object) {
    const data = Buffer.from(JSON.stringify(state))
    check(data.length <= budget, 'Private checkpoint too large')
    const temp = join(dir, 'state.next')
    const fd = openSync(temp, 'wx', 0o600)

    try {
      check(writeSync(fd, data) === data.length, 'Short checkpoint write')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    renameSync(temp, join(dir, 'state.json'))
    fsyncSync(directory)
  }

  // Write-once private evidence. An existing file means the run already finished; never overwrite.
  function record(name: string, value: object) {
    const data = Buffer.from(JSON.stringify(value, null, 2) + '\n')
    check(/^[a-z]+\.json$/.test(name) && data.length <= budget, 'Invalid private record')
    const fd = openSync(join(dir, name), 'wx', 0o600)

    try {
      check(writeSync(fd, data) === data.length, 'Short record write')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    fsyncSync(directory)
  }

  return {
    save,
    record,
    close() {
      unlinkSync(lock)
      closeSync(directory)
    },
  }
}
