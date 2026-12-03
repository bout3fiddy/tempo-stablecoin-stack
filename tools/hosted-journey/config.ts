import { isAbsolute } from 'node:path'
import { chromiumArgs } from '../local-journey/browser.ts'
import {
  check,
  checkBrowserEnvironment,
  localOrigin,
  readManifest,
} from '../local-journey/safety.ts'

// The public wallet, or the local stack (local/compose.yaml) when JOURNEY_ORIGIN names its exact
// http://localhost:PORT origin. `./deploy.sh journey` supplies the rest from its deploy state.
const hosted = 'https://demousd.example'
export const origin = process.env.JOURNEY_ORIGIN ? localOrigin(process.env.JOURNEY_ORIGIN) : hosted

export function options(env: NodeJS.ProcessEnv) {
  checkBrowserEnvironment(env)
  const dir = env.JOURNEY_RUN_DIR
  const build = env.JOURNEY_BUILD
  const manifest = env.MANIFEST_PATH
  check(dir && isAbsolute(dir) && manifest && isAbsolute(manifest), 'Absolute paths required')
  check(build && /^[a-f0-9]{40}$/.test(build), 'Service revision required')
  return { dir, build, pins: readManifest(manifest) }
}

export async function launch() {
  const { chromium } = await import('@playwright/test')
  return chromium.launch({
    headless: true,
    chromiumSandbox: true,
    timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', LANG: 'en_US.UTF-8' },
    args:
      origin === hosted
        ? [
            '--no-first-run',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-quic',
            '--proxy-server=http://127.0.0.1:1',
            `--proxy-bypass-list=<-loopback>;${origin}:443`,
            '--host-resolver-rules=MAP * ^NOTFOUND, EXCLUDE demousd.example',
            '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          ]
        : chromiumArgs(origin),
  })
}
