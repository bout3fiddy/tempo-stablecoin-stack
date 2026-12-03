import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { test } from 'node:test'
import { createSecureContext, rootCertificates, TLSSocket } from 'node:tls'
import pg from 'pg'
import fc from 'fast-check'
import { recoveryRds } from '../../server/recovery-runtime/rds.ts'

const host = 'authority.abcdef123456.eu-north-1.rds.amazonaws.com'
const env = {
  PGPORT: '5432',
  PGUSER: 'recovery_service',
  PGDATABASE: 'demousd_recovery',
  AWS_REGION: 'eu-north-1',
  PGSSLMODE: 'verify-full',
  PGSSLROOTCERT: '/etc/recovery/rds-ca.pem',
}

// Feed the real pg driver an in-memory wire. The peer implements just SSLRequest, TLS, startup,
// cleartext-password-over-TLS and ready-for-query. No database state is simulated or asserted.
function wire(cert: Buffer, key: Buffer) {

  // Like a socket, the peer cannot reply synchronously inside the writer's TLS handshake.
  function endpoint(peer: () => Duplex): Duplex {
    return new Duplex({
      read() {},
      write(bytes, _encoding, done) {
        const copy = Buffer.from(bytes)
        setImmediate(() => {
          peer().push(copy)
          done()
        })
      },
      final(done) {
        setImmediate(() => {
          peer().push(null)
          done()
        })
      },
    })
  }

  const client: Duplex = endpoint(() => server)
  const server: Duplex = endpoint(() => client)
  const observed = { password: '', startup: '' }
  Object.assign(client, {
    connect: () => queueMicrotask(() => client.emit('connect')),
    setNoDelay: () => client,
    setKeepAlive: () => client,
  })
  server.once('data', (request: Buffer) => {
    assert.equal(request.toString('hex'), '0000000804d2162f')
    server.write('S')
    const tls = new TLSSocket(server, {
      isServer: true,
      secureContext: createSecureContext({ cert, key }),
    })
    tls.once('error', () => tls.destroy())
    tls.once('data', (startup: Buffer) => {
      observed.startup = startup.toString('utf8')
      tls.write(Buffer.from('520000000800000003', 'hex'))
      tls.once('data', (password: Buffer) => {
        assert.equal(password[0], 'p'.charCodeAt(0))
        observed.password = password.toString('utf8', 5, -1 + password.length)
        tls.write(Buffer.from('5200000008000000005a0000000549', 'hex'))
        tls.once('data', () => tls.end())
      })
    })
  })
  return {
    client,
    observed,
    close: () => {
      client.destroy()
      server.destroy()
    },
  }
}

test(
  'pg checks RDS CA and hostname before sending a freshly signed password on each TLS connection',
  { timeout: 12000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rds-'))

    try {
      await writeFile(join(dir, 'req.cnf'), '[req]\ndistinguished_name=subject\n[subject]\n')
      execFileSync(
        'openssl',
        [
          'req',
          '-config',
          'req.cnf',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:P-256',
          '-nodes',
          '-subj',
          '/CN=' + host,
          '-addext',
          'subjectAltName=DNS:' + host,
          '-addext',
          'basicConstraints=critical,CA:TRUE',
          '-days',
          '1',
          '-keyout',
          'k',
          '-out',
          'c',
        ],
        { cwd: dir, timeout: 3000, stdio: 'ignore' },
      )
      const cert = await readFile(join(dir, 'c'))
      const key = await readFile(join(dir, 'k'))
      let issued = 0
      let now = Date.UTC(2026, 0, 1)
      const passwords: string[] = []

      async function connect(fault: string) {
        const w = wire(cert, key)
        const db = recoveryRds(
          {
            env: {
              ...env,
              PGHOST: fault === 'hostname' ? 'other.' + host.slice(host.indexOf('.') + 1) : host,
            },
            clock: { now: () => now, monotonic: () => 0 },
            files: {
              list: () => [],
              read: () => (fault === 'ca' ? Buffer.from(rootCertificates[0]!) : cert),
            },
          },
          async () => {
            issued++
            return {
              accessKeyId: 'fixture',
              secretAccessKey: 'fixture',
              sessionToken: 'fixture',
              expiresAt: now + 60000,
            }
          },
        )
        const connection = new pg.Client({
          ...db,
          stream: () => w.client,
          connectionTimeoutMillis: 1500,
        })
        const driverErrors: Error[] = []
        connection.on('error', (error) => driverErrors.push(error))

        try {
          if (fault === 'none') {
            await connection.connect()
            assert.ok(w.observed.startup.includes('database\0demousd_recovery\0'))
            assert.ok(w.observed.startup.includes('user\0recovery_service\0'))
            assert.equal(new URL('https://' + w.observed.password).host, host + ':5432')
            passwords.push(w.observed.password)
            now += 1000
            await connection.end()
            assert.deepEqual(driverErrors, [])
          } else {

            // pg may report the raw close before the TLS error. The invariant is that neither
            // the startup packet nor the password reached this peer (matching cert above does).
            await assert.rejects(connection.connect())
            assert.equal(w.observed.startup, '')
            assert.equal(w.observed.password, '')
          }
        } finally {
          w.close()
        }
      }

      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom('hostname', 'ca', 'none'), { minLength: 1, maxLength: 6 }),
          async (attempts) => {
            const before = issued

            for (const fault of attempts) await connect(fault)

            assert.equal(issued - before, attempts.filter((fault) => fault === 'none').length)
            assert.equal(new Set(passwords).size, issued)
          },
        ),
        {
          examples: [[['hostname', 'ca', 'none', 'none']]],
          seed: Number(process.env.REPLAY_SEED ?? 713),
          numRuns: 6,
        },
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
