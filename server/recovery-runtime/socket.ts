import type { Runtime } from '../../shared/runtime/index.ts'
import { recoveryService } from '../recovery-service/index.ts'
import type { Ports, Settings } from '../recovery-service/model.ts'
import { unixIntake } from './unix-intake.ts'

export { openRecoverySocket } from './unix-intake.ts'

export async function recoveryHttp(
  settings: Settings,
  ports: Ports,
  runtime: Runtime,
  repairFailed?: () => boolean,
) {
  const host = new URL(settings.origin).host
  const service = await recoveryService(settings, ports, runtime)
  const workerFailed = () => service.workerFailed() || !!repairFailed?.()
  let probing = false

  async function ready() {
    if (probing || workerFailed()) return false

    probing = true

    try {
      const generation = await ports.currentGeneration(runtime.scheduler.timeout(2000))
      return generation === settings.generation && !workerFailed()
    } catch {

      // No generation, database or transport details on the private readiness route.
      return false
    } finally {
      probing = false
    }
  }

  const intake = unixIntake(host, service.fetch, ready)
  return {
    server: intake.server,
    open: intake.open,
    advance: service.advance,
    workerFailed,
    async close() {
      try {
        await intake.close()
      } finally {
        await service.close()
      }
    },
  }
}
