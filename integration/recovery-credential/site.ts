import assert from 'node:assert/strict'
import type { CDPSession, Page } from '@playwright/test'
import {
  recoveryCeremonies,
  type CeremonyAuthority,
  type PendingCeremony,
} from '../../server/recovery-credential/index.ts'
import { system } from '../../shared/runtime/index.ts'

export const origin = 'https://demousd.example'
export const headers = new Headers({ Host: new URL(origin).host, Origin: origin })

// A single operation slot, not a production store. A step may be issued again while it is the
// latest one (a cancelled prompt asks again), which replaces its challenge; an earlier step never
// reopens, and each issued challenge is taken at most once.
export function service(configuredOrigin = origin, entropy = system.entropy) {
  let lastStep = -1
  let slot: PendingCeremony | null = null
  let now = 42_000
  let advanceMs = 0
  const authority: CeremonyAuthority = {
    async issue(pending) {
      const step = Number(pending.replayContext)

      if (!Number.isSafeInteger(step) || step < lastStep) return false

      slot = { ...pending }
      lastStep = step
      return true
    },
    async takeOnce(id, replay) {
      if (!slot || slot.operationId !== id || slot.replayContext !== replay) return null

      const taken = slot
      slot = null
      return taken
    },
  }
  const api = recoveryCeremonies(configuredOrigin, authority, {
    ...system,
    entropy,
    clock: { ...system.clock, now: () => now },
    scheduler: {
      ...system.scheduler,
      async external(_label, work) {
        const result = await work()
        now += advanceMs
        return result
      },
    },
  })
  return {
    ...api,
    advanceDuringVerification(ms: number) {
      advanceMs = ms
    },
  }
}

// Bundle the actual wallet adapter, recovery client and UI. Only the HTTPS transport is local;
// Chromium still enforces RP scope and produces the native create/get responses.
export async function buildDriver() {
  const { build } = await import('vite')
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: 'integration/recovery-credential/browser.tsx',
        name: 'RecoveryFixture',
        formats: ['iife'],
      },
    },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  })
  const output = Array.isArray(bundle) ? bundle[0] : bundle
  assert.ok(output && 'output' in output)
  const script = output.output.find((file) => file.type === 'chunk' && file.isEntry)
  assert.ok(script && script.type === 'chunk')
  return script.code
}

export async function serveBrowser(page: Page) {
  const code = await buildDriver()
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())

    if (url.origin !== origin && url.origin !== 'https://other.demousd.example') return route.abort()

    if (url.pathname === '/driver.js') {
      return route.fulfill({ contentType: 'application/javascript', body: code })
    }

    if (url.pathname !== '/') return route.abort()

    return route.fulfill({
      contentType: 'text/html',
      body: '<div id="root"></div><script src="/driver.js"></script>',
    })
  })
  await page.goto(origin)
}

export async function authenticator(cdp: CDPSession, transport: 'internal' | 'usb') {
  return (
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport,
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,

        // The backup key ('usb' here) signs as a synced passkey does, with the backup-eligible
        // and backed-up flags set: real backup keys live in password managers.
        defaultBackupEligibility: transport === 'usb',
        defaultBackupState: transport === 'usb',
      },
    })
  ).authenticatorId
}
