import type { Runtime } from '../../shared/runtime/index.ts'
import { validNonce } from './schema.ts'
export { validNonce } from './schema.ts'

// Never format a client string as a reference (even a valid UUID can contain chosen bits).
// The only exportable representation is freshly minted here, unrelated to its lookup key.
const minted = new WeakMap<SupportRef, string>()
export type SupportRef = Readonly<{ kind: 'attempt' }>
export const referenceText = (ref: SupportRef | undefined) =>
  ref === undefined ? undefined : minted.get(ref)

export class Attempts {
  private readonly active = new Map<string, { ref: SupportRef; expires: number }>()

  constructor(private readonly runtime: Pick<Runtime, 'clock' | 'entropy'>) {}

  get(nonce: string | undefined, now = this.runtime.clock.now()) {
    try {
      if (nonce !== undefined && !validNonce(nonce)) return undefined

      const found = nonce && this.active.get(nonce)

      if (found && found.expires > now) return found.ref

      const ref: SupportRef = { kind: 'attempt' }
      minted.set(ref, 'S-' + Buffer.from(this.runtime.entropy.bytes(8)).toString('hex'))

      if (nonce) {
        this.active.delete(nonce)

        if (this.active.size >= 1024) this.active.delete(this.active.keys().next().value!)

        this.active.set(nonce, { ref, expires: now + 180_000 })
      }

      return ref
    } catch {

      // Entropy or diagnostic storage failure must not prevent authentication.
      return undefined
    }
  }
}
