import { chmodSync } from 'node:fs'
import { createServer } from 'node:net'
import { reconstruct } from './schema.mjs'

export function receiver(pipeline, now = () => performance.now()) {
  let windowEnd = 0
  let admitted = 0
  const server = createServer((socket) => {
    const time = now()

    if (time >= windowEnd) {
      windowEnd = time + 1000
      admitted = 0
    }

    socket.on('error', () => socket.destroy())

    if (admitted >= 128) {
      pipeline.drop()
      socket.destroy()
      return
    }

    admitted++

    const buffer = Buffer.allocUnsafe(512)
    let used = 0
    let accepted = false
    const deadline = setTimeout(() => socket.destroy(), 1000)
    socket.once('close', () => {
      clearTimeout(deadline)

      if (!accepted) pipeline.drop()
    })
    socket.on('data', (chunk) => {
      if (used + chunk.length > buffer.length) return socket.destroy()

      used += chunk.copy(buffer, used)
    })
    socket.once('end', () => {
      if (socket.destroyed) return

      const message = reconstruct(buffer.subarray(0, used))

      if (!message) return

      accepted = true
      pipeline.enqueue(message)
    })
  })
  server.maxConnections = 16
  server.on('drop', () => pipeline.drop())
  return server
}

export function listen(path, pipeline, now) {
  return receiver(pipeline, now).listen({ path, backlog: 16 }, () => chmodSync(path, 0o620))
}
