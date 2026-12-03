// Pinned witnesses (Decision 4). Some properties are existential: a mutant is
// caught on some seed, every fault point fires on some seed. Searching for the witness on every
// push costs many runs, and a search that drifts passes silently: it just looks further. So each
// such property pins the witness it found in sim/witnesses.json, keyed by suite and mutant or
// class. The push check runs exactly the pinned witness and requires it to witness still; a sweep
// (SIM_SWEEP=1, sim/budget.ts) also searches afresh, as the property did before it was pinned.
//
// A code change can move a seed's interleaving so that its pinned witness no longer witnesses:
// the witness has drifted. That fails loudly, on push and in the sweep, with the command that
// searches for a fresh witness and pins it:
//
//   npm run sim -- --witnesses SUITE/KEY --refresh
//
// `npm run sim -- --witnesses` confirms every pinned witness and changes nothing. When the real
// code breaks a property on a witness seed, that is a failure, not drift: it prints the command
// that replays it, and refreshing would only hide it. The suites' witnesses live in sim/witness/.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Cluster } from './storage.ts'

export const witnessFile = fileURLToPath(new URL('./witnesses.json', import.meta.url))

/** Witnesses by suite, then by mutant or class. Each suite defines its own record. */
export type Pins = Record<string, Record<string, unknown>>

/** One suite's witness: how to confirm a pinned one and how to search for a fresh one. */
export interface Witness<T = unknown> {
  /** `suite/key`. */
  id: string
  /** What a witness shows. */
  claim: string
  /**
   * Why `pinned` no longer witnesses: empty when it still does. A property the real code breaks
   * on a witness seed throws instead, with the command that replays it.
   */
  confirm(cluster: Cluster, pinned: T): Promise<string[]>
  /** A fresh witness, searching seeds from `from`, or undefined if the search bound passes. */
  search(cluster: Cluster, from: bigint): Promise<T | undefined>
}

export function loadPins(file = witnessFile): Pins {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Pins
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return {}

    throw error
  }
}

/** The suite and key of a witness id, `suite/key`. */
export function splitId(id: string): [string, string] {
  const at = id.indexOf('/')

  if (at < 1 || at === id.length - 1) throw new Error(`a witness id is suite/key, got ${id}`)

  return [id.slice(0, at), id.slice(at + 1)]
}

/** The exact command that searches for a fresh witness `id` and pins it. */
export function refreshCommand(id: string, file = witnessFile): string {
  const other = file === witnessFile ? '' : ` --witness-file ${file}`
  return `npm run sim -- --witnesses ${id} --refresh${other}`
}

/** A pinned witness that no longer witnesses, or none pinned at all. */
export class Drift extends Error {
  constructor(id: string, what: string, file = witnessFile) {
    super(
      `pinned witness ${id} drifted: ${what}. Search for a fresh witness and pin it ` +
        `(SIM_DATABASE_URL must reach PostgreSQL 18): ${refreshCommand(id, file)}`,
    )
    this.name = 'Drift'
  }
}

/** The witness pinned as `id`; none pinned is drift too. */
export function pinned<T>(id: string, file = witnessFile): T {
  const [suite, key] = splitId(id)
  const value = loadPins(file)[suite]?.[key]

  if (value === undefined) throw new Drift(id, 'nothing is pinned', file)

  return value as T
}

/** Pins `value` as witness `id`. Suites and keys stay sorted, so a refresh diffs cleanly. */
export function pin(id: string, value: unknown, file = witnessFile) {
  const [suite, key] = splitId(id)
  const pins = loadPins(file)
  pins[suite] = { ...pins[suite], [key]: value }
  const sortedKeys = (record: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(record).sort().map((k) => [k, record[k]]))
  const sorted = sortedKeys(
    Object.fromEntries(Object.entries(pins).map(([s, keys]) => [s, sortedKeys(keys)])),
  )
  const scratch = `${file}.${process.pid}`
  writeFileSync(scratch, `${JSON.stringify(sorted, null, 2)}\n`)
  renameSync(scratch, file)
}

/** Throws Drift unless `problems` is empty. */
export function confirmed(id: string, problems: readonly string[], file = witnessFile) {
  if (problems.length) throw new Drift(id, problems.join('; '), file)
}

/** Runs the witness pinned for `witness`: returns it, or throws Drift if it no longer witnesses. */
export async function confirmPinned<T>(cluster: Cluster, witness: Witness<T>, file = witnessFile) {
  const value = pinned<T>(witness.id, file)
  confirmed(witness.id, await witness.confirm(cluster, value), file)
  return value
}
