import { tmpdir } from 'node:os'
import { isMainThread, Worker } from 'node:worker_threads'
import { tsImport } from 'tsx/esm/api'
import { supervise } from './watchdog.ts'

if (isMainThread) {

  // Load the browser driver while the worker starts; only the launch must wait for its origin.
  const driver = Promise.all([import('@playwright/test'), import('../../local-journey/browser.ts')])
  driver.catch(() => undefined) // Rethrown where the launch awaits it.
  await supervise(
    new Worker(new URL(import.meta.url)),
    async (origin) => {
      const [{ chromium }, { chromiumArgs }] = await driver
      return chromium.launchServer({
        host: '127.0.0.1',
        chromiumSandbox: true,
        headless: true,
        timeout: 20_000,
        env: { PATH: process.env.PATH ?? '', LANG: 'en_US.UTF-8', TMPDIR: tmpdir() },
        args: chromiumArgs(origin),
      })
    },
    // Hang protection only: under the full push gate on a loaded machine a healthy run took over
    // 90 s. Stay inside the gate's 240 s lane limit so this watchdog, not the gate, kills Chromium.
    210_000,
  )
  console.log('PASS: Chromium Fee AMM operator regression (synthetic chain)')
  process.exit(0)
} else {

  // Register the TS/TSX loader in this worker, not just the main thread.
  await tsImport('./operator.chromium.ts', import.meta.url)
}
