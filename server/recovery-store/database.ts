import { AsyncLocalStorage } from 'node:async_hooks'
import { isIP } from 'node:net'
import pg, { type PoolClient, type PoolConfig } from 'pg'

// Where a recovery transaction stopped, as a fixed name. Startup turns it into an exit code. It
// never carries driver text, SQLSTATE values, tokens, SQL parameters or host names.
export type RecoveryFailure =
  | 'busy'
  | 'token'
  | 'network'
  | 'timeout'
  | 'tls'
  | 'authentication'
  | 'database'
  | 'connect'
  | 'session'
  | 'target'
  | 'work'
  | 'hook-sql'
  | 'hook-refused'
  | 'hook-other'
  | 'disconnected'
  | 'commit'

export class RecoveryRefusal extends Error {

  // Set once, by the innermost boundary that knows the step; outward messages stay generic.
  failure: RecoveryFailure | undefined

  constructor(message = 'Recovery transition refused', failure?: RecoveryFailure) {
    super(message)
    this.failure = failure
  }
}

export function requireRecovery(value: unknown): asserts value {
  if (!value) throw new RecoveryRefusal()
}

// The caller binds its IAM signer to this same endpoint, port and user. No pg options,
// connection pool, cached password or caller-defined TLS checks cross this boundary.
export type RecoveryIamConnection = Readonly<{
  host: string
  port: number
  user: string
  ca: string
  getAuthToken: () => Promise<string>

  // Trusted runtime capability, never a request option. The production writer supplies this;
  // revisionFence.current uses a separate, bare connection for its locked cursor reads.
  // Run and await all hook SQL here. Transaction control and release belong to this manager.
  // The operator's deferred triggers reject unsealed protected writes even on bare connections.
  beforeCommit?: (tx: PoolClient) => Promise<void>
}>

export type RecoveryConnection = string | RecoveryIamConnection

function connectionOptions(target: RecoveryConnection): PoolConfig {
  if (typeof target === 'string') {
    requireRecovery(target.length <= 8192)
    const url = URL.parse(target)
    requireRecovery(url)
    requireRecovery(['postgres:', 'postgresql:'].includes(url.protocol))
    requireRecovery(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    requireRecovery(url.pathname === '/demousd_recovery')
    requireRecovery(!url.search)
    requireRecovery(!url.hash)
    return { connectionString: target }
  }

  requireRecovery(target)
  requireRecovery(typeof target === 'object')
  const { host, port, user, ca, getAuthToken } = target
  requireRecovery(typeof host === 'string')
  requireRecovery(host.length <= 253)
  requireRecovery(!isIP(host))
  const label = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i
  requireRecovery(host.split('.').every((part) => label.test(part)))
  requireRecovery(Number.isInteger(port))
  requireRecovery(port > 0)
  requireRecovery(port <= 65535)
  requireRecovery(typeof user === 'string')
  requireRecovery(/^[a-z_][a-z0-9_]{0,62}$/.test(user))
  requireRecovery(typeof ca === 'string')
  requireRecovery(ca.length <= 512 * 1024)
  requireRecovery(ca.includes('-----BEGIN CERTIFICATE-----'))
  requireRecovery(typeof getAuthToken === 'function')

  // pg calls password on authentication of a new client, not on pool checkout. Bound even
  // non-cooperative providers whose promise outlives the physical connection's timeout.
  let pending = 0
  return {
    database: 'demousd_recovery',
    host,
    port,
    user,
    ssl: { ca, rejectUnauthorized: true, servername: host, minVersion: 'TLSv1.2' },
    async password() {
      if (pending >= 4) throw new RecoveryRefusal(undefined, 'token')

      pending++
      let token: unknown

      try {
        token = await getAuthToken()
      } catch {

        // pg rejects the checkout with this error. Drop the provider's error: it may name a
        // credential, role or signing input. Same message as any incomplete operation.
        throw new RecoveryRefusal('Recovery database operation did not complete', 'token')
      } finally {
        pending--
      }

      if (typeof token !== 'string' || token.length === 0 || token.length > 65536) {
        throw new RecoveryRefusal(undefined, 'token')
      }

      return token
    },
  }
}

// Both migration and journal transactions must inspect the connected backend before any write.
export async function verifyRecoveryTarget(client: pg.ClientBase, user?: string) {
  const result = await client.query(`SELECT pg_catalog.current_database() AS name,
    session_user AS login, current_user AS role`)
  const row = result.rows[0]
  requireRecovery(row?.name === 'demousd_recovery')
  requireRecovery(user === undefined || (row.login === user && row.role === user))
}

type TransactionStep = 'connect' | 'session' | 'target' | 'work' | 'seal' | 'commit'

const networkCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
])
const tlsCode = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|HOSTNAME_)|_CERT/

// pg and pg-pool raise these without a code. Only compared here; the text never leaves.
const timeoutMessages = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
])
const tlsMessages = new Set(['The server does not support SSL connections'])

