import { runProtected } from '../../server/main/protected.ts'
import { system, type Timer } from '../../shared/runtime/index.ts'

const runtime = system
const stop = new AbortController()
let drainDeadline: Timer | undefined
const abort = () => {
  stop.abort()
  drainDeadline ??= runtime.scheduler.after(30_000, () =>
    runtime.halt(1, 'Drain deadline exceeded'),
  )
}
process.once('SIGTERM', abort)
process.once('SIGINT', abort)
const deadline = runtime.scheduler.after(150_000, () =>
  runtime.halt(1, 'Startup deadline exceeded'),
)

try {
  if (process.argv.length !== 2) throw new Error()

  await runProtected(stop.signal, () => deadline.cancel(), undefined, runtime)
} catch {
  console.error('Protected service refused')
  process.exitCode = 1
} finally {
  deadline.cancel()
  drainDeadline?.cancel()
  process.off('SIGTERM', abort)
  process.off('SIGINT', abort)
}
