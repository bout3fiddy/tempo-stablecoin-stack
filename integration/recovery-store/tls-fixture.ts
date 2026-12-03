import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Socket } from 'node:net'
import { createSecureContext, TLSSocket } from 'node:tls'

function localhostCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-tls-'))

  try {
    const config = join(dir, 'req.cnf')
    const keyPath = join(dir, 'key.pem')
    writeFileSync(
      config,
      '[req]\ndistinguished_name=dn\nx509_extensions=ext\n' +
        '[dn]\n[ext]\nsubjectAltName=DNS:localhost\n',
    )
    const ca = execFileSync(
      'openssl',
      [
        'req',
        '-config',
        config,
        '-x509',
        '-nodes',
        '-newkey',
        'rsa:2048',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        keyPath,
      ],
      { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    return { ca, secureContext: createSecureContext({ key: readFileSync(keyPath), cert: ca }) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The ordinary gate owns a plaintext, password-authenticated PostgreSQL server. Terminate TLS
// on loopback only; PostgreSQL still handles the startup packet, authentication and every query.
// The private key lives only for this test. No shared certificate, fixed port or database changes.
export async function loopbackPostgresTls(url: URL) {
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  const { ca, secureContext } = localhostCertificate()
  const clients = new Set<Socket>()
  const server = createServer((socket) => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(10000, () => socket.destroy())

    function negotiate() {
      const request: Buffer | null = socket.read(8)

      if (!request) return

      socket.off('readable', negotiate)

      if (request.readUInt32BE(0) !== 8 || request.readUInt32BE(4) !== 80877103) {
        socket.destroy()
        return
      }

      socket.write('S')
      const tls = new TLSSocket(socket, { isServer: true, secureContext })
      tls.on('error', () => tls.destroy())
      tls.once('secure', () => {
        const host = url.hostname === '[::1]' ? '::1' : url.hostname
        const backend = connect(Number(url.port || 5432), host)
        tls.once('close', () => backend.destroy())
        backend.on('error', () => tls.destroy())
        backend.once('close', () => tls.destroy())
        tls.pipe(backend).pipe(tls)
      })
    }

    socket.on('readable', negotiate)
  })
  server.maxConnections = 4
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')

  async function close() {
    const closed = once(server, 'close')
    server.close()

    for (const socket of clients) socket.destroy()

    await closed
  }

  return { ca, port: address.port, close }
}
