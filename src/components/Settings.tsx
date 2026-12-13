import { useState } from 'react'
import type { Agent, Bootstrap, KeyStatus, ModelEntry, ProviderId, Settings as S } from '../types'

type Tab = 'keys' | 'agents' | 'rates' | 'cli' | 'endpoint'

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export default function SettingsModal({
  boot,
  settings,
  onClose,
  onPatch,
  onSaveAgent,
}: {
  boot: Bootstrap
  settings: S
  onClose: () => void
  onPatch: (p: Partial<S>) => Promise<S>
  onSaveAgent: (a: Agent) => Promise<void>
}) {
  const [tab, setTab] = useState<Tab>('keys')
  const [keyStatus, setKeyStatus] = useState<Record<ProviderId, KeyStatus>>(boot.keyStatus)
  const [rates, setRates] = useState(boot.rates)

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal-tabs">
          {(
            [
              ['keys', 'API keys'],
              ['agents', 'Agents & chains'],
              ['rates', 'Rates & budgets'],
              ['cli', 'Local CLIs'],
              ['endpoint', 'Copilot endpoint'],
            ] as [Tab, string][]
          ).map(([id, label]) => (
            <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>

        <div className="modal-body">
          {tab === 'keys' && (
            <KeysTab
              boot={boot}
              status={keyStatus}
              onChange={setKeyStatus}
              failoverEnabled={settings.failoverEnabled}
              onToggleFailover={(v) => void onPatch({ failoverEnabled: v })}
            />
          )}
          {tab === 'agents' && (
            <AgentsTab models={boot.models} settings={settings} onSaveAgent={onSaveAgent} />
          )}
          {tab === 'rates' && (
            <RatesTab
              models={boot.models}
              rates={rates}
              budgets={settings.budgets}
              providers={boot.providers}
              onRate={async (id, r) => setRates(await window.hub.rates.set(id, r))}
              onBudgets={(b) => void onPatch({ budgets: b })}
            />
          )}
          {tab === 'cli' && <CliTab boot={boot} settings={settings} onPatch={onPatch} />}
          {tab === 'endpoint' && <EndpointTab settings={settings} onPatch={onPatch} />}
        </div>
      </div>
    </div>
  )
}

/* ------------------------------- keys ---------------------------------- */

function KeysTab({
  boot,
  status,
  onChange,
  failoverEnabled,
  onToggleFailover,
}: {
  boot: Bootstrap
  status: Record<ProviderId, KeyStatus>
  onChange: (s: Record<ProviderId, KeyStatus>) => void
  failoverEnabled: boolean
  onToggleFailover: (v: boolean) => void
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  async function save(id: ProviderId) {
    const next = await window.hub.keys.set(id, drafts[id] ?? '')
    onChange(next)
    setDrafts((d) => ({ ...d, [id]: '' }))
  }

  return (
    <>
      {!boot.keychainAvailable && (
        <div className="warnbox">
          Your OS keychain is unavailable, so keys cannot be stored securely. The app will not write them to
          disk in plaintext — set the provider environment variables instead (shown below per provider).
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <strong>Automatic failover</strong>
          <span className={`pill ${failoverEnabled ? 'on' : 'off'}`}>{failoverEnabled ? 'on' : 'off'}</span>
        </div>
        <label className="row" style={{ gap: 8 }}>
          <input
            type="checkbox"
            style={{ width: 'auto' }}
            checked={failoverEnabled}
            onChange={(e) => onToggleFailover(e.target.checked)}
          />
          <span>Move down the agent's chain when a model is rate-limited, out of quota, or over budget.</span>
        </label>
      </div>

      {Object.values(boot.providers)
        .filter((p) => p.id !== 'cli')
        .map((p) => {
          const st = status[p.id]
          return (
            <div className="card" key={p.id}>
              <div className="card-head">
                <strong>{p.label}</strong>
                <span className={`pill ${st?.configured ? 'on' : 'off'}`}>
                  {st?.configured ? `configured (${st.source})` : 'not configured'}
                </span>
              </div>
              <div className="row">
                <input
                  type="password"
                  placeholder={st?.configured ? 'Replace key…' : 'Paste API key…'}
                  value={drafts[p.id] ?? ''}
                  onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                />
                <button onClick={() => void save(p.id)} disabled={!drafts[p.id]}>
                  Save
                </button>
                {st?.source === 'keychain' && (
                  <button
                    className="danger"
                    onClick={async () => onChange(await window.hub.keys.set(p.id, null))}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="hint">
                Encrypted with your OS keychain. Also read from <code>{p.keyEnv}</code> if set. Keys are never
                exposed to the UI layer and cannot be read back.
              </div>
            </div>
          )
        })}
    </>
  )
}

/* ------------------------------ agents --------------------------------- */

function AgentsTab({
  models,
  settings,
  onSaveAgent,
}: {
  models: ModelEntry[]
  settings: S
  onSaveAgent: (a: Agent) => Promise<void>
}) {
  const [editing, setEditing] = useState<Agent>(settings.agents[0])
  const agent = settings.agents.find((a) => a.id === editing.id) ?? settings.agents[0]
  const [draft, setDraft] = useState<Agent>(agent)

  function pick(id: string) {
    const a = settings.agents.find((x) => x.id === id)!
    setEditing(a)
    setDraft(a)
  }

  const activeModel = models.find((m) => m.id === draft.chain[0])

  return (
    <>
      <div className="field">
        <label>Agent</label>
        <div className="row">
          <select value={draft.id} onChange={(e) => pick(e.target.value)}>
            {settings.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <button
            onClick={() => {
              const fresh: Agent = {
                id: crypto.randomUUID(),
                name: 'New agent',
                system: '',
                chain: [models[0].id],
                params: { effort: 'high', thinking: true, maxTokens: 32000 },
              }
              setDraft(fresh)
              setEditing(fresh)
            }}
          >
            New
          </button>
        </div>
      </div>

      <div className="field">
        <label>Name</label>
        <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
      </div>

      <div className="field">
        <label>System prompt</label>
        <textarea
          rows={4}
          value={draft.system}
          onChange={(e) => setDraft({ ...draft, system: e.target.value })}
        />
      </div>

      <div className="field">
        <label>Model chain — tried in order</label>
        <div className="chain-editor">
          {draft.chain.map((id, i) => (
            <div className="ce-row" key={`${id}-${i}`}>
              <span style={{ color: 'var(--dim)', fontFamily: 'var(--mono)', fontSize: 11 }}>{i + 1}</span>
              <select
                value={id}
                onChange={(e) => {
                  const chain = [...draft.chain]
                  chain[i] = e.target.value
                  setDraft({ ...draft, chain })
                }}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
              <button
                className="ghost"
                disabled={i === 0}
                onClick={() => {
                  const chain = [...draft.chain]
                  ;[chain[i - 1], chain[i]] = [chain[i], chain[i - 1]]
                  setDraft({ ...draft, chain })
                }}
              >
                ↑
              </button>
              <button
                className="ghost danger"
                disabled={draft.chain.length === 1}
                onClick={() => setDraft({ ...draft, chain: draft.chain.filter((_, j) => j !== i) })}
              >
                ✕
              </button>
            </div>
          ))}
          <button onClick={() => setDraft({ ...draft, chain: [...draft.chain, models[0].id] })}>
            + Add fallback
          </button>
        </div>
      </div>

      <div className="grid-2">
        <div className="field">
          <label>Effort</label>
          <select
            value={draft.params.effort ?? 'high'}
            onChange={(e) => setDraft({ ...draft, params: { ...draft.params, effort: e.target.value as Agent['params']['effort'] } })}
          >
            {EFFORTS.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Max output tokens</label>
          <input
            type="number"
            value={draft.params.maxTokens ?? 32000}
            onChange={(e) => setDraft({ ...draft, params: { ...draft.params, maxTokens: Number(e.target.value) } })}
          />
        </div>
      </div>

      <div className="field">
        <label>What this agent may do on your machine</label>
        <select
          value={draft.params.permissions ?? 'read'}
          onChange={(e) =>
            setDraft({ ...draft, params: { ...draft.params, permissions: e.target.value as Agent['params']['permissions'] } })
          }
        >
          <option value="read">Read only — can look at files, cannot change them</option>
          <option value="write">Can edit files inside the workspace folder</option>
          <option value="full">Full access — can also run shell commands</option>
        </select>
        {draft.params.permissions === 'full' && (
          <div className="dangerbox" style={{ marginTop: 8, marginBottom: 0 }}>
            This agent can run commands on your computer without asking. Only use it for agents you trust
            in folders you are willing to let it change.
          </div>
        )}
        <div className="hint">
          Applies to CLI-backed models, which is where file and shell access comes from. Agents default to
          read-only.
        </div>
      </div>

      <div className="field">
        <label className="row" style={{ gap: 8 }}>
          <input
            type="checkbox"
            style={{ width: 'auto' }}
            checked={draft.params.thinking !== false}
            onChange={(e) => setDraft({ ...draft, params: { ...draft.params, thinking: e.target.checked } })}
          />
          <span>Enable extended thinking where the model supports it</span>
        </label>
        <label className="row" style={{ gap: 8, marginTop: 6 }}>
          <input
            type="checkbox"
            style={{ width: 'auto' }}
            checked={Boolean(draft.params.showReasoning)}
            onChange={(e) => setDraft({ ...draft, params: { ...draft.params, showReasoning: e.target.checked } })}
          />
          <span>Show the reasoning summary in the transcript</span>
        </label>
      </div>

      <div className="field">
        <label>Temperature</label>
        <input
          type="number"
          step="0.1"
          min="0"
          max="2"
          placeholder="provider default"
          value={draft.params.temperature ?? ''}
          onChange={(e) =>
            setDraft({
              ...draft,
              params: { ...draft.params, temperature: e.target.value === '' ? undefined : Number(e.target.value) },
            })
          }
        />
        <div className="hint">
          {activeModel && !activeModel.caps.sampling
            ? `${activeModel.label} rejects temperature with a 400, so it is dropped automatically for that model and applied to the others in the chain.`
            : 'Left blank uses each provider’s default. Models that reject sampling parameters have it dropped automatically.'}
        </div>
      </div>

      <div className="row">
        <button className="primary" onClick={() => void onSaveAgent(draft)}>
          Save agent
        </button>
        <button
          className="danger"
          disabled={settings.agents.length < 2}
          onClick={async () => {
            await window.hub.agents.remove(draft.id)
            pick(settings.agents.filter((a) => a.id !== draft.id)[0].id)
          }}
        >
          Delete
        </button>
      </div>
    </>
  )
}

/* --------------------------- rates & budgets --------------------------- */

function RatesTab({
  models,
  rates,
  budgets,
  providers,
  onRate,
  onBudgets,
}: {
  models: ModelEntry[]
  rates: Record<string, { in: number; out: number }>
  budgets: S['budgets']
  providers: Bootstrap['providers']
  onRate: (id: string, r: { in: number; out: number } | null) => Promise<void>
  onBudgets: (b: S['budgets']) => void
}) {
  const [local, setLocal] = useState(budgets)

  return (
    <>
      <div className="warnbox">
        Claude rates ship pre-filled from Anthropic's published API pricing. OpenAI, Gemini and Copilot are
        intentionally blank — the app will not invent a rate and show you a made-up dollar figure. Until you
        fill them in, those providers are metered in tokens and their cost column reads “—”.
      </div>

      <h3 style={{ fontSize: 12, color: 'var(--dim)', textTransform: 'uppercase' }}>Monthly budgets</h3>
      <p className="hint" style={{ marginTop: 0 }}>
        This is what “when one runs out, switch to the next” means for metered keys: providers rarely warn you
        in advance, so the app enforces the ceiling you declare here and skips that provider once it is hit.
      </p>
      {Object.values(providers)
        .filter((p) => p.id !== 'cli')
        .map((p) => (
          <div className="card" key={p.id}>
            <div className="card-head">
              <strong>{p.label}</strong>
            </div>
            <div className="grid-2">
              <div>
                <label style={{ fontSize: 12, color: 'var(--muted)' }}>Max USD / month</label>
                <input
                  type="number"
                  step="1"
                  placeholder="no limit"
                  value={local[p.id]?.monthlyUsd ?? ''}
                  onChange={(e) =>
                    setLocal({
                      ...local,
                      [p.id]: {
                        ...local[p.id],
                        monthlyUsd: e.target.value === '' ? undefined : Number(e.target.value),
                      },
                    })
                  }
                />
              </div>
              <div>
                <label style={{ fontSize: 12, color: 'var(--muted)' }}>Max tokens / month</label>
                <input
                  type="number"
                  step="100000"
                  placeholder="no limit"
                  value={local[p.id]?.monthlyTokens ?? ''}
                  onChange={(e) =>
                    setLocal({
                      ...local,
                      [p.id]: {
                        ...local[p.id],
                        monthlyTokens: e.target.value === '' ? undefined : Number(e.target.value),
                      },
                    })
                  }
                />
              </div>
            </div>
          </div>
        ))}
      <button className="primary" onClick={() => onBudgets(local)}>
        Save budgets
      </button>

      <h3 style={{ fontSize: 12, color: 'var(--dim)', textTransform: 'uppercase', marginTop: 26 }}>
        Per-model rates (USD per 1M tokens)
      </h3>
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th className="num">Input</th>
            <th className="num">Output</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {models
            .filter((m) => m.provider !== 'cli')
            .map((m) => {
              const r = rates[m.id] ?? m.price
              return (
                <tr key={m.id}>
                  <td>{m.label}</td>
                  <td className="num">
                    <input
                      style={{ width: 90, textAlign: 'right' }}
                      type="number"
                      step="0.01"
                      placeholder="—"
                      defaultValue={r?.in ?? ''}
                      id={`in-${m.id}`}
                    />
                  </td>
                  <td className="num">
                    <input
                      style={{ width: 90, textAlign: 'right' }}
                      type="number"
                      step="0.01"
                      placeholder="—"
                      defaultValue={r?.out ?? ''}
                      id={`out-${m.id}`}
                    />
                  </td>
                  <td>
                    <button
                      className="ghost"
                      onClick={() => {
                        const i = (document.getElementById(`in-${m.id}`) as HTMLInputElement).value
                        const o = (document.getElementById(`out-${m.id}`) as HTMLInputElement).value
                        void onRate(m.id, i === '' || o === '' ? null : { in: Number(i), out: Number(o) })
                      }}
                    >
                      Set
                    </button>
                  </td>
                </tr>
              )
            })}
        </tbody>
      </table>
    </>
  )
}

/* ------------------------------- CLIs ---------------------------------- */

function CliTab({ boot, settings, onPatch }: { boot: Bootstrap; settings: S; onPatch: (p: Partial<S>) => Promise<S> }) {
  const [local, setLocal] = useState(settings.cli)
  const cliModels = boot.models.filter((m) => m.provider === 'cli')

  return (
    <>
      <div className="warnbox">
        CLI agents use your existing subscriptions instead of metered API keys. The prompt is passed on
        <strong> stdin</strong>, never on the command line, so prompt text cannot alter the command that runs.
        Flags change between CLI releases, which is why the argv template is editable rather than baked in.
        Only the <code>claude</code> preset reports token counts; the others are unmetered and show “—”.
      </div>

      {cliModels.map((m) => {
        const preset = boot.cliPresets[m.id] || { command: '', args: [], format: 'text' }
        const cur = local[m.id] || {}
        return (
          <div className="card" key={m.id}>
            <div className="card-head">
              <strong>{m.label}</strong>
              <span className="pill">{cur.format ?? preset.format}</span>
            </div>
            <div className="grid-2">
              <div>
                <label style={{ fontSize: 12, color: 'var(--muted)' }}>Command</label>
                <input
                  value={cur.command ?? preset.command}
                  onChange={(e) => setLocal({ ...local, [m.id]: { ...cur, command: e.target.value } })}
                />
              </div>
              <div>
                <label style={{ fontSize: 12, color: 'var(--muted)' }}>Output format</label>
                <select
                  value={cur.format ?? preset.format}
                  onChange={(e) =>
                    setLocal({ ...local, [m.id]: { ...cur, format: e.target.value as 'text' | 'ndjson' } })
                  }
                >
                  <option value="text">text</option>
                  <option value="ndjson">ndjson (streams + token counts)</option>
                </select>
              </div>
            </div>
            <div style={{ marginTop: 10 }}>
              <label style={{ fontSize: 12, color: 'var(--muted)' }}>Arguments (one per line)</label>
              <textarea
                rows={3}
                value={(cur.args ?? preset.args).join('\n')}
                onChange={(e) =>
                  setLocal({
                    ...local,
                    [m.id]: { ...cur, args: e.target.value.split('\n').filter((s) => s.trim() !== '') },
                  })
                }
              />
            </div>
          </div>
        )
      })}

      <button className="primary" onClick={() => void onPatch({ cli: local })}>
        Save CLI settings
      </button>
    </>
  )
}

/* ----------------------------- endpoint -------------------------------- */

function EndpointTab({ settings, onPatch }: { settings: S; onPatch: (p: Partial<S>) => Promise<S> }) {
  const [local, setLocal] = useState(settings.oaicompat)
  return (
    <>
      <div className="warnbox">
        GitHub Copilot has no officially documented public chat API for third-party desktop apps. Two routes
        are supported here: drive the <code>copilot</code> CLI from the Local CLIs tab (uses your existing
        Copilot subscription), or point this at an OpenAI-compatible endpoint you are entitled to use. Make
        sure whichever route you pick is permitted by your Copilot plan's terms.
      </div>
      <div className="field">
        <label>Base URL</label>
        <input
          placeholder="https://host/v1"
          value={local.baseURL}
          onChange={(e) => setLocal({ ...local, baseURL: e.target.value })}
        />
        <div className="hint">
          Must speak the OpenAI Chat Completions format. Set the matching key under API keys → “Copilot /
          OpenAI-compatible”.
        </div>
      </div>
      <button className="primary" onClick={() => void onPatch({ oaicompat: local })}>
        Save endpoint
      </button>
    </>
  )
}
