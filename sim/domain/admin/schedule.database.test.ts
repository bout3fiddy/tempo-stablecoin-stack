// The backing report equals an independent model after every step of a generated schedule
// (sim/domain/admin/operator.ts, phase `schedule`), over the whole simulated service: deposits,
// transfers to an external wallet or the treasury, redemptions whose payout the operator holds,
// and releases. The model places each command's effect at the block the chain included it in and
// judges every report, including reads taken before an effect was final, at the report's own pin:
// cash, supply, funded, unpaid, post-pin debits, fees, external liability, every holder, a zero
// difference. Replaces server/admin/report.database.test.ts (generated ledger schedules).
import './production.ts'
import { suite } from './suite.ts'

suite('schedule', 'the backing report equals the model after every step of a schedule', 20, 0xad01)
