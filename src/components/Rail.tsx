import { useEffect, useState } from 'react'
import type { Agent, Availability, Settings, UsageSummary } from '../types'

function Meter({
  label,
  value,
  limit,
  unit,
}: {
  label: string
  value: number
  limit?: number
  unit: 'usd' | 'tok'
}) {
  const shown = unit === 'usd' ? `$${value.toFixed(2)}` : value.toLocaleString()
  const cap = limit ? (unit === 'usd' ? `$${limit}` : limit.toLocaleString()) : null
  const pct = limit ? Math.min(100, (value / limit) * 100) : null
  return (
    <div className="meter">
      <div className="meter-top">
        <span>{label}</span>
        <span className="v">
          {shown}
          {cap ? ` / ${cap}` : ''}
        </span>
      </div>
      {pct != null && (
        <div className="bar">
          <i className={pct >= 100 ? 'over' : pct >= 80 ? 'hot' : ''} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  )
}

export default function Rail({
  agent,
  settings,
  providers,
  refreshKey,
}: {
  agent: Agent | null
  settings: Settings
  providers: Record<string, { id: string; label: string }>
  refreshKey: number
}) {
  const [chain, setChain] = useState<Availability[]>([])
  const [summary, setSummary] = useState<UsageSummary | null>(null)

  // Re-poll on every settled turn and on a slow timer, so cooldown countdowns
  // and month-to-date spend stay honest without a push channel for them.
  useEffect(() => {
    let alive = true
    const load = async () => {
      if (!agent) return
      const [a, s] = await Promise.all([window.hub.availability(agent.chain), window.hub.usage.summary({})])
      if (!alive) return
      setChain(a)
      setSummary(s)
    }
    void load()
    const t = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [agent, refreshKey])

  return (
    <aside className="rail">
      <section>
        <h3>Failover chain</h3>
        {!settings.failoverEnabled && (
          <div className="warnbox" style={{ marginBottom: 10 }}>
            Failover is off — only the first model will be used.
          </div>
        )}
        <div className="chain">
          {chain.map((c, i) => (
            <div key={c.modelId} className={`chain-item ${c.blocked ? 'blocked' : 'ready'}`}>
              <span className="n">{i + 1}</span>
              <span className="nm" title={c.label}>
                {c.label}
              </span>
              <span className="st">{c.blocked ? c.blocked : 'ready'}</span>
            </div>
          ))}
          {!chain.length && <div style={{ color: 'var(--dim)', fontSize: 12 }}>No models in this agent.</div>}
        </div>
      </section>

      <section>
        <h3>This month</h3>
        {summary &&
          Object.entries(providers)
            .filter(([id]) => id !== 'cli')
            .map(([id, p]) => {
              const mtd = summary.monthToDate[id]
              const budget = summary.budgets?.[id]
              if (!mtd && !budget) return null
              return (
                <div key={id}>
                  {budget?.monthlyUsd != null || mtd?.costKnown ? (
                    <Meter
                      label={p.label}
                      value={mtd?.costUsd ?? 0}
                      limit={budget?.monthlyUsd}
                      unit="usd"
                    />
                  ) : (
                    <Meter
                      label={p.label}
                      value={mtd?.tokens ?? 0}
                      limit={budget?.monthlyTokens}
                      unit="tok"
                    />
                  )}
                </div>
              )
            })}
        {summary && !Object.keys(summary.monthToDate).length && (
          <div style={{ color: 'var(--dim)', fontSize: 12 }}>No usage recorded yet.</div>
        )}
      </section>

      <section>
        <h3>Top models</h3>
        {summary?.models.slice(0, 6).map((m) => (
          <div className="meter" key={m.modelId}>
            <div className="meter-top">
              <span title={m.label}>{m.label}</span>
              <span className="v">
                {(m.input + m.output + m.cacheRead).toLocaleString()} tok
                {m.costKnown ? ` · $${m.costUsd.toFixed(3)}` : ''}
              </span>
            </div>
          </div>
        ))}
        {summary && !summary.models.length && (
          <div style={{ color: 'var(--dim)', fontSize: 12 }}>Nothing yet.</div>
        )}
      </section>
    </aside>
  )
}
