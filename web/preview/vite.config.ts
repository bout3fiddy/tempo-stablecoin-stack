// Design preview server: the real wallet (web/index.html + main.tsx) on a mock API.
// Run `npm run preview` in web/ or `npx vite --config web/preview/vite.config.ts` from the root.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { pin, preview } from './mock'

const web = fileURLToPath(new URL('..', import.meta.url))
const repo = fileURLToPath(new URL('../..', import.meta.url))

// PREVIEW_LAN=1 serves over HTTPS on every interface (port 4318) so a phone on the same network
// can open it: the wallet needs a secure context (Web Locks, crypto.randomUUID). Uses the
// git-ignored self-signed pair in preview/.cert/ (see README). Passkeys stay stubbed.
const lan = process.env.PREVIEW_LAN === '1'
const cert = fileURLToPath(new URL('./.cert/', import.meta.url))

if (lan && !existsSync(`${cert}lan.pem`)) throw new Error(`Create ${cert}lan.{key,pem} first`)

export default defineConfig({
  root: web,
  define: { 'import.meta.env.VITE_DEMOUSD_DEPLOYMENT': JSON.stringify(JSON.stringify(pin)) },

  // Passkeys bind to the hostname, so serve on localhost only; 3000 belongs to the live service.
  server: {
    host: lan ? '0.0.0.0' : 'localhost',
    port: lan ? 4318 : 4317,
    strictPort: true,
    ...(lan && {
      https: { key: readFileSync(`${cert}lan.key`), cert: readFileSync(`${cert}lan.pem`) },
    }),
    fs: { allow: [repo, realpathSync(`${repo}/node_modules`)] },
  },
  plugins: [preview()],
})
