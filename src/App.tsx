import { useEffect, useState } from 'react'
import { useHub } from './useHub'
import Chat from './components/Chat'
import Composer from './components/Composer'
import Rail from './components/Rail'
import SettingsModal from './components/Settings'
import UsagePanel from './components/UsagePanel'
import DocViewer from './components/DocViewer'
import AgentGallery from './components/AgentGallery'

export default function App() {
  const hub = useHub()
  const [showSettings, setShowSettings] = useState(false)
  const [showUsage, setShowUsage] = useState(false)
  const [showGallery, setShowGallery] = useState(false)
  const [openDoc, setOpenDoc] = useState<string | null>(null)
  const [railKey, setRailKey] = useState(0)

  // Nudge the rail after each turn so availability, spend and any files the
  // agent just wrote are current without the user hunting for a refresh.
  useEffect(() => {
    if (!hub.busy) setRailKey((k) => k + 1)
  }, [hub.busy])

  if (!hub.boot || !hub.settings) return <div className="empty">Starting…</div>

  const conv = hub.activeConversation
  const agent = hub.activeAgent
  const ws = hub.activeWorkspace
  const perm = agent?.params.permissions || 'read'

  return (
    <div className="app">
      <aside className="rail-left">
        <div className="brandbar">
          <div className="brandmark" />
          <div className="brandname">
            AI<span>HUB</span>
          </div>
        </div>

        <div className="sec-label">Agents</div>
        <div className="agent-list">
          {hub.settings.agents.map((a) => (
            <div
              key={a.id}
              className={`agent-chip ${a.id === conv?.agentId ? 'active' : ''}`}
              onClick={() => void hub.startWithAgent(a.id)}
              title={a.blurb || a.name}
            >
              <span className="agent-glyph" style={{ color: a.accent || 'var(--accent)' }}>
                {a.icon || '●'}
              </span>
              <span className="nm">{a.name}</span>
            </div>
          ))}
          <div className="agent-chip" onClick={() => setShowGallery(true)} style={{ color: 'var(--dim)' }}>
            <span className="agent-glyph">+</span>
            <span className="nm">New agent</span>
          </div>
        </div>

        <div className="sec-label">Threads</div>
        <div className="conv-list">
          {hub.conversations.map((c) => (
            <div
              key={c.id}
              className={`conv ${c.id === conv?.id ? 'active' : ''}`}
              onClick={() => hub.openInTab(c.id)}
            >
              <span className="t" title={c.title}>
                {c.title}
              </span>
              <button
                className="x"
                title="Delete"
                onClick={(e) => {
                  e.stopPropagation()
                  void hub.deleteConversation(c.id)
                }}
              >
                ✕
              </button>
            </div>
          ))}
          {!hub.conversations.length && (
            <div style={{ color: 'var(--dim)', fontSize: 12, padding: 8 }}>No threads yet.</div>
          )}
        </div>

        <div className="rail-foot">
          <button onClick={() => setShowUsage(true)}>Usage</button>
          <button onClick={() => setShowSettings(true)}>Settings</button>
        </div>
      </aside>

      <div className="main">
        <div className="tabbar">
          {hub.tabs.map((t) => {
            const c = hub.conversations.find((x) => x.id === t.conversationId)
            const streaming = hub.busy && t.id === hub.activeTabId
            return (
              <div
                key={t.id}
                className={`tab ${t.id === hub.activeTabId ? 'active' : ''}`}
                onClick={() => hub.setActiveTabId(t.id)}
              >
                {streaming && <span className="pulse" />}
                <span className="lbl">{c?.title || 'Chat'}</span>
                <button
                  className="x"
                  onClick={(e) => {
                    e.stopPropagation()
                    hub.closeTab(t.id)
                  }}
                >
                  ✕
                </button>
              </div>
            )
          })}
          <button className="ghost" style={{ alignSelf: 'center' }} onClick={() => void hub.newChat()}>
            +
          </button>
        </div>

        <div className="workbar">
          <span style={{ color: agent?.accent || 'var(--accent)' }}>{agent?.icon || '●'}</span>
          <strong style={{ fontWeight: 600, color: 'var(--text)' }}>{agent?.name}</strong>
          <span className={`perm ${perm}`} title="What this agent is allowed to do on your machine">
            {perm === 'read' ? 'read-only' : perm === 'write' ? 'can edit files' : 'full access'}
          </span>
          <span className="spacer" />
          {ws ? (
            <>
              <span className="path" title={ws}>
                {ws.length > 46 ? `…${ws.slice(-44)}` : ws}
              </span>
              <button className="ghost tiny" onClick={() => void hub.chooseWorkspace()}>
                change
              </button>
              <button className="ghost tiny" onClick={() => void hub.setWorkspace(null)}>
                clear
              </button>
            </>
          ) : (
            <button className="tiny" onClick={() => void hub.chooseWorkspace()} disabled={!conv}>
              Set workspace folder
            </button>
          )}
        </div>

        <div className="stage">
          <div className="chat">
            <Chat messages={conv?.messages ?? []} turn={hub.activeTurn} />
            <Composer
              agents={hub.settings.agents}
              agentId={conv?.agentId ?? null}
              onAgentChange={(id) => conv && void hub.setConversationAgent(conv.id, id)}
              onSend={(t) => void hub.sendMessage(t)}
              onStop={hub.stop}
              busy={hub.busy}
              disabled={!conv}
              permission={perm}
            />
          </div>

          <Rail
            agent={agent}
            settings={hub.settings}
            providers={hub.boot.providers}
            workspace={ws}
            refreshKey={railKey}
            onOpenDoc={(rel) => setOpenDoc(rel)}
          />
        </div>
      </div>

      {showSettings && (
        <SettingsModal
          boot={hub.boot}
          settings={hub.settings}
          onClose={() => {
            setShowSettings(false)
            setRailKey((k) => k + 1)
          }}
          onPatch={hub.patchSettings}
          onSaveAgent={hub.saveAgent}
        />
      )}

      {showUsage && <UsagePanel onClose={() => setShowUsage(false)} />}

      {showGallery && (
        <AgentGallery
          onClose={() => setShowGallery(false)}
          onCreate={async (templateId) => {
            const a = await hub.addAgentFromTemplate(templateId)
            setShowGallery(false)
            await hub.startWithAgent(a.id)
          }}
        />
      )}

      {openDoc && ws && <DocViewer root={ws} rel={openDoc} onClose={() => setOpenDoc(null)} />}
    </div>
  )
}
