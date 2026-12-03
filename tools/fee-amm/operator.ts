#!/usr/bin/env -S node --import tsx

// Online host. Uses the operator API, never a treasury key. No automatic signing or resubmission.
import { readPrivate, writePrivate } from '../../chain/bootstrap/files.ts'
import { initialize } from '../../server/admin/amm-journal.ts'
import { amountUnits, need, pins, verifyInstruction } from '../../server/admin/amm-policy.ts'
import { system } from '../../shared/runtime/index.ts'

export async function operator(args: string[]) {
  const [cmd, ...rest] = args

  if (cmd === 'init' && rest.length === 1) return initialize(rest[0]!)

  const origin = process.env.ORIGIN,
    cookiePath = process.env.OPERATOR_SESSION_FILE
  need(origin && cookiePath, 'Configure origin and private operator session file')
  const url = new URL(origin)
  need(
    url.origin === origin &&
      (url.protocol === 'https:' || origin === 'http://localhost:' + url.port),
    'Expected exact HTTPS origin or localhost',
  )
  const cookie = readPrivate(cookiePath, 128).trim()
  need(/^__Host-demousd-admin=[A-Za-z0-9_-]{43}$/.test(cookie), 'Wrong operator session format')

  async function request(path: string, body?: Record<string, unknown>) {
    const result = await fetch(origin + '/api/admin/fee-amm/' + path, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(45_000),
      headers: { Origin: origin!, Cookie: cookie, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET',
      ...(body && { body: JSON.stringify(body) }),
    })
    need(result.ok, 'Operator request refused')
    return result.json()
  }

  if (cmd === 'pool' && rest.length === 0) {
    console.log(await request('pool'))
    return
  }

  const [id, amount, out] = rest
  need(
    id && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id),
    'Expected stable operation UUID',
  )

  if ((cmd === 'mint' || cmd === 'rebalance') && rest.length === 3) {
    const units = amountUnits(amount)
    need(units <= 100_000n, 'Driver maximum is 0.1 token')
    await request('preview', { id, kind: cmd, amount })
    const doc = await request(id + '/instruction')
    const p = pins(system.files, new URL('../../chain/manifests/moderato.json', import.meta.url))
    verifyInstruction(p, doc, Date.now() / 1000)
    need(
      doc.intent.id === id && doc.intent.kind === cmd && doc.intent.amountUnits === String(units),
      'Wrong review',
    )
    writePrivate(out!, JSON.stringify(doc))
    console.log('Review saved; transfer only the instruction to the offline treasury.')
    return
  }

  if (cmd === 'submit' && rest.length === 2) {
    const bytes = readPrivate(rest[1]!, 4098).trim()
    need(/^0x76(?:[\da-f]{2}){100,2046}$/i.test(bytes), 'Expected signed transaction, not a key')
    const result = await request(id + '/submit', { bytes })
    console.log(result.state, result.hash)
    return
  }

  if (cmd === 'status' && rest.length === 1) {
    const result = await request(id + '/status')
    console.log(result.state, result.hash, result.proof, result.notice ?? '')
    return
  }

  throw new Error('Unknown command')
}

if (import.meta.main) {
  process.umask(0o077)
  operator(process.argv.slice(2)).catch(() => {
    console.error('Refused or unavailable. Check private files and status before retrying.')
    process.exitCode = 1
  })
}
