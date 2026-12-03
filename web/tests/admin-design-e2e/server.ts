// Fixture server for the admin design suite, started by playwright.config.ts. It serves this
// checkout's real dashboard documents, stylesheet and scripts with the production CSP from
// web/admin/page.ts, over invented report data (fixtures.ts). No ledger, chain, signer or wallet
// is reachable: the event streams only ask to retry later and the demo top-up API is answered
// per test inside the browser (management.spec.ts).
//
//   /admin?audience=operator|public|demo&report=backed|shortfall|unavailable&live=healthy|strained
import { createServer } from 'node:http'
import { csp, css, liveScript, login, signInScript, tabsScript } from '../../admin/page'
import { demoDocument, topUpScript } from './demo'
import {
  backing,
  dashboard,
  directory,
  holderDetail,
  live,
  report,
  type LiveKind,
  type ReportKind,
} from './fixtures'

const port = Number(process.env.ADMIN_DESIGN_PORT ?? 4410)
const reports: ReportKind[] = ['backed', 'shortfall', 'unavailable']
const lives: LiveKind[] = ['healthy', 'strained']
const holderPath = /^\/admin\/holders\/(0x[0-9a-fA-F]{40})$/

type Reply = [status: number, type: string, body: string]

const html = (body: string): Reply => [200, 'text/html; charset=utf-8', body]
const script = (body: string): Reply => [200, 'text/javascript; charset=utf-8', body]
const missing: Reply = [404, 'text/plain; charset=utf-8', 'Not found']

/** The dashboard the query asks for; unknown values fall back to the healthy, backed report. */
function document(query: URLSearchParams): Reply {
  const kind = reports.find((k) => k === query.get('report')) ?? 'backed'
  const funding = lives.find((k) => k === query.get('live')) ?? 'healthy'
  const audience = query.get('audience')
  const r = report(kind)
  const l = live(funding)

  if (audience === 'demo') return html(demoDocument(r, l))

  return html(dashboard(audience === 'public' ? 'public' : 'operator', r, l))
}

function reply(path: string, query: URLSearchParams): Reply {
  if (path === '/admin') return document(query)

  if (path === '/admin/page.css' || path === '/operator/page.css')
    return [200, 'text/css; charset=utf-8', css]

  if (path === '/admin/tabs.js') return script(tabsScript)

  if (path === '/admin/live.js') return script(liveScript)

  if (path === '/admin/top-ups.js') return script(topUpScript)

  if (path === '/operator/sign-in.js') return script(signInScript)

  if (path === '/operator') return html(login)

  // Where the public dashboards' Sign out link leads; the real landing page is the wallet's.
  if (path === '/')
    return html(
      '<!doctype html><html lang="en"><meta charset="utf-8"><title>demoUSD</title>' +
        '<h1>Landing fixture</h1></html>',
    )

  // Live updates stay quiet: one retry hint, an hour away.
  if (path === '/admin/events' || path === '/api/admin/events')
    return [200, 'text/event-stream', 'retry: 3600000\n\n']

  if (path === '/admin/report') return html(backing(report('backed'), live('healthy')))

  if (path === '/admin/holders' && query.get('at')) return html(directory(query.get('after')))

  const wallet = holderPath.exec(path)?.[1]

  if (wallet) return html(holderDetail(wallet))

  if (path === '/favicon.ico') return [204, 'text/plain; charset=utf-8', '']

  return missing
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end()
    return
  }

  let status: number, type: string, body: string

  try {
    ;[status, type, body] = reply(url.pathname, url.searchParams)
  } catch (error) {
    console.error(error)
    ;[status, type, body] = [500, 'text/plain; charset=utf-8', 'Fixture failed']
  }

  res.writeHead(status, {
    'Content-Type': type,
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
  })
  res.end(req.method === 'HEAD' ? undefined : body)
}).listen(port, 'localhost', () => console.log(`Admin design fixtures: http://localhost:${port}`))
