import { Badge } from '../design'
import { labels } from '../payments/Activity'
import type { Snapshot } from '../payments/api'
import { kindAmount, kindLabel, tones } from '../ui/status'

/** Server work has no local signing journal. Show its evidence without adopting the request. */
export function PendingInstructions({ pending }: { pending: Snapshot['pending'] }) {
  return pending.map(({ id, kind, units, state }) => (
    <section className="card stack" aria-label="Pending instruction" key={id}>
      <p className="eyebrow">Pending instruction</p>
      <h2 className="operation-title" tabIndex={-1}>
        {kindLabel[kind]} {kindAmount(kind, units)}
      </h2>
      <Badge tone={tones[state]}>{labels[state]}</Badge>
      <p className="operation-id-label">Operation ID</p>
      <p className="mono">{id}</p>
    </section>
  ))
}
