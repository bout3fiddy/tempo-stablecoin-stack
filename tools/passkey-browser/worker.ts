import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { chromium } from '@playwright/test'
import { chromiumArgs } from '../local-journey/browser.ts'
import { walletBundle } from './assets.ts'
import { ceremony } from './ceremony.ts'
import type { Stage } from './supervise.mjs'
import { disposableDatabase, site } from './site.ts'

// Private subprocess of run.mjs. Its owner filters the environment and discards stdio.
const stage = (name: Stage) => process.send?.(name)

async function run() {
  assert.ok(process.send && process.env.PASSKEY_BROWSER_WORKER === '1')

  // Migrate the in-memory database while the bundle builds. Each failure still reports its own
  // stage: the database result (or refusal) is taken only after the 'database' stage.
  const database = Promise.resolve().then(disposableDatabase)
  database.catch(() => undefined)
  stage('bundle')
  const assets = await walletBundle().catch(async (error: unknown) => {
    await database.then(({ close }) => close(), () => undefined)
    throw error
  })
  stage('database')
  const { db, close } = await database

  try {
    stage('loopback')
    const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 })
    server.maxConnections = 16

    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const addr = server.address()
      assert.ok(addr && typeof addr !== 'string' && addr.address === '127.0.0.1')
      const origin = `http://localhost:${addr.port}`
      const { app, ticket } = site(db, origin, assets)
      server.on('request', getRequestListener(app.fetch, { overrideGlobalObjects: false }))
      stage('chromium')
      const browser = await chromium
        .launch({
          chromiumSandbox: true,
          headless: true,
          timeout: 20_000,
          args: chromiumArgs(origin),
          env: {
            HOME: process.env.HOME!,
            TMPDIR: process.env.TMPDIR!,
            PATH: process.env.PATH!,
            LANG: 'en_US.UTF-8',
          },
        })
        .catch((error: unknown) => {
          if (error instanceof Error && error.message.includes("Executable doesn't exist")) {
            stage('missing pinned Chromium')
          }

          throw error
        })

      try {
        stage('initial state')
        await ceremony(browser, origin, ticket, assets, db, stage)
      } finally {
        await browser.close()
      }
    } finally {
      if (server.listening) {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closed
      }
    }
  } finally {
    await close()
  }
}

// Playwright's exit hook synchronously kills its owned Chromium process group. The parent
// deletes the private HOME/TMPDIR after exit; the listener and in-memory DB die with this process.
const stop = () => process.exit(143)
process.once('message', stop)
process.once('disconnect', stop)
process.once('SIGHUP', stop)
process.once('SIGTERM', stop)
process.once('SIGINT', () => process.exit(130))

try {
  await run()
  stage('complete')
} catch {
  process.exitCode = 1
} finally {
  process.off('message', stop)
  process.off('disconnect', stop)

  if (process.connected) process.disconnect()
}
