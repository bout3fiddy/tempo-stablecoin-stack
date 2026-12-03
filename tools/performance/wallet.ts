import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { ThrottleGuardError } from './probe'
import { benchmark, budgetExit, compare, deadlineMs, parseArgs } from './report'
import type { Position } from './runner'

const reportLimit = 64 * 1024

async function readReport(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)

  try {
    const stat = await file.stat()

    if (!stat.isFile() || stat.size > reportLimit) throw new Error('Invalid report file')

    // Bound reads even if another process appends after stat().
    const bytes = Buffer.alloc(reportLimit + 1)
    let size = 0

    while (size <= reportLimit) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null)

      if (!bytesRead) return JSON.parse(bytes.toString('utf8', 0, size))

      size += bytesRead
    }

    throw new Error('Report too large')
  } finally {
    await file.close()
  }
}

let position: Position = { stage: 'arguments' }
const deadline = setTimeout(() => {
  console.log(JSON.stringify({ benchmark, error: 'deadline', ...position }))
  process.exit(2)
}, deadlineMs)

try {
  const command = parseArgs(process.argv.slice(2))

  if ('compare' in command) {
    position = { stage: 'compare' }
    const [a, b] = command.compare
    console.log(JSON.stringify(compare(await readReport(a), await readReport(b))))
  } else {
    position = { stage: 'runner' }
    const { run } = await import('./runner')
    const report = await run(command.control, (next) => {
      position = next
    })
    const { single, load } = report.conditions
    console.log(JSON.stringify(report))
    process.exitCode = budgetExit(command.control, single.failed, load.failed)
  }
} catch (error) {
  const diagnostic =
    position.stage === 'throttle' && error instanceof ThrottleGuardError
      ? { throttle: error.throttle }
      : {}
  console.log(JSON.stringify({ benchmark, error: 'incomplete', ...position, ...diagnostic }))
  process.exitCode = 2
} finally {
  clearTimeout(deadline)
}
