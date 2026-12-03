import assert from 'node:assert/strict'
import { fixedCredentials, authorization } from '../../server/pool-funding/aws.ts'
import type { SesDeps } from '../../server/recovery-mail/ses.ts'

const credentials = {
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
  sessionToken: 'fixture',
  expiresAt: null,
}
const host = 'email.eu-north-1.amazonaws.com'

/** A recipient reads both parts from the signed SES wire body, never from a helper's token. */
export function readLink(mime: string, recipient: string) {
  assert.ok(mime.includes(`\r\nTo: ${recipient}\r\n`))
  const boundary = mime.match(/boundary="([^"\r\n]+)"/)?.[1]
  assert.ok(boundary)
  const [, plain, html, end] = mime.split(`\r\n--${boundary}`)
  assert.equal(end, '--\r\n')

  function read(part: string | undefined, type: string) {
    const [headers, body] = (part ?? '').split('\r\n\r\n')
    assert.ok(headers?.includes(`Content-Type: text/${type}; charset=UTF-8`))
    assert.ok(headers?.includes('Content-Transfer-Encoding: base64'))
    assert.ok(body?.split('\r\n').every((line) => /^[A-Za-z0-9+/=]{1,76}$/.test(line)))
    return Buffer.from(body!, 'base64').toString('utf8')
  }

  const text = read(plain, 'plain')
  const markup = read(html, 'html')
  const url = text.match(/https:\/\/\S+/)?.[0]
  assert.ok(url && markup.includes(`ses:no-track href="${url}"`))
  assert.ok(!markup.includes('<img') && !markup.includes('<form'))
  return new URL(url)
}

export type Fault = 'ok' | 'unverified' | 'disconnect' | 'refused' | 'oversize' | 'empty-id'

export function sesTransport() {
  const messages: string[] = []
  const state = { fault: 'ok' as Fault, requests: 0 }
  const deps: SesDeps = {
    now: () => 1_800_000_000_000,
    timeout: () => new AbortController().signal,
    credentials: fixedCredentials(credentials),
    async fetch(url, init) {
      const request = new Request(url, init)
      const { origin, pathname, search } = new URL(request.url)
      assert.equal(origin, `https://${host}`)
      assert.equal(search, '')
      assert.equal(request.redirect, 'error')
      const headers = Object.fromEntries(request.headers)
      const signature = headers.authorization
      delete headers.authorization
      const body = await request.text()
      assert.ok(
        signature ===
          authorization({
            method: request.method,
            path: pathname,
            query: '',
            headers,
            body,
            region: 'eu-north-1',
            service: 'ses',
            credentials,
          }),
      )
      assert.equal(headers.host, host)
      assert.equal(headers['x-amz-security-token'], credentials.sessionToken)
      state.requests++

      if (request.method === 'GET') {
        assert.equal(pathname, '/v2/email/identities/demousd.example')
        return Response.json({ VerifiedForSendingStatus: state.fault !== 'unverified' })
      }

      assert.equal(request.method, 'POST')
      assert.equal(pathname, '/v2/email/outbound-emails')
      const payload = JSON.parse(body)
      const mime = Buffer.from(payload.Content.Raw.Data, 'base64').toString('ascii')
      assert.ok(mime.startsWith(`From: ${payload.FromEmailAddress}\r\n`))
      assert.deepEqual(payload.Destination, { ToAddresses: [mime.match(/\r\nTo: (.+)\r\n/)?.[1]] })

      if (state.fault === 'refused') return new Response(null, { status: 403 })

      messages.push(mime)

      if (state.fault === 'disconnect') throw new Error('connection lost after acceptance')

      if (state.fault === 'oversize') return new Response(' '.repeat(20_000))

      return Response.json({ MessageId: state.fault === 'empty-id' ? '' : '1-accepted' })
    },
  }

  return { state, deps, messages }
}
