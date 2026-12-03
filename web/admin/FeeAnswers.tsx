import { Meter } from './Charts'
import { count, decimal, percent } from './format'
import { assessService, lowBelow, poolService, topUpBelow, type Pool } from './services'
import { feeUnits, type FeeUnits } from '../../shared/units'

export type FeeCosts = { count: number; total: FeeUnits }

/** The meter's scale in fees: room for both thresholds, capped so neither tick collapses. */
const meterCap = lowBelow * 5n

function TopUpAnswer({
  left,
  top,
  enough,
  needed,
}: {
  left: bigint
  top: bigint
  enough: boolean
  needed: boolean
}) {
  const tone = needed ? 'critical' : enough ? 'ok' : 'warning'
  return (
    <section className="answer answer-lead" aria-labelledby="answer-topup">
      <h3 id="answer-topup">Pool top up</h3>
      <p className={`answer-value is-${tone}`}>
        {needed ? 'Needed' : enough ? 'Not needed' : 'Soon'}
      </p>
      <dl className="answer-facts">
        <dt>Fees left</dt>
        <dd>{count(left)}</dd>
        <dt>Top up below</dt>
        <dd>{count(topUpBelow)}</dd>
      </dl>
      <div className="answer-chart">
        <h4 id="chart-reserve">Fees the reserve covers</h4>
        <Meter
          value={left}
          max={top}
          tone={tone}
          marks={[
            { at: topUpBelow, text: `Top up at ${count(topUpBelow)}` },
            { at: lowBelow, text: `Low at ${count(lowBelow)}` },
          ]}
          label={
            `${count(left)} fees covered; ` +
            `top up below ${count(topUpBelow)}, low below ${count(lowBelow)}`
          }
        />
      </div>
    </section>
  )
}

/**
 * The Fee AMM in four answers, the one that needs action first: does the pool need a top up
 * (with the reserve meter), is there enough liquidity, what have sponsored transactions cost
 * lately, and what do fees cost in conversion. Rates come from the pool's own M, N and SCALE;
 * costs from indexed fee charges.
 */
export function FeeAnswers({
  pool,
  maxFeeUnits,
  feeSymbol,
  costs,
}: {
  pool: Pool | null
  maxFeeUnits: FeeUnits | null
  feeSymbol: string
  costs: FeeCosts | null
}) {
  if (!pool || !maxFeeUnits) return <p className="empty">Pool unavailable.</p>

  const s = assessService(poolService(pool, maxFeeUnits, feeSymbol))
  const left = s.runway ?? 0n
  const scale = BigInt(pool.at.scale)
  const spread = (rate: string) => percent(scale - BigInt(rate), scale, 2)
  const enough = s.status === 'ok'
  const needed = s.status === 'topup'
  const average = costs?.count ? feeUnits(costs.total / BigInt(costs.count)) : null
  const top = left > lowBelow * 2n ? (left < meterCap ? left : meterCap) : lowBelow * 2n
  return (
    <>
      {pool.at.block && <p className="note">Pool at finalized block {pool.at.block}</p>}
      <div className="answers" data-pool-block={pool.at.block}>
        <TopUpAnswer left={left} top={top} enough={enough} needed={needed} />
        <section className="answer" aria-labelledby="answer-liquidity">
          <h3 id="answer-liquidity">Liquidity</h3>
          <p className={`answer-value ${enough ? 'is-ok' : 'is-warning'}`}>
            {enough ? 'Enough' : 'Low'}
          </p>
          <dl className="answer-facts">
            <dt>Reserve</dt>
            <dd data-pool-reserve="">
              {decimal(s.units ?? feeUnits(0n))} <small>{feeSymbol}</small>
            </dd>
            <dt>Covers</dt>
            <dd>
              {count(left)} <small>fees</small>
            </dd>
          </dl>
        </section>
        <section className="answer" aria-labelledby="answer-costs">
          <h3 id="answer-costs">Recent fee cost</h3>
          <p className="answer-value">
            {average === null ? '—' : decimal(average)} <small>demoUSD per fee</small>
          </p>
          <dl className="answer-facts">
            <dt>Transactions</dt>
            <dd>{costs?.count ? `last ${costs.count}` : 'none yet'}</dd>
            <dt>Recent total</dt>
            <dd>
              {costs ? decimal(costs.total) : '—'} <small>demoUSD</small>
            </dd>
          </dl>
        </section>
        <section className="answer" aria-labelledby="answer-fees">
          <h3 id="answer-fees">Conversion cost</h3>
          <p className="answer-value">
            {spread(pool.at.m)} <small>per fee</small>
          </p>
          <dl className="answer-facts">
            <dt>Rebalance</dt>
            <dd>{spread(pool.at.n)}</dd>
          </dl>
        </section>
      </div>
    </>
  )
}
