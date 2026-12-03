// UI test server: serves the production wallet bundle (web/vite.config.ts) over the preview mock
// (web/preview/mock.ts). Run by Playwright's webServer; never part of the product. Every server of
// the same sources shares one build (web/tests/bundle.ts): the gate's desktop, phone and journey
// lanes start theirs at once.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { pin, prepareDocument, respond } from '../../preview/mock'
import { walletDir } from '../bundle'

const port = Number(process.env.UI_PORT ?? 4400)
const outDir = await walletDir({ pin })

const index = await readFile(join(outDir, 'index.html'), 'utf8')
const wallet =
  /^\/(?:activity|settings|recover|deposit|send|receive|redeem|pay\/[A-Za-z0-9_-]{22})?\/?$/
const types: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
}

createServer(async (req, res) => {
  try {
    if (await respond(req, res)) return

    const url = new URL(req.url ?? '/', 'http://localhost')
    res.setHeader('Cache-Control', 'no-store')

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405
      res.end()
      return
    }

    const file = normalize(join(outDir, url.pathname))

    if (url.pathname.startsWith('/assets/') && file.startsWith(outDir)) {
      const body = await readFile(file).catch(() => null)

      if (body) {
        res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream')
        res.end(body)
        return
      }
    }

    if (url.pathname === '/favicon.ico') {
      res.statusCode = 204
      res.end()
      return
    }

    // Every other path is the app, as server/main/app.ts serves it: wallet paths load it, and
    // any unknown path loads it with a 404 status so it renders its own not-found page.
    const { cookie, script } = prepareDocument(req.url ?? '/')

    if (cookie) res.setHeader('Set-Cookie', cookie)

    const knownPath = wallet.test(url.pathname) || /^\/(?:recover\/action|recovery\/mail)\/?$/.test(url.pathname)
    res.statusCode = knownPath ? 200 : 404
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(script ? index.replace('<head>', `<head><script>${script}</script>`) : index)
  } catch {
    res.statusCode = 500
    res.end()
  }
}).listen(port, 'localhost', () => console.log(`UI test server: http://localhost:${port}`))
