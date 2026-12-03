import { keccak256 } from 'viem'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Ports } from '../recovery-service/model.ts'
import { moderato } from '../recovery-service/moderato.ts'
import { recoveryHttp } from './socket.ts'
import { atStage } from './stage.ts'
import { repairSeals } from './repair.ts'
import { context } from '../recovery-service/context.ts'
import { privatePromotion } from './promotion.ts'
import { promotionRepair } from './promotion-repair.ts'
import { prepareRecovery, type DurableBindings } from './production.ts'
import { serveRecovery } from './run.ts'
import type { PrivateTransport } from './transport.ts'

// The deployment must supply the existing authenticated enrollment,
// reviewed sponsor policy and ledger activation capabilities. None is a fallback implemented by
// the HTTP authority; in particular it cannot mint an app session or use the sponsor private key.
export async function composeRecovery(
  runtime: Runtime,
  send: PrivateTransport['fetch'],
  business: DurableBindings,
  startup: AbortSignal,
) {
  startup.throwIfAborted()
  const prepared = await atStage('journal', () => prepareRecovery(runtime, send, business))

  let journal: Awaited<ReturnType<typeof context>> | undefined

  try {
    startup.throwIfAborted()
    const {
      settings,
      client,
      currentGeneration,
      verifyEnrollment,
      signClaim,
      mail,
      delivered,
    } = prepared
    const chain = moderato(settings, client, runtime.clock)
    const ports: Ports & Pick<DurableBindings, 'reviewPolicy'> = {
      ...chain,
      async broadcast(bytes, signal) {
        const hash = keccak256(bytes)
        await business.deliver(hash, signal)
        return hash
      },
      async receipt(hash, signal) {
        const receipt = await chain.receipt(hash, signal)

        if (receipt && (await business.deliver(hash, signal)) !== receipt.blockHash) {
          throw new Error('Private ledger has not confirmed this receipt')
        }

        return receipt
      },
      reviewPolicy: business.reviewPolicy,
      currentGeneration,
      verifyEnrollment,
      signClaim,
      mail,
      delivered,
      sponsorPacket: prepared.sponsorPacket,
      activateLimited: (input, signal) => business.activateLimited(input, signal),
      ...(prepared.outflow && { outflow: prepared.outflow }),
    }
    journal = await atStage('repair', () => context(settings, ports, runtime))
    const promotion = privatePromotion(
      journal,
      client,
      business,
      prepared.sign,
    )
    ports.promotion = promotion.ports
    const repair = repairSeals(
      journal,
      business.sealed,
      promotionRepair(journal, promotion.journal, business.promotionSealed),
    )
    const service = await atStage('service', () =>
      recoveryHttp(settings, ports, runtime, repair.failed),
    ).catch(async (error: unknown) => {
      await repair.close()
      throw error
    })
    return {
      open: service.open,
      workerFailed: service.workerFailed,
      stopped: prepared.stopped,
      async close() {
        try {
          await Promise.all([service.close(), repair.close()])
        } finally {
          await Promise.all([journal?.close(), prepared.close()])
        }
      },
    }
  } catch (error) {
    await Promise.all([journal?.close(), prepared.close()])
    throw error
  }
}

export function serveAuthority(runtime: Runtime, business: DurableBindings) {
  return serveRecovery(runtime, (startup) => composeRecovery(runtime, fetch, business, startup))
}
