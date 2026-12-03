// The Unix-socket sink (sinks.ts socketSink) against a real collector socket, kept here rather
// than in the simulation: binding a real Unix socket is outside the simulation boundary.
// Property: for any signals, private fields included, the collector receives over the socket
// exactly one connection per line the emitter writes, carrying that line whole and nothing else
// (the same lines an in-memory sink receives from the same signals), each accepted by the
// collector's schema; a write to an absent socket rejects.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import test from 'node:test'
import { setImmediate as macrotask, setTimeout as sleep } from 'node:timers/promises'
import fc from 'fast-check'
import { reconstruct } from '../../deploy/observability/collector/schema.mjs'
import { system, type Runtime } from '../../shared/runtime/index.ts'
import { Diagnostics, identityStages, serviceStages, type Signal } from './diagnostics.ts'
import { socketSink, type Sink } from './sinks.ts'

const sentinel = 'private-test-exception'
const signalArb = fc
  .oneof(
    fc.constant(['http', 'request'] as const),
    fc.constantFrom(...identityStages).map((stage) => ['identity', stage] as const),
    fc.constantFrom(...serviceStages).map((stage) => ['service', stage] as const),
  )
  .chain(([event, stage]) =>
    fc.record({
      event: fc.constant(event),
      stage: fc.constant(stage),
      outcome: fc.constantFrom('ok', 'failed'),
      status: fc.integer({ min: 100, max: 599 }),
      durationMs: fc.nat({ max: 1_000_000 }),
      exception: fc.constant(sentinel),
    }),
  )

test('the socket sink delivers each line once, whole; an absent socket rejects', async (t) => {

  // Relative pathname stays inside the disposable checkout and fits sockaddr_un.
  const dir = await mkdtemp('./.socket-check-')
  t.after(() => rm(dir, { recursive: true, force: true }))
  let n = 0

  await fc.assert(
    fc.asyncProperty(fc.array(signalArb, { minLength: 1, maxLength: 12 }), async (signals) => {
      const path = `${dir}/events-${n++}.sock`
      const received: string[] = []
      const collector = createServer((socket) => {
        let data = ''
        socket.setEncoding('utf8')
        socket.on('data', (chunk) => (data += chunk))
        socket.on('end', () => received.push(data))
      })
      collector.listen(path)
      await once(collector, 'listening')

      try {
        // One frozen admission window for both emitters, so they admit the same signals.
        const runtime: Runtime = { ...system, clock: { now: () => 0, monotonic: () => 0 } }
        const expected: string[] = []
        let settled = 0
        const write = socketSink(path)
        const socket: Sink = (line) => Promise.resolve(write(line)).finally(() => settled++)
        const reference = new Diagnostics((line) => void expected.push(line), runtime)
        const emitter = new Diagnostics(socket, runtime)

        for (const signal of signals)
          assert.equal(emitter.emit(signal as Signal), reference.emit(signal as Signal))

        // Real I/O: wait, boundedly, until every write settled and the collector saw it end.
        for (let waited = 0; waited < 5000; waited += 5) {
          await macrotask()

          if (settled === expected.length && received.length >= expected.length) break

          await sleep(5)
        }

        assert.ok(expected.length > 0)
        assert.deepEqual([...received].sort(), [...expected].sort())

        for (const line of received) {
          assert.ok(line.endsWith('\n') && !line.includes(sentinel))
          assert.ok(reconstruct(Buffer.from(line)), line)
        }
      } finally {
        await new Promise<void>((done) => collector.close(() => done()))
      }

      await assert.rejects(socketSink(`${dir}/absent.sock`)('unused\n') as Promise<void>)
    }),
    { seed: 0x50c7, numRuns: 5 },
  )
})
