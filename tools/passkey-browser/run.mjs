import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { supervise } from './supervise.mjs'

// This parent never imports the browser, application or database. Only the browser cache path
// crosses from the real home directory into the disposable worker.
process.umask(0o077)
const cache =
  process.platform === 'darwin'
    ? join(homedir(), 'Library/Caches')
    : process.env.XDG_CACHE_HOME || join(homedir(), '.cache')

try {
  const failure = await supervise(
    (scratch) =>
      spawn(process.execPath, ['--import', 'tsx', 'tools/passkey-browser/worker.ts'], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          PATH: process.env.PATH,
          HOME: scratch,
          TMPDIR: scratch,
          PASSKEY_BROWSER_WORKER: '1',
          PLAYWRIGHT_BROWSERS_PATH:
            process.env.PLAYWRIGHT_BROWSERS_PATH || join(cache, 'ms-playwright'),
        },
      }),

    // About 20 s alone with a cold build; a loaded push-gate host has taken over 80 s.
    180_000,
  )

  if (failure) {
    console.error(`FAIL: passkey browser (${failure})`)
    process.exitCode = 1
  } else {
    console.log('PASS: virtual passkey registration, logout, rejected proof and same-wallet return')
  }
} catch {
  console.error('FAIL: passkey browser supervisor')
  process.exitCode = 1
}