function connectFailure(error: unknown): RecoveryFailure {
  if (error instanceof pg.DatabaseError) {

    // 28000: no pg_hba entry or rds_iam grant; 28P01: refused IAM token.
    if (error.code === '28000' || error.code === '28P01') return 'authentication'

    return error.code === '3D000' ? 'database' : 'connect'
  }

  if (!(error instanceof Error)) return 'connect'

  const code = 'code' in error && typeof error.code === 'string' ? error.code : ''

  if (networkCodes.has(code)) return 'network'

  if (tlsCode.test(code) || tlsMessages.has(error.message)) return 'tls'

  return timeoutMessages.has(error.message) ? 'timeout' : 'connect'
}

function failureAt(step: TransactionStep, error: unknown): RecoveryFailure {
  if (step === 'connect') return connectFailure(error)

  if (step === 'target') return error instanceof RecoveryRefusal ? 'target' : 'session'

  if (step !== 'seal') return step

  if (error instanceof RecoveryRefusal) return 'hook-refused'

  return error instanceof pg.DatabaseError ? 'hook-sql' : 'hook-other'
}

// A hook may issue SQL on its client, but must not enter ANY recovery transaction, even through
// migration or another pool. Independent concurrent callers do not inherit its async context.
const insideCommitHook = new AsyncLocalStorage<true>()

export function recoveryDatabase(target: RecoveryConnection) {
  const options = connectionOptions(target)
  const beforeCommit = typeof target === 'string' ? undefined : target.beforeCommit
  requireRecovery(beforeCommit === undefined || typeof beforeCommit === 'function')
  const pool = new pg.Pool({
    ...options,
    max: 4,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 10000,
    options:
      '-c search_path=pg_catalog -c statement_timeout=5000 -c lock_timeout=3000 ' +
      '-c idle_in_transaction_session_timeout=5000 -c transaction_timeout=30000 ' +
      '-c synchronous_commit=on',
  })

  // pg removes failed idle clients; never pass a driver's error (may contain parameters) to logs.
  pool.on('error', () => {})
  let admitted = 0
  let pendingHooks = 0

  async function seal(tx: PoolClient, disconnected: AbortSignal) {
    if (disconnected.aborted || tx.getTransactionStatus() !== 'T') {
      throw new RecoveryRefusal(undefined, disconnected.aborted ? 'disconnected' : 'work')
    }

    if (!beforeCommit) return

    // A timeout kills the backend even while the hook is awaiting external I/O. Do not wait for
    // a non-cooperative callback or lend it another connection. Count it until it really settles.
    if (pendingHooks >= 4) throw new RecoveryRefusal(undefined, 'busy')

    let refuse!: () => void
    const lost = new Promise<never>((_, reject) => {
      refuse = () => reject(new RecoveryRefusal('Recovery database disconnected', 'disconnected'))
    })
    disconnected.addEventListener('abort', refuse, { once: true })
    pendingHooks++

    try {
      const sealing = insideCommitHook.run(true, async () => {
        try {
          await beforeCommit(tx)
        } finally {
          pendingHooks--
        }
      })
      await Promise.race([sealing, lost])

      if (disconnected.aborted || tx.getTransactionStatus() !== 'T') {
        throw new RecoveryRefusal(undefined, disconnected.aborted ? 'disconnected' : 'hook-refused')
      }
    } finally {
      disconnected.removeEventListener('abort', refuse)
    }
  }

  async function transaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    requireRecovery(!insideCommitHook.getStore())

    if (admitted >= 8) throw new RecoveryRefusal('Recovery database busy', 'busy')

    admitted++
    let tx: PoolClient | undefined
    let committed = false
    let step: TransactionStep = 'connect'
    const disconnected = new AbortController()
    const lost = () => disconnected.abort()

    try {
      tx = await pool.connect()
      tx.on('error', lost)
      step = 'session'
      await tx.query('BEGIN')
      step = 'target'
      await verifyRecoveryTarget(tx, options.user)
      step = 'work'
      const result = await work(tx)
      step = 'seal'
      await seal(tx, disconnected.signal)
      step = 'commit'
      const reply = await tx.query('COMMIT')
      requireRecovery(reply.command === 'COMMIT')
      committed = true
      return result
    } catch (error) {
      const failure = failureAt(step, error)

      if (error instanceof RecoveryRefusal) {
        error.failure ??= failure
        throw error
      }

      throw new RecoveryRefusal('Recovery database operation did not complete', failure)
    } finally {

      // Before COMMIT, disconnect rolls back all SQL, not an external CAS. After COMMIT was
      // sent, loss of its reply is ambiguous. Never retry, repair the cursor, or return the work
      // result on either path; a fresh independent revision read must precede further decisions.
      tx?.off('error', lost)
      tx?.release(!committed)
      admitted--
    }
  }

  return { transaction, close: () => pool.end() }
}
