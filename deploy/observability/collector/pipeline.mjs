// Best effort, no disk spool or replay. A timeout may follow a successful remote write.
export class Pipeline {
  #queue = []
  #dropped = 0
  #reported = 0
  #heartbeatAt = 0
  #retryAt = 0
  #cooldown = 1000
  #busy = false

  constructor(send, clock = Date.now, monotonic = () => performance.now()) {
    this.send = send
    this.clock = clock
    this.monotonic = monotonic
  }

  stats() {
    return { collectorDropped: this.#dropped, queued: this.#queue.length, sending: this.#busy }
  }

  drop(count = 1) {
    this.#dropped = Math.min(Number.MAX_SAFE_INTEGER, this.#dropped + count)
  }

  enqueue(message) {
    if (this.#queue.length >= 128) return this.drop()

    this.#queue.push({ timestamp: this.clock(), message })
  }

  async tick() {
    const now = this.monotonic()

    if (this.#busy || now < this.#retryAt) return

    const heartbeat = now >= this.#heartbeatAt

    if (!heartbeat && !this.#queue.length) return

    const batch = this.#queue.splice(0)
    const count = batch.length
    const snapshot = this.#dropped

    if (heartbeat) {
      batch.push({
        timestamp: this.clock(),
        message: JSON.stringify({
          event: 'collector_heartbeat',
          collectorDropped: snapshot,
          newDrops: snapshot - this.#reported,
        }),
      })
    }

    batch.sort((a, b) => a.timestamp - b.timestamp)
    this.#busy = true

    try {
      await this.send(batch)

      if (heartbeat) {
        this.#reported = snapshot
        this.#heartbeatAt = this.monotonic() + 60_000
      }

      this.#cooldown = 1000
    } catch {

      // A rejected or partially accepted batch has unknown loss; count all app records at risk.
      this.drop(count)
      this.#retryAt = this.monotonic() + this.#cooldown
      this.#cooldown = Math.min(30_000, 2 * this.#cooldown)
    } finally {
      this.#busy = false
    }
  }
}
