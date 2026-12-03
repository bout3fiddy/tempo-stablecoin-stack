// The hosted demo's dashboard variant: the credential-free document with the public top-up panel
// (web/admin/TopUps.ts). Kept apart so a branch without top-ups drops this file, its two routes in
// server.ts and management.spec.ts, and keeps the rest of the suite.
import type { Report } from '../../../server/admin/report'
import { railStatus, type Live } from '../../admin/Backing'
import { adminDocument } from '../../admin/page'
import { topUpPanel, topUpScript } from '../../admin/TopUps'
import { backing } from './fixtures'

export const demoDocument = (r: Report, l: Live) =>
  adminDocument(backing(r, l), railStatus(r, l), false, topUpPanel)

export { topUpScript }
