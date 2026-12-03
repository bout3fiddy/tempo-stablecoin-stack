import { availableParallelism, cpus, release } from 'node:os'
import type { Browser, BrowserContext } from '@playwright/test'
import { launch } from '../local-journey/browser'
import { bundle, origin } from './fixture'
import { journey } from './journey'
import type { ProbePair } from './probe'
import {
  byInteraction,
  conditions,
  interactions,
  makeReport,
  summarize,
  viewport,
  type Condition,
  type Control,
} from './report'

export interface Position {
  stage: string
  condition?: Condition
  round?: number
  contexts?: number[]
}

type Progress = (position: Position) => void

async function round(
  browser: Browser,
  files: Map<string, Buffer>,
  control: Control,
  condition: Condition,
  roundNumber: number,
  progress: Progress,
) {
  const { concurrency, throttleRate } = conditions[condition]
  const contexts: BrowserContext[] = []
  const mark = (stage: string, contexts: number[]) =>
    progress({ stage, condition, round: roundNumber, contexts })

  // One barrier per stage. Timers live inside each lane; they never include waiting for peers.
  async function stage<T, R>(name: string, lanes: T[], action: (lane: T) => Promise<R>) {
    const pending = new Set(lanes.map((_, i) => i + 1))
    mark(name, [...pending])
    let failed = false
    return Promise.all(
      lanes.map(async (lane, i) => {
        try {
          const result = await action(lane)
          pending.delete(i + 1)

          if (!failed) mark(name, [...pending])

          return result
        } catch {
          if (!failed) mark(name, [i + 1])

          failed = true
          throw new Error('Journey incomplete')
        }
      }),
    )
  }

  try {

    // Allocate serially so even a partial allocation is owned before cleanup starts.
    for (let i = 1; i <= concurrency; i++) {
      mark('context', [i])
      contexts.push(await browser.newContext({ viewport, serviceWorkers: 'block' }))
    }

    const lanes = await stage('setup', contexts, async (c) =>
      journey(await c.newPage(), files, control),
    )

    // Probe serially so another lane's checksum work does not skew this lane's ratio.
    const probes: ProbePair[] = []

    for (const [i, lane] of lanes.entries()) {
      mark('throttle', [i + 1])
      probes.push(await lane.throttle(throttleRate))
    }

    const history = await stage('history', lanes, (j) => j.history())
    await stage('check-history', lanes, (j) => j.checkHistory())
    const receipt = await stage('receipt', lanes, (j) => j.receipt())
    await stage('check-receipt', lanes, (j) => j.checkReceipt())
    await stage('poll-and-input-setup', lanes, (j) => j.prepareInput())
    const typing = await stage('typing', lanes, (j) => j.typing())
    await stage('release-and-check', lanes, (j) => j.finish())
    mark(
      'context-cleanup',
      contexts.map((_, i) => i + 1),
    )
    return { history, receipt, typing, probes }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}

async function measure(
  browser: Browser,
  files: Map<string, Buffer>,
  control: Control,
  condition: Condition,
  progress: Progress,
) {
  const { rounds, warmups } = conditions[condition]
  const probes: ProbePair[] = []
  const samples = byInteraction((): number[] => [])
  const start = performance.now()
  let correct = 0

  for (let i = 0; i < warmups + rounds; i++) {
    const values = await round(browser, files, control, condition, i + 1, progress)
    probes.push(...values.probes)
    correct += values.history.length

    if (i >= warmups) {
      for (const name of interactions) samples[name].push(...values[name])
    }
  }

  progress({ stage: 'throttle', condition })
  return summarize(condition, samples, correct, performance.now() - start, probes)
}

export async function run(control: Control, progress: Progress) {
  progress({ stage: 'build' })
  const build = await bundle()
  progress({ stage: 'chromium-launch' })
  const browser = await launch(origin)

  try {
    const environment = {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      parallelism: availableParallelism(),
      chromium: browser.version(),
      osRelease: release(),
      cpuModel: cpus()[0]?.model ?? 'unknown',
    }
    const single = await measure(browser, build.files, control, 'single', progress)
    const load = await measure(browser, build.files, control, 'load', progress)
    progress({ stage: 'browser-cleanup' })
    return makeReport(build.sha256, environment, control, single, load)
  } finally {
    await browser.close()
  }
}
