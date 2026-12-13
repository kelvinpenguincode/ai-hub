import { useEffect, useState } from 'react'
import { useHub } from './useHub'
import Chat from './components/Chat'
import Composer from './components/Composer'
import Rail from './components/Rail'
import SettingsModal from './components/Settings'
import UsagePanel from './components/UsagePanel'

export default function App() {
  const hub = useHub()
  const [showSettings, setShowSettings] = useState(false)
  const [showUsage, setShowUsage] = useState(false)
  const [railKey, setRailKey] = useState(0)

  // Nudge the rail to re-read availability and spend the moment a turn ends.
  useEffect(() => {
    if (!hub.busy) setRailKey((k) => k + 1)
  }, [hub.busy])

  if (!hub.boot || !hub.settings) {
    return <div className="empty">Starting…</div>
  }

  const conv = hub.activeConversation

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar-head">
          <span className="brand">AI Hub</span>
          <button className="ghost" title="New chat" onClick={() => void hub.newChat()}>
            + New
          </button>
        </div>

        <div className="conv-list">
          {hub.conversations.map((c) => (
            <div
              key={c.id}
              className={`conv ${c.id === conv?.id ? 'active' : ''}`}
              onClick={() => hub.openInTab(c.id)}
            >
              <span className="conv-title" title={c.title}>
                {c.title}
              </span>
              <button
                className="x"
                title="Delete conversation"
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
            <div style={{ color: 'var(--dim)', fontSize: 12, padding: 10 }}>No chats yet.</div>
          )}
        </div>

        <div className="sidebar-foot">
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
                {streaming && <span className="dot" />}
                <span className="tab-label">{c?.title || 'Chat'}</span>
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

        <div className="workspace">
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
            />
          </div>

          <Rail
            agent={hub.activeAgent}
            settings={hub.settings}
            providers={hub.boot.providers}
            refreshKey={railKey}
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
    </div>
  )
}
