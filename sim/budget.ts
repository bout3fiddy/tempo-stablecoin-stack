// Seed budgets of the simulation properties (Decision 4): the push check runs a
// small budget of each property plus every pinned witness (sim/witnesses.ts) and saved regression
// seed; large sweeps run on demand (`npm run sim:sweep`, which sets SIM_SWEEP=1).
//
// A property's push count keeps it exercised on every push; its sweep count is at least the count
// it ran on every push before the budget. fast-check draws run i from the property's seed and i
// alone, so the push runs are the first runs of the sweep: a push failure replays in the sweep.
// tools/ci/check.py passes SIM_SWEEP to every test and keys its pass cache on it, so a push pass
// never stands in for a sweep pass.

/** Whether this process runs the sweep (SIM_SWEEP=1) rather than the push budget. */
export const sweeping = process.env.SIM_SWEEP === '1'

/** Runs of a property: `push` on the push path, `sweep` in a sweep. */
export function runs(push: number, sweep: number): number {
  if (!Number.isSafeInteger(push) || push < 1 || !Number.isSafeInteger(sweep) || sweep < push)
    throw new Error(`a budget needs 1 <= push <= sweep, got push ${push} and sweep ${sweep}`)

  return sweeping ? sweep : push
}
