import {
  recoveryCeremonies,
  type PendingCeremony,
  type RecoveryOperation,
} from '../recovery-credential/index.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import { possessionOperation } from './possession.ts'
import type { Operation } from './model.ts'
import { changed, type Context } from './context.ts'

const browserStepAttemptsMax = 8

type StoredStep = PendingCeremony & { attempts?: number }

export function browserSteps(ctx: Context) {
  const { generation, origin } = ctx.settings
  const ceremonies = recoveryCeremonies(
    origin,
    {
      issue(pending) {
        return ctx.tx(async (tx) => {
          const result = await tx.query(
            `INSERT INTO recovery.browser_step(id,step,pending)
          SELECT id,phase,($3::jsonb || jsonb_build_object('attempts',1))
          FROM recovery.operation WHERE id=$1
          AND concat(generation,':',epoch,':',phase)=$2 AND generation=$4
          AND expires_ms>$5
          ON CONFLICT (id,step) DO UPDATE
          SET pending=($3::jsonb || jsonb_build_object(
            'attempts', coalesce((recovery.browser_step.pending->>'attempts')::int, 1) + 1
          ))
          WHERE coalesce((recovery.browser_step.pending->>'attempts')::int, 1) < $6`,
            [
              pending.operationId,
              pending.replayContext,
              pending,
              generation,
              ctx.now(),
              browserStepAttemptsMax,
            ],
          )
          return result.rowCount === 1
        })
      },
      takeOnce(id, phase) {
        return ctx.tx(async (tx) => {
          const result = await tx.query<{ pending: StoredStep }>(
            `SELECT s.pending
          FROM recovery.browser_step s JOIN recovery.operation o USING(id) WHERE s.id=$1
          AND concat(o.generation,':',o.epoch,':',s.step)=$2 AND o.phase=s.step
          AND o.generation=$3 AND o.expires_ms>$4
          AND s.pending IS NOT NULL AND s.pending ? 'challenge' FOR UPDATE OF s,o`,
            [id, phase, generation, ctx.now()],
          )

          if (!result.rows[0]) return null

          changed(
            await tx.query(
              `UPDATE recovery.browser_step
                SET pending=jsonb_build_object(
                  'attempts', coalesce((pending->>'attempts')::int, 1)
                )
                WHERE id=$1 AND pending->>'replayContext'=$2`,
              [id, phase],
            ),
          )
          const { operationId, replayContext, binding, challenge, nonce, issuedAtMs, expiresAtMs } =
            result.rows[0].pending
          return { operationId, replayContext, binding, challenge, nonce, issuedAtMs, expiresAtMs }
        })
      },
    },
    ctx.runtime,
  )

  function snapshot(op: Operation): RecoveryOperation {
    check(ctx.now() < Number(op.expires_ms))
    check(op.inbox_verified)
    const base = {
      operationId: op.id,
      replayContext: `${op.generation}:${op.epoch}:${op.phase}`,
      configCommitment: op.config,
      wallet: op.wallet,
      intent: op.source ? 'replace' : 'upgrade',
      keys: op.keys,
    }

    switch (op.phase) {
      case 'possess-A':
        return { ...base, role: 'A', kind: 'possess' }
      case 'possess-H':
        if (op.source) return { ...base, role: 'H', kind: 'possess' }

        return possessionOperation(op, ctx.settings)
      case 'possess-B':
        check(op.source)
        return possessionOperation(op, ctx.settings)
      case 'register-H':
        return { ...base, role: 'H', kind: 'register' }
      case 'register-B':
        return { ...base, role: 'B', kind: 'register' }
      default:
        throw new Error('No browser step')
    }
  }

  async function begin(headers: Headers, op: Operation) {
    const ceremony = snapshot(op)
    const request = await ceremonies.begin(headers, ceremony)

    if (op.review && ceremony.intent === op.review.intent) return { ...request, review: op.review }

    return request
  }

  async function finish(headers: Headers, op: Operation, proofJSON: string) {
    const verified = await ceremonies.finish(headers, snapshot(op), proofJSON)
    const key = verified.credential
    const purposeBound =
      verified.kind === 'possession-verified' && verified.intent === op.review?.intent
    const next =
      verified.kind === 'registered'
        ? 'prepare'
        : verified.role === 'A'
          ? 'register-H'
          : verified.role === 'H' && op.source
            ? 'register-B'
            : 'approve'
    check((next === 'approve') === purposeBound)
    await ctx.tx(async (tx) => {
      if (verified.kind === 'registered') {
        changed(
          await tx.query('INSERT INTO recovery.new_key(address,credential_id) VALUES ($1,$2)', [
            key.address,
            key.id,
          ]),
        )
      }

      const now = ctx.now()
      const args = [op.id, op.phase, { ...op.keys, [verified.role]: key }, next, now, generation]
      const where = 'WHERE id=$1 AND phase=$2 AND expires_ms>$5 AND generation=$6'

      if (purposeBound) {
        const previous = op.keys[verified.role]
        check(previous)
        check(op.review)
        check(now < verified.pending.expiresAtMs)
        const evidence = {
          previousCounter: previous.counter,
          pending: verified.pending,
          verifiedAtMs: now,
          proofJSON,
        }
        changed(
          await tx.query(
            `UPDATE recovery.operation SET keys=$3,phase=$4,possession=$7
          ${where} AND epoch=$8 AND review=$9 AND keys=$10`,
            [...args, evidence, op.epoch, op.review, op.keys],
          ),
        )
      } else {
        changed(await tx.query(`UPDATE recovery.operation SET keys=$3,phase=$4 ${where}`, args))
      }

      // Carry H's signed counter across independent attempts on this enrollment as well.

      if (op.source && verified.role === 'H') {
        changed(
          await tx.query(
            `UPDATE recovery.operation SET keys=jsonb_set(keys,'{H}',$2)
          WHERE id=$1 AND phase='enrolled' AND keys->'H'=$3 AND generation=$4`,
            [op.source, key, op.keys.H, generation],
          ),
        )
      }
    })
    return { phase: next }
  }

  return { begin, finish }
}
