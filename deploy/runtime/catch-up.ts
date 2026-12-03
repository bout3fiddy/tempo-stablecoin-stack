import { catchUpProtected } from '../../server/main/protected.ts'
import { system } from '../../shared/runtime/index.ts'

// Hard deadline: never release a lease while a timed-out scanner promise is still running.
const runtime = system
const deadline = runtime.scheduler.after(150_000, () =>
  runtime.halt(1, 'Maintenance deadline exceeded'),
)

try {
  if (process.argv.length !== 2) throw new Error()

  if ((await catchUpProtected(runtime)) === 'budget-exhausted') {
    console.error('Scan budget exhausted; committed progress retained, signers remain stopped.')
    process.exitCode = 2
  } else {
    console.log('Authoritative scan and fresh sheet passed; signers remain stopped.')
  }
} catch {
  console.error('Protected maintenance refused')
  process.exitCode = 1
} finally {
  deadline.cancel()
}
