import assert from 'node:assert/strict'
import { walletFiles } from '../../web/tests/bundle.ts'
import { pin, type Assets } from './site.ts'

// The wallet without its Vite config, env files or public directory, built once per content and
// shared with later runs (web/tests/bundle.ts).
export async function walletBundle(): Promise<Assets> {
  const built = await walletFiles({
    pin,
    configFile: false,
    envDir: false,
    envPrefix: [],
    publicDir: false,
  })
  const assets = new Map<string, string | Uint8Array<ArrayBuffer>>()

  for (const [name, data] of built) {
    const path = name === '/index.html' ? '/' : name
    const font = /^\/assets\/[\w.-]+\.(woff2|otf)$/.test(path)
    const icon = /^\/assets\/favicon-[\w-]+\.svg$/.test(path)
    assert.ok(path === '/' || font || icon || /^\/assets\/[\w.-]+\.(css|js)$/.test(path))

    // Fonts stay bytes (the wallet's typeface); everything else is text.
    assets.set(path, font ? Uint8Array.from(data) : data.toString('utf8'))
  }

  assert.ok(assets.has('/') && assets.size <= 64)
  return assets
}
