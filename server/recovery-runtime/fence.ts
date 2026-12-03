import { awsJson, type CredentialSource } from '../pool-funding/aws.ts'
import { boundedText, type PrivateTransport } from './transport.ts'

export interface GenerationPin {
  table: string
  resourceId: string
  generation: bigint
}

// Never derive the admitted generation from a restored Postgres row. `revision` is the separate
// CAS cursor, NOT a generation and cannot stand in for a missing generation attribute.
export function recoveryFence(
  io: PrivateTransport,
  credentials: CredentialSource,
  { table, resourceId, generation }: GenerationPin,
) {
  if (
    !/^[\w.-]{3,255}$/.test(table) ||
    !/^db-[A-Z0-9]{1,64}$/.test(resourceId) ||
    generation <= 0n ||
    generation > 9223372036854775807n
  )
    throw new Error('Invalid fence pin')

  let stopped = false
  let active = 0

  async function check(caller?: AbortSignal) {
    if (stopped) throw new Error('Recovery generation fenced')

    if (active >= 16) throw new Error('Recovery generation busy')

    caller?.throwIfAborted()
    active++

    // Only a failed independent read poisons the fence. One canceled visitor cannot retire it.
    const signal = io.scheduler.timeout(2000)

    try {
      const reply = await awsJson(
        {
          credentials,
          region: 'eu-north-1',
          now: () => io.clock.now(),
          timeout: () => signal,
          async fetch(url, init) {
            signal.throwIfAborted()
            const res = await io.fetch(url, { ...init, redirect: 'error', signal })
            return { status: res.status, headers: res.headers, text: () => boundedText(res, 4096) }
          },
        },
        'dynamodb',
        'DynamoDB_20120810.GetItem',
        {
          TableName: table,
          Key: { scope: { S: 'wallet-recovery' } },
          ConsistentRead: true,
        },
      )
      const item = reply.Item as Record<string, { S?: string; N?: string }> | undefined

      if (
        item?.scope?.S !== 'wallet-recovery' ||
        item.db_id?.S !== resourceId ||
        item.generation?.N !== String(generation)
      )
        throw new Error('Fence mismatch')

      // A concurrent check may have failed while this one was in flight.
      signal.throwIfAborted()

      if (stopped) throw new Error('Recovery generation fenced')
    } catch {
      stopped = true
      throw new Error('Recovery generation fenced')
    } finally {
      active--
    }

    caller?.throwIfAborted()
    return generation
  }

  return { check }
}
