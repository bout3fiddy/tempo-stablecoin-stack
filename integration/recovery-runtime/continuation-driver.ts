// Child process for continuation.test.ts. This is one hosted runner invocation's continuation path
// on a real private directory: the exclusive run lock, checkpoint read, binding check, stranded
// checks and the write-once reservation, in run.ts order. The outcome argument stands in for the
// network stages that follow the reservation:
//   node --import tsx integration/recovery-runtime/continuation-driver.ts DIR crash|refuse|enroll
// crash exits without releasing anything, like a killed runner. refuse is a refused enroll POST.
// enroll returns codes and advances to `verify`. The exit code reports the outcome: 0 enrolled,
// 3 lock held, 4 refused before any reservation, 5 reserved then refused, 9 crashed after the
// reservation, 1 any other failure. A refusal prints only its fixed message.
import {
  boundContinuation,
  reserveContinuation,
  strandedEmail,
  type Checkpoint,
} from '../../tools/hosted-journey/recovery/continuation.ts'
import { exclusive, privateInput } from '../../tools/hosted-journey/recovery/private.ts'
import { check, Refusal } from '../../tools/local-journey/safety.ts'

const outcomes = ['crash', 'refuse', 'enroll'] as const
type Outcome = (typeof outcomes)[number]
const [dir, requested, ...rest] = process.argv.slice(2)
const outcome = outcomes.find((name) => name === requested)

if (!dir || !outcome || rest.length) {
  console.error('Usage: continuation-driver.ts DIR crash|refuse|enroll')
  process.exit(2)
}

function invoke(path: string, after: Outcome) {
  let lock: ReturnType<typeof exclusive>

  try {
    lock = exclusive(path)
  } catch {
    return 3
  }

  let reserved = false

  try {
    const raw = privateInput(path, 'state.json')
    check(raw, 'No checkpoint to continue')
    const s = JSON.parse(raw) as Checkpoint & { codes?: { operation: string; locator: string } }
    boundContinuation(path, s)
    const continued = strandedEmail(path, s, raw, Date.now())
    reserveContinuation(lock, s, raw, continued)
    reserved = true

    if (after === 'crash') process.exit(9)

    if (after === 'refuse') throw new Refusal('Recovery POST not accepted')

    s.codes = { operation: '0x' + '1'.repeat(64), locator: '0x' + '2'.repeat(64) }
    s.stage = 'verify'
    s.busy = false
    lock.save(s)
    return 0
  } catch (error) {
    if (!(error instanceof Refusal)) return 1

    console.log(error.message)
    return reserved ? 5 : 4
  } finally {
    lock.close()
  }
}

process.exitCode = invoke(dir, outcome)
