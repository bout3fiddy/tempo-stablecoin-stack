import { write } from 'node:fs'
import { createConnection } from 'node:net'

// A sink accepts one already reconstructed JSON line, LF included. No error object is exported.
export type Sink = (line: string) => void | Promise<void>
export const socketPath = '/tmp/demousd-diagnostics/events.sock'

const stdout: Sink = (line) =>
  new Promise<void>((resolve, reject) => {

    // Asynchronous even when fd 1 is a terminal or file. At most one write is outstanding.
    write(1, line, (error, bytes) => {
      if (error || bytes !== Buffer.byteLength(line)) reject(new Error('Diagnostic write failed'))
      else resolve()
    })
  })

export const socketSink =
  (path = socketPath): Sink =>
  (line) =>
    new Promise<void>((resolve, reject) => {
      const socket = createConnection(path)
      socket.setTimeout(1000, () => socket.destroy(new Error('Diagnostic write timed out')))
      socket.once('error', reject)
      socket.once('connect', () => socket.end(line))
      socket.once('finish', () => {
        socket.destroy()
        resolve()
      })
    })

// Real output adapters (fd 1 and a Unix socket). Only entry points construct one; a simulation
// supplies its own Sink.
export const configuredSink = (env: Readonly<Record<string, string | undefined>>): Sink =>
  env.DEMOUSD_DIAGNOSTICS === 'socket' ? socketSink() : stdout
