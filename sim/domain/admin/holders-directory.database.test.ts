// The holders phase's directory mutant (sim/domain/admin/operator.ts), apart from
// holders.database.test.ts to keep each file within the push budget: a directory page that reads
// holders past its pin moves when a later block lands. Confirmed on its pinned witness, on which
// the real code passes.
import './production.ts'
import { suite } from './suite.ts'

suite('holders', 'holders at scale (directory mutant)', 20, 0xad07, {
  property: false,
  mutants: ['directory-unpinned'],
})
