import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { privateDir, privateBytes, writeBytes } from './files.ts'
import { check } from './policy.ts'

const limit = 64 * 1024 * 1024
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function clean(path: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    check(!existsSync(path + suffix), 'SQLite sidecar present: reconcile before copying')
  }
}

// Single custodian, closed database. Submit independently compares the snapshot under write lock.
export function backup(home: string, out: string) {
  const dir = privateDir(home)
  check(privateDir(dirname(out)) !== dir, 'Use separate encrypted backup storage')
  const path = join(dir, 'bootstrap.sqlite')
  clean(path)
  const bytes = privateBytes(path, limit)
  writeBytes(out, bytes)
  clean(path)
  check(privateBytes(out, limit).equals(bytes), 'Backup readback mismatch')
  return digest(bytes)
}

export function checkBackup(path: string, backupPath: string, locked?: DatabaseSync) {
  check(privateDir(dirname(backupPath)) !== dirname(resolve(path)), 'Independent backup required')
  clean(path)
  clean(backupPath)
  const live = lstatSync(path),
    copy = lstatSync(backupPath)
  check(live.ino !== copy.ino || live.dev !== copy.dev, 'Backup aliases live journal')
  check(live.size <= limit && (!locked || locked.isTransaction), 'Invalid journal snapshot')

  // Never open/close another fd on a locked SQLite file: that can release POSIX locks.
  const bytes = locked ? locked.serialize() : privateBytes(path, limit)
  check(
    privateBytes(backupPath, limit).equals(bytes),
    'Backup differs from current journal; stop and reconcile',
  )
}

export function restore(home: string, from: string, trustedDigest: string) {
  const dir = privateDir(home)
  check(readdirSync(dir).length === 0, 'Restore only into a new empty private directory')
  const bytes = privateBytes(from, limit)
  check(digest(bytes) === trustedDigest, 'Snapshot differs from independently recorded digest')
  writeBytes(join(dir, 'bootstrap.sqlite'), bytes)
  checkBackup(join(dir, 'bootstrap.sqlite'), from)
}
