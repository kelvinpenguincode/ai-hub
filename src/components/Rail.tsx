import { useCallback, useEffect, useState } from 'react'
import type { Agent, Availability, CliInfo, FileEntry, McpServer, Settings, UsageSummary } from '../types'

type Pane = 'chain' | 'files' | 'docs' | 'integrations'

function Meter({ label, value, limit, unit }: { label: string; value: number; limit?: number; unit: 'usd' | 'tok' }) {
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

function relTime(ms: number | null) {
  if (!ms) return ''
  const d = Date.now() - ms
  const m = Math.round(d / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h`
  return `${Math.round(h / 24)}d`
}

export default function Rail({
  agent,
  settings,
  providers,
  workspace,
  refreshKey,
  onOpenDoc,
}: {
  agent: Agent | null
  settings: Settings
  providers: Record<string, { id: string; label: string }>
  workspace: string | null
  refreshKey: number
  onOpenDoc: (rel: string) => void
}) {
  const [pane, setPane] = useState<Pane>('chain')
  const [chain, setChain] = useState<Availability[]>([])
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [files, setFiles] = useState<FileEntry[]>([])
  const [dir, setDir] = useState('.')
  const [docs, setDocs] = useState<FileEntry[]>([])
  const [servers, setServers] = useState<McpServer[] | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)
  const [clis, setClis] = useState<CliInfo[]>([])

  useEffect(() => {
    let alive = true
    const load = async () => {
      if (!agent) return
      const [a, s, c] = await Promise.all([
        window.hub.availability(agent.chain),
        window.hub.usage.summary({}),
        window.hub.integrations.clis(),
      ])
      if (!alive) return
      setChain(a)
      setSummary(s)
      setClis(c)
    }
    void load()
    const t = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [agent, refreshKey])

  // Re-read the folder after each turn: an agent that just wrote a file
  // should have it appear without the user hunting for a refresh button.
  useEffect(() => {
    let alive = true
    if (!workspace) {
      setFiles([])
      setDocs([])
      return
    }
    void (async () => {
      const [f, d] = await Promise.all([
        window.hub.workspace.list({ root: workspace, rel: dir }),
        window.hub.workspace.docs({ root: workspace }),
      ])
      if (!alive) return
      setFiles(f.entries)
      setDocs(d.docs)
    })()
    return () => {
      alive = false
    }
  }, [workspace, dir, refreshKey])

  const loadMcp = useCallback(async () => {
    setMcpBusy(true)
    try {
      const res = await window.hub.integrations.mcp('cli:claude')
      setServers(res.servers)
    } finally {
      setMcpBusy(false)
    }
  }, [])

  useEffect(() => {
    if (pane === 'integrations' && servers === null && !mcpBusy) void loadMcp()
  }, [pane, servers, mcpBusy, loadMcp])

  return (
    <aside className="rail-right">
      <div className="rail-tabs">
        {(
          [
            ['chain', 'Models'],
            ['files', 'Files'],
            ['docs', 'Docs'],
            ['integrations', 'Apps'],
          ] as [Pane, string][]
        ).map(([id, label]) => (
          <button key={id} className={pane === id ? 'active' : ''} onClick={() => setPane(id)}>
            {label}
          </button>
        ))}
      </div>

      <div className="rail-body">
        {pane === 'chain' && (
          <>
            <section>
              <h4>Failover chain</h4>
              {!settings.failoverEnabled && (
                <div className="warnbox">Failover is off — only the first model is used.</div>
              )}
              <div className="chain">
                {chain.map((c, i) => (
                  <div key={c.modelId} className={`chain-item ${c.blocked ? 'blocked' : 'ready'}`}>
                    <span className="n">{i + 1}</span>
                    <span className="nm" title={c.label}>
                      {c.label}
                    </span>
                    <span className="st">{c.blocked || 'ready'}</span>
                  </div>
                ))}
                {!chain.length && <div style={{ color: 'var(--dim)', fontSize: 12 }}>No models in this agent.</div>}
              </div>
              {chain.some((c) => c.rateLimit?.resetsAt) && (
                <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--dim)' }}>
                  {chain
                    .filter((c) => c.rateLimit?.resetsAt)
                    .map((c) => (
                      <div key={c.modelId}>
                        {c.label}: {c.rateLimit!.window?.replace('_', '-')} window resets{' '}
                        {new Date(c.rateLimit!.resetsAt!).toLocaleTimeString()}
                      </div>
                    ))}
                </div>
              )}
            </section>

            <section>
              <h4>This month</h4>
              {summary &&
                Object.entries(providers)
                  .map(([id, p]) => {
                    const mtd = summary.monthToDate[id]
                    const budget = summary.budgets?.[id]
                    if (!mtd && !budget) return null
                    const useUsd = budget?.monthlyUsd != null || mtd?.costKnown
                    return (
                      <Meter
                        key={id}
                        label={p.label}
                        value={useUsd ? mtd?.costUsd ?? 0 : mtd?.tokens ?? 0}
                        limit={useUsd ? budget?.monthlyUsd : budget?.monthlyTokens}
                        unit={useUsd ? 'usd' : 'tok'}
                      />
                    )
                  })
                  .filter(Boolean)}
              {summary && !Object.keys(summary.monthToDate).length && (
                <div style={{ color: 'var(--dim)', fontSize: 12 }}>No usage recorded yet.</div>
              )}
            </section>
          </>
        )}

        {pane === 'files' && (
          <section>
            <h4>Workspace</h4>
            {!workspace && (
              <div style={{ color: 'var(--dim)', fontSize: 12.5, lineHeight: 1.6 }}>
                No folder set. Choose one in the bar above to let this agent read and write real files.
              </div>
            )}
            {workspace && (
              <>
                {dir !== '.' && (
                  <div className="filerow" onClick={() => setDir(dir.split('/').slice(0, -1).join('/') || '.')}>
                    <span className="ic">↰</span>
                    <span className="nm">..</span>
                  </div>
                )}
                {files.map((f) => (
                  <div
                    className="filerow"
                    key={f.rel}
                    onClick={() => (f.dir ? setDir(f.rel) : f.text ? onOpenDoc(f.rel) : undefined)}
                    title={f.rel}
                  >
                    <span className="ic">{f.dir ? '▸' : f.doc ? '▤' : '·'}</span>
                    <span className="nm">{f.name}</span>
                    {f.mtime && <span className="mt">{relTime(f.mtime)}</span>}
                  </div>
                ))}
                {!files.length && <div style={{ color: 'var(--dim)', fontSize: 12 }}>Empty folder.</div>}
              </>
            )}
          </section>
        )}

        {pane === 'docs' && (
          <section>
            <h4>Documents</h4>
            {!workspace && (
              <div style={{ color: 'var(--dim)', fontSize: 12.5, lineHeight: 1.6 }}>
                Set a workspace folder to collect plans, notes and write-ups here.
              </div>
            )}
            {workspace &&
              docs.map((d) => (
                <div className="filerow" key={d.rel} onClick={() => onOpenDoc(d.rel)} title={d.rel}>
                  <span className="ic">▤</span>
                  <span className="nm">{d.name}</span>
                  {d.mtime && <span className="mt">{relTime(d.mtime)}</span>}
                </div>
              ))}
            {workspace && !docs.length && (
              <div style={{ color: 'var(--dim)', fontSize: 12, lineHeight: 1.6 }}>
                No .md or .txt files yet. Ask the Planner to write one.
              </div>
            )}
          </section>
        )}

        {pane === 'integrations' && (
          <>
            <section>
              <h4>Providers on this computer</h4>
              {clis.map((c) => {
                const state = !c.installed ? 'error' : c.authProblem ? 'needs-auth' : 'connected'
                return (
                  <div className={`integ ${state}`} key={c.id} title={c.path || 'not found on PATH'}>
                    <span className="dot" />
                    <span className="nm">{c.label}</span>
                    <span className="mt">
                      {!c.installed ? 'not installed' : c.authProblem ? 'needs sign-in' : 'ready'}
                    </span>
                  </div>
                )
              })}
              {clis.some((c) => c.authProblem) && (
                <button
                  className="tiny"
                  style={{ width: '100%', marginTop: 6 }}
                  onClick={async () => {
                    await window.hub.integrations.retryAuth()
                    setClis(await window.hub.integrations.clis())
                  }}
                >
                  I've signed in — re-check
                </button>
              )}
              <div style={{ color: 'var(--dim)', fontSize: 11.5, marginTop: 9, lineHeight: 1.6 }}>
                A CLI that needs sign-in is skipped rather than retried on every turn. Sign in with that
                tool directly, then re-check.
              </div>
            </section>

            <section>
            <h4>
              Integrations
              <button className="ghost tiny" style={{ float: 'right' }} onClick={() => void loadMcp()}>
                {mcpBusy ? '…' : 'refresh'}
              </button>
            </h4>
            {mcpBusy && servers === null && (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>Checking servers…</div>
            )}
            {servers?.map((s) => (
              <div className={`integ ${s.status}`} key={s.name} title={s.endpoint}>
                <span className="dot" />
                <span className="nm">{s.name}</span>
                {s.status !== 'connected' && <span className="mt">{s.statusText}</span>}
              </div>
            ))}
            {servers && !servers.length && !mcpBusy && (
              <div style={{ color: 'var(--dim)', fontSize: 12, lineHeight: 1.6 }}>
                No MCP servers configured. Add them to the Claude CLI (<code>claude mcp add</code>) and they
                become available to every agent here.
              </div>
            )}
            <div style={{ color: 'var(--dim)', fontSize: 11.5, marginTop: 10, lineHeight: 1.6 }}>
              Integrations are configured in the CLI, which already handles their transport and auth. This
              panel reads that configuration rather than keeping a second copy.
            </div>
            </section>
          </>
        )}
      </div>
    </aside>
  )
}
