// The database class's mutant and reachability properties, against its pinned witness
// (sim/faults/classes.ts). Each class has its own file, so the push check runs them in parallel.
import { classProperties } from './classes.ts'

classProperties('database')
