import { check } from '../../local-journey/safety.ts'

// The hosted recovery campaign's stages, in order, shared by the runner (run.ts) and the campaign
// driver (campaign.ts). The checkpoint names a stage by these strings: never rename one.
export const stages = [
  'fresh',
  'email',
  'verify',
  'enroll',
  'deposit',
  'deny',
  'request-veto',
  'veto',
  'request-replacement',
  'notice',
  'settle',
  'limited',
  'promote',
  'confirm-promotion',
  'pay',
  'done',
] as const
export type Stage = (typeof stages)[number]

// These stages only read. They never set the busy fence and may be rerun after any stop.
export const readOnly: readonly Stage[] = ['notice', 'settle', 'limited', 'confirm-promotion']

// The private inputs a stage reads before it touches the network. The runner waits without a
// write while one is missing; `./deploy.sh recovery-input DIR` writes them from the demo inbox
// and the wallet ledger.
export const inputs: Readonly<Partial<Record<Stage, readonly string[]>>> = {
  verify: ['verify.reference', 'verify.mail'],
  veto: ['veto.mail'],
  notice: ['notice.mail'],
}

export function stage(value: unknown): Stage {
  const found = stages.find((name) => name === value)
  check(found, 'Unknown stage')
  return found
}
