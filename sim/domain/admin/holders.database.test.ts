// The operator's holders at scale (sim/domain/admin/operator.ts, phase `holders`), over the whole
// simulated service: an external wallet pays hundreds of holders on the chain (a few twice, a few
// at virtual addresses), beside idle credentials and registered holders. The report lists the
// required accounts, then registered holders, then the rest, at most 512, never an idle
// credential, at the chain's balances at its pin; the pinned directory lists every holder once by
// address with one bounded read per page at the pin's hash, adds up to the supply and stays fixed
// after later blocks; drilldowns page both lists with totals over all history; malformed pages
// are refused; a failed chain read, a holder's own failed read and reads beyond the limit are
// explicit, with no invented figure. Replaces server/admin/paging and capacity (holders).
import './production.ts'
import { suite } from './suite.ts'

suite(
  'holders',
  'holders at scale: priority list, pinned directory, explicit failures',
  20,
  0xad05,
  {
    mutants: ['holders-unregistered-order', 'drilldown-skips-block'],
  },
)
