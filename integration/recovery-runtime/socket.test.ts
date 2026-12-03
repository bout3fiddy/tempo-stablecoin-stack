import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, rm } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import fc from 'fast-check'
import { openRecoverySocket } from '../../server/recovery-runtime/socket.ts'

import { deferred } from '../recovery-store/world.ts'

function post(socketPath: string, path: string, body: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        method: 'POST',
        socketPath,
        path,
        agent: false,
        headers: {
          host: 'demousd.example',
          origin: 'https://demousd.example',
          'content-type': 'application/json',
        },
      },
      (response) => {
        response.resume().once('end', () => resolve(response.statusCode!))
      },
    )
    req.on('error', reject).end(body)
  })
}

test(
  'private Unix socket binds only in a protected directory and drains the service server',
  { timeout: 8000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rec-'))
    const path = join(dir, 'a.sock')
    const pending = deferred()
    const entered = deferred()
    const service = createServer((request, response) => {
      assert.equal(request.url, '/api/recovery/begin')
      assert.equal(request.headers.origin, 'https://demousd.example')
      request.resume()
      entered.release()
      void pending.done.then(() => response.writeHead(201).end('accepted'))
    })
    const close = (server: Server) =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 0, max: 0o77 }).filter((mode) => (mode & 0o027) !== 0),
          async (permissions) => {
            await chmod(dir, 0o700 | permissions)
            await assert.rejects(openRecoverySocket(path, service), /Unprotected/)
            assert.equal(service.listening, false)
          },
        ),
        {
          examples: [[0o77], [0o20], [0o04], [0o02], [0o01]],
          seed: Number(process.env.REPLAY_SEED ?? 713),
          numRuns: 12,
        },
      )
      await chmod(dir, 0o750)
      await openRecoverySocket(path, service)
      const st = await lstat(path)
      assert.ok(st.isSocket())
      assert.equal(st.mode & 0o777, 0o660)
      assert.equal(service.address(), path)
      await assert.rejects(openRecoverySocket(path, createServer()), /EADDRINUSE/)
      const inFlight = post(path, '/api/recovery/begin', '{"action":"begin"}')
      await entered.done
      const draining = close(service)
      pending.release()
      assert.equal(await inFlight, 201)
      await draining
      await assert.rejects(post(path, '/api/recovery/begin', '{}'))
    } finally {
      pending.release()

      if (service.listening) await close(service)

      await rm(dir, { recursive: true, force: true })
    }
  },
)
