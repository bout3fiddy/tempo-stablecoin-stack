import assert from 'node:assert/strict'
import type { StandaloneContext } from '../../server/main/index.ts'
import { handlers } from '../../server/main/composition.ts'
import { runListener } from '../../server/main/listener.ts'
import { required } from '../../server/main/config.ts'
import { canonical } from '../../server/payments/terms.ts'
import { uuid } from '../../web/values.ts'
import { alias, amount, save, type Config, type Kind } from './evidence.ts'
import { system } from '../../shared/runtime/index.ts'
import { connect } from '../../chain/deploy/network.ts'
import { Journal } from '../../server/admin/amm-journal.ts'
import { runtimeOperations } from '../../server/admin/amm-service.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { configuredSink } from '../../server/observability/sinks.ts'

export function terms(kind: Kind, config: Config) {
  return kind === 'transfer'
    ? { amount: amount[kind], recipient: config.recipient }
    : { amount: amount[kind], alias }
}

// The ordinary authenticated UI supplies its own key and, when required, passkey signature.
// No scanner or broadcaster can overtake the cut. Consume permissions before the first await.
export async function instruction(
  c: StandaloneContext,
  config: Config,
  kind: Kind,
  signal: AbortSignal,
  browser: boolean,
) {
  const stop = new AbortController()
  let key: string | undefined,
    id: string | undefined,
    signing = false,
    bound = false
  const { ops, sponsored } = c.service
  const service = {
    ...c.service,
    ops: {
      ...ops,
      create: async (...args: Parameters<typeof ops.create>) => {
        signal.throwIfAborted()
        const [owner, k, requestKey, body] = args
        assert.equal(owner, config.owner)
        assert.equal(k, kind)
        assert.deepEqual(
          canonical(k, body, config.owner),
          canonical(kind, terms(kind, config), config.owner),
        )
        assert.ok(!key)
        key = uuid(requestKey)
        save(config.dir, kind + '-request', { owner, kind, key, ...terms(kind, config) })

        try {
          const prior = await c.db.transaction((tx) =>
            tx.query(
              `SELECT 1 FROM operations
        WHERE owner=$1 AND kind=$2 AND request_key=$3`,
              [owner, k, key],
            ),
          )
          assert.equal(prior.rows.length, 0)
          const op = await ops.create(...args)
          id = op.id

          if (kind === 'deposit' && !browser) stop.abort()

          return op
        } catch (error) {
          stop.abort()
          throw error
        }
      },
    },
    sponsored: {
      ...sponsored,
      accept: async (...args: Parameters<typeof sponsored.accept>) => {
        assert.ok(
          kind !== 'deposit' && id && !signing && args[0] === config.owner && args[1] === id,
        )
        signal.throwIfAborted()
        signing = true

        try {
          const result = await sponsored.accept(...args)
          bound = true
          return result
        } finally {
          if (!browser || !bound) stop.abort()
        }
      },
    },
  }
  const app = await handlers(
    c.db,
    c.p,
    c.client,
    service,
    c.operator,
    {
      origin: config.origin,
      rpId: 'localhost',
      credential: required(system.env, 'ADMIN_CREDENTIAL'),
      runtime: system,
    },
    new Diagnostics(configuredSink(system.env), system),
    () => runtimeOperations(system, connect(), (dir) => new Journal(dir)),
  )
  const probe = async () => {
    await c.db.transaction((tx) => tx.query('SELECT 1'))
  }
  let parked = false
  const handoff = (message: unknown) => {
    if (message === 'cancel') return

    parked =
      !!id &&
      (kind === 'deposit' || bound) &&
      !!message &&
      typeof message === 'object' &&
      'parked' in message &&
      message.parked === id
    stop.abort()
  }

  if (browser) process.on('message', handoff)

  try {
    await runListener(
      { hostname: '127.0.0.1', port: config.port },
      app.fetch,
      [probe],
      probe,
      AbortSignal.any([signal, stop.signal]),
      () => process.send!({ ready: kind }),
      { runtime: system },
    )
  } finally {
    process.off('message', handoff)
  }

  signal.throwIfAborted()
  assert.ok(key && id && (kind === 'deposit' || bound) && (!browser || parked))
  return { key, id }
}
