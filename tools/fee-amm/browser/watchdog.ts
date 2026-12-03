import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { Worker } from 'node:worker_threads'
import type { BrowserServer } from '@playwright/test'

type BrowserOwner = Pick<BrowserServer, 'close' | 'kill' | 'wsEndpoint'>

// CLI main thread only. Never depend on the test thread to handle cancellation or close Chromium.
export async function supervise(
  worker: Worker,
  launch: (origin: string) => Promise<BrowserOwner>,
  deadlineMs: number,
) {
  let browser: BrowserOwner | undefined
  let passed = false
  const stop = (code: number) => {

    // The locked Playwright launcher also synchronously kills its POSIX group on process exit,
    // including during launch, before a BrowserServer handle has been returned.
    try {
      void browser?.kill()
    } finally {
      process.exit(code)
    }
  }
  const timer = setTimeout(() => {
    console.error('Fee AMM browser watchdog: deadline exceeded')
    stop(124)
  }, deadlineMs)
  const interrupt = () => stop(130)
  const terminate = () => stop(143)
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', terminate)

  async function serve() {
    const [origin] = await once(worker, 'message')
    assert.equal(typeof origin, 'string')
    browser = await launch(origin)
    const finished = once(worker, 'message')
    worker.postMessage(browser.wsEndpoint())
    assert.deepEqual(await finished, ['passed'])
    passed = true
    return browser
  }

  try {
    const exited = once(worker, 'exit').then(([code]) => {
      assert.equal(code, 0)
      assert.ok(passed, 'Worker exited without completing the browser assertions and cleanup')
    })
    const [owner] = await Promise.all([serve(), exited])
    await owner.close()
  } catch (error) {
    console.error(error)
    stop(1)
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}
