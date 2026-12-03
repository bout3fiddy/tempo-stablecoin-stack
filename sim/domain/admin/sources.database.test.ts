// The operator's bank sources at scale (sim/domain/admin/operator.ts, phase `sources`), over the
// whole simulated service: long balanced history, expired redemptions with no legs, sponsor fee
// observations and an older redemption whose payout is held. The report has exact totals over
// every source and lists the first 512 in its documented order (the held burn first); it bounds
// and states its observation and source cuts in JSON and HTML; pages after the cut reach the
// oldest source, each once, and stay fixed when newer sources arrive; malformed, repeated or extra
// cursors are refused; a checkpoint off the finalized chain is a mismatch, not a transport
// failure, and the report recovers once it is back. Replaces server/admin/capacity, paging
// (sources) and checkpoint database tests.
import './production.ts'
import { suite } from './suite.ts'

suite('sources', 'bank sources at scale: exact totals, bounded lists, stable pages', 20, 0xad03)
