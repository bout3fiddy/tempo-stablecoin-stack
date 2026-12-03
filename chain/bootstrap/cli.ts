import { pathToFileURL } from 'node:url'
import { backup, restore } from './backup.ts'
import { connect } from '../deploy/network.ts'
import { Journal, upgrade } from './journal.ts'
import { failure, json, readPrivate, writePrivate } from './files.ts'
import { check, compatiblePlanner, stage, stages } from './policy.ts'
import { checkLpAnchor, expire, prepare, submit, verified } from './execute.ts'

export async function dispatch(
  args: string[],
  dir: string | undefined,
  client = connect,
  open = (dir: string) => new Journal(dir),
) {
  const [cmd, step, input, out, ...extra] = args
  check(dir && !extra.length, 'Set BOOTSTRAP_HOME and use documented arguments')

  if (cmd === 'export' || cmd === 'submit') compatiblePlanner()

  if (cmd === 'init') {
    check(step && !input, 'Expected init BASE')
    new Journal(dir, JSON.parse(readPrivate(step))).db.close()
    return
  }

  if (cmd === 'backup' && step && !input) {
    console.log(backup(dir, step))
    return
  }

  if (cmd === 'restore' && step && input && !out) {
    restore(dir, step, input)
    return
  }

  if (cmd === 'upgrade' && step && !input) {
    upgrade(dir, step)
    return
  }

  const db = open(dir)

  try {
    if (cmd === 'check-lp-anchor' && step && !input) {
      await checkLpAnchor(client(), db, JSON.parse(readPrivate(step, 512 * 1024)))
      return
    }

    if (cmd === 'config' && step === 'preseed' && !input) {
      console.log(json((await verified(client(), db, 4)).cfg))
      return
    }

    const s = stage(step)

    if ((cmd === 'config' || cmd === 'context') && !input) {
      const state = await verified(client(), db, stages.indexOf(s))
      console.log(json(cmd === 'config' ? state.cfg : state.ctx))
    } else if (cmd === 'retrieve' && input && !out) {
      writePrivate(input, db.stored(s).bytes)
    } else if (cmd === 'status' && !input) {
      const { hash, review } = db.stored(s)
      const { nonce, nonceKey, validBefore } = review
      console.log(
        json({ stage: s, hash, sender: review.plan.sender, nonce, nonceKey, validBefore }),
      )
    } else if (cmd === 'export' && input && out) {
      const r = await prepare(client(), db, s, JSON.parse(readPrivate(input)))
      writePrivate(out, json(r))
    } else if (cmd === 'review' && input && !out) {
      const r = db.review(s)
      check(r, 'No reserved review')
      writePrivate(input, json(r))
    } else if (cmd === 'import' && input && out) {
      console.log(db.import(s, readPrivate(input).trim(), out))
    } else if (cmd === 'expire' && !input) {
      console.log(json(await expire(client(), db, s)))
    } else if (cmd === 'submit' && input && !out) {
      console.log(json(await submit(client(), db, s, input)))
    } else if (cmd === 'verify' && !input) {
      const { receipts } = await verified(client(), db, stages.indexOf(s) + 1)
      console.log(json(receipts))
    } else {
      check(false, 'Unknown setup action or unexpected arguments')
    }
  } finally {
    db.db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  dispatch(process.argv.slice(2), process.env.BOOTSTRAP_HOME).catch(failure)
}
