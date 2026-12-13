import { useEffect, useState } from 'react'
import type { UsageSummary } from '../types'

const RANGES = [
  { label: 'Today', ms: 24 * 3600_000 },
  { label: '7 days', ms: 7 * 24 * 3600_000 },
  { label: '30 days', ms: 30 * 24 * 3600_000 },
  { label: 'All time', ms: null },
] as const

export default function UsagePanel({ onClose }: { onClose: () => void }) {
  const [range, setRange] = useState<(typeof RANGES)[number]>(RANGES[1])
  const [data, setData] = useState<UsageSummary | null>(null)

  useEffect(() => {
    void window.hub.usage.summary({ since: range.ms ? Date.now() - range.ms : 0 }).then(setData)
  }, [range])

  const peak = Math.max(1, ...(data?.daily.map((d) => d.tokens) ?? [1]))
  const anyUnknown = data?.models.some((m) => !m.costKnown)

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <h2>Usage</h2>
          <select
            style={{ width: 'auto' }}
            value={range.label}
            onChange={(e) => setRange(RANGES.find((r) => r.label === e.target.value)!)}
          >
            {RANGES.map((r) => (
              <option key={r.label} value={r.label}>
                {r.label}
              </option>
            ))}
          </select>
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal-body">
          {!data && <div className="empty">Loading…</div>}

          {data && (
            <>
              <div className="card">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ fontSize: 12, color: 'var(--dim)' }}>Tokens</div>
                    <div style={{ fontSize: 22, fontFamily: 'var(--mono)' }}>
                      {data.totals.tokens.toLocaleString()}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 12, color: 'var(--dim)' }}>Cost</div>
                    <div style={{ fontSize: 22, fontFamily: 'var(--mono)' }}>
                      ${data.totals.costUsd.toFixed(2)}
                      {!data.totals.costKnown && <span style={{ fontSize: 13, color: 'var(--warn)' }}> +?</span>}
                    </div>
                  </div>
                </div>
                {!data.totals.costKnown && (
                  <div className="hint" style={{ color: 'var(--warn)' }}>
                    Partial: some models have no rate set, so their spend is not included. Add rates in
                    Settings → Rates &amp; budgets.
                  </div>
                )}
              </div>

              {data.daily.length > 0 && (
                <div className="card">
                  <div className="card-head">
                    <strong>Tokens per day</strong>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 90 }}>
                    {data.daily.map((d) => (
                      <div
                        key={d.day}
                        title={`${d.day}: ${d.tokens.toLocaleString()} tokens`}
                        style={{
                          flex: 1,
                          minWidth: 4,
                          height: `${Math.max(2, (d.tokens / peak) * 100)}%`,
                          background: 'var(--accent)',
                          borderRadius: '2px 2px 0 0',
                          opacity: 0.85,
                        }}
                      />
                    ))}
                  </div>
                </div>
              )}

              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th className="num">Calls</th>
                    <th className="num">In</th>
                    <th className="num">Cached</th>
                    <th className="num">Out</th>
                    <th className="num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {data.models.map((m) => (
                    <tr key={m.modelId}>
                      <td>{m.label}</td>
                      <td className="num">{m.calls}</td>
                      <td className="num">{m.input.toLocaleString()}</td>
                      <td className="num">{m.cacheRead ? m.cacheRead.toLocaleString() : '—'}</td>
                      <td className="num">{m.output.toLocaleString()}</td>
                      <td className="num">{m.costKnown ? `$${m.costUsd.toFixed(4)}` : '—'}</td>
                    </tr>
                  ))}
                  {!data.models.length && (
                    <tr>
                      <td colSpan={6} style={{ color: 'var(--dim)' }}>
                        No usage in this range.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>

              {anyUnknown && (
                <p className="hint">
                  A “—” in the cost column means no rate is configured for that model, not that it was free.
                  CLI-backed models are unmetered by design.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
