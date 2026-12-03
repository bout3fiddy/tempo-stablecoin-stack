import type { LandingLink } from '../recovery-runtime/mail.ts'
import { data, operation, requireBridge, site } from './protocol.ts'

export const landingPath = '/recovery/mail'
export const landingLink: LandingLink = (action, id, token) => {
  requireBridge(action === 'verify-inbox' || action === 'veto')
  return new URL(`${site}${landingPath}#${action}:${operation(id)}:${data(token, 32)}`)
}
