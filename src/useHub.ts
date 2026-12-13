import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Agent, Attempt, Bootstrap, Conversation, Message, Settings, ToolEvent } from './types'

/** A tab is a view onto a conversation; closing a tab never deletes history. */
export interface Tab {
  id: string
  conversationId: string
}

export interface LiveTurn {
  streamId: string
  conversationId: string
  assistantId: string
  text: string
  reasoning: string
  notes: string[]
  attempts: Attempt[]
  tools: ToolEvent[]
}

export function useHub() {
  const [boot, setBoot] = useState<Bootstrap | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [live, setLive] = useState<Record<string, LiveTurn>>({})

  // Streaming deltas arrive far faster than React should re-render. Tokens
  // accumulate in a ref and flush on an animation frame, so a fast model does
  // not cause one re-render per token.
  const pending = useRef<Record<string, { text: string; reasoning: string }>>({})
  const raf = useRef<number | null>(null)

  const flush = useCallback(() => {
    raf.current = null
    const batch = pending.current
    pending.current = {}
    const ids = Object.keys(batch)
    if (!ids.length) return
    setLive((prev) => {
      const next = { ...prev }
      for (const id of ids) {
        const cur = next[id]
        if (!cur) continue
        next[id] = {
          ...cur,
          text: cur.text + batch[id].text,
          reasoning: cur.reasoning + batch[id].reasoning,
        }
      }
      return next
    })
  }, [])

  const queue = useCallback(
    (streamId: string, field: 'text' | 'reasoning', chunk: string) => {
      const slot = (pending.current[streamId] ||= { text: '', reasoning: '' })
      slot[field] += chunk
      if (raf.current == null) raf.current = requestAnimationFrame(flush)
    },
    [flush],
  )

  useEffect(() => {
    let cancelled = false
    window.hub.bootstrap().then((b) => {
      if (cancelled) return
      setBoot(b)
      setSettings(b.settings)
      setConversations(b.conversations)
      if (b.conversations.length) {
        const first = b.conversations[0]
        const tab = { id: crypto.randomUUID(), conversationId: first.id }
        setTabs([tab])
        setActiveTabId(tab.id)
      }
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Open a first conversation if the user has none yet.
  useEffect(() => {
    if (!boot || conversations.length || tabs.length) return
    void newChat()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boot, conversations.length, tabs.length])

  useEffect(() => {
    const offs = [
      window.hub.onDelta(({ streamId, text }) => queue(streamId, 'text', text)),
      window.hub.onReason(({ streamId, text }) => queue(streamId, 'reasoning', text)),
      window.hub.onNote(({ streamId, note }) =>
        setLive((p) => (p[streamId] ? { ...p, [streamId]: { ...p[streamId], notes: [...p[streamId].notes, note] } } : p)),
      ),
      window.hub.onAttempt(({ streamId, ...a }) =>
        setLive((p) =>
          p[streamId] ? { ...p, [streamId]: { ...p[streamId], attempts: [...p[streamId].attempts, a as Attempt] } } : p,
        ),
      ),
      window.hub.onTool(({ streamId, ...ev }) =>
        setLive((p) => {
          const turn = p[streamId]
          if (!turn) return p
          const tools =
            ev.phase === 'use'
              ? [...turn.tools, ev as ToolEvent]
              : turn.tools.map((t) =>
                  t.id === ev.id ? { ...t, done: true, isError: ev.isError, preview: ev.preview } : t,
                )
          return { ...p, [streamId]: { ...turn, tools } }
        }),
      ),
      window.hub.onDone(({ streamId, message }) => settle(streamId, message)),
      window.hub.onError(({ streamId, message }) => settle(streamId, message)),
    ]
    return () => offs.forEach((off) => off())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue])

  const settle = useCallback((streamId: string, message: Message) => {
    // Drop any un-flushed tokens for this stream: the persisted message from
    // main is authoritative and already contains them.
    delete pending.current[streamId]
    setLive((prev) => {
      const turn = prev[streamId]
      if (!turn) return prev
      setConversations((cs) =>
        cs.map((c) =>
          c.id === turn.conversationId
            ? { ...c, messages: [...c.messages, message], updatedAt: Date.now() }
            : c,
        ),
      )
      const next = { ...prev }
      delete next[streamId]
      return next
    })
  }, [])

  const activeTab = tabs.find((t) => t.id === activeTabId) || null
  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeTab?.conversationId) || null,
    [conversations, activeTab],
  )
  const activeAgent = useMemo<Agent | null>(() => {
    if (!settings || !activeConversation) return null
    return settings.agents.find((a) => a.id === activeConversation.agentId) || settings.agents[0] || null
  }, [settings, activeConversation])

  const activeTurn = useMemo(
    () => Object.values(live).find((t) => t.conversationId === activeConversation?.id) || null,
    [live, activeConversation],
  )

  const newChat = useCallback(
    async (agentId?: string) => {
      const conv = await window.hub.conversations.create(agentId ? { agentId } : {})
      setConversations((cs) => [conv, ...cs])
      const tab = { id: crypto.randomUUID(), conversationId: conv.id }
      setTabs((ts) => [...ts, tab])
      setActiveTabId(tab.id)
      return conv
    },
    [],
  )

  const openInTab = useCallback(
    (conversationId: string) => {
      const existing = tabs.find((t) => t.conversationId === conversationId)
      if (existing) {
        setActiveTabId(existing.id)
        return
      }
      const tab = { id: crypto.randomUUID(), conversationId }
      setTabs((ts) => [...ts, tab])
      setActiveTabId(tab.id)
    },
    [tabs],
  )

  const closeTab = useCallback(
    (tabId: string) => {
      setTabs((ts) => {
        const idx = ts.findIndex((t) => t.id === tabId)
        const next = ts.filter((t) => t.id !== tabId)
        if (activeTabId === tabId) {
          const fallback = next[Math.max(0, idx - 1)] || next[0] || null
          setActiveTabId(fallback ? fallback.id : null)
        }
        return next
      })
    },
    [activeTabId],
  )

  const deleteConversation = useCallback(async (id: string) => {
    const items = await window.hub.conversations.remove(id)
    setConversations(items)
    setTabs((ts) => {
      const next = ts.filter((t) => t.conversationId !== id)
      setActiveTabId((cur) => (next.some((t) => t.id === cur) ? cur : next[0]?.id ?? null))
      return next
    })
  }, [])

  const patchConversation = useCallback(async (id: string, patch: Partial<Conversation>) => {
    const updated = await window.hub.conversations.update({ id, patch })
    if (updated) setConversations((cs) => cs.map((c) => (c.id === id ? updated : c)))
    return updated
  }, [])

  const setConversationAgent = useCallback(
    (id: string, agentId: string) => patchConversation(id, { agentId }),
    [patchConversation],
  )

  /** The folder this conversation acts in: its own, else its agent's. */
  const activeWorkspace = useMemo(
    () => activeConversation?.workspace || activeAgent?.workspace || null,
    [activeConversation, activeAgent],
  )

  const chooseWorkspace = useCallback(async () => {
    const ws = await window.hub.workspace.pick()
    if (!ws) return null
    setSettings((s) => (s ? { ...s, workspaces: [ws, ...s.workspaces.filter((w) => w.id !== ws.id)] } : s))
    if (activeConversation) await patchConversation(activeConversation.id, { workspace: ws.path })
    return ws
  }, [activeConversation, patchConversation])

  const setWorkspace = useCallback(
    async (p: string | null) => {
      if (activeConversation) await patchConversation(activeConversation.id, { workspace: p })
    },
    [activeConversation, patchConversation],
  )

  const sendMessage = useCallback(
    async (content: string) => {
      const conv = activeConversation
      if (!conv || !content.trim()) return
      const res = await window.hub.send({ conversationId: conv.id, content })
      setConversations((cs) =>
        cs.map((c) =>
          c.id === conv.id
            ? {
                ...c,
                title: c.messages.length === 0 ? content.slice(0, 60) : c.title,
                messages: [...c.messages, res.userMessage],
              }
            : c,
        ),
      )
      setLive((p) => ({
        ...p,
        [res.streamId]: {
          streamId: res.streamId,
          conversationId: conv.id,
          assistantId: res.assistantId,
          text: '',
          reasoning: '',
          notes: [],
          attempts: [],
          tools: [],
        },
      }))
    },
    [activeConversation],
  )

  const stop = useCallback(() => {
    if (activeTurn) void window.hub.abort(activeTurn.streamId)
  }, [activeTurn])

  const patchSettings = useCallback(async (partial: Partial<Settings>) => {
    const next = await window.hub.settings.patch(partial)
    setSettings(next)
    return next
  }, [])

  const saveAgent = useCallback(async (agent: Agent) => {
    const agents = await window.hub.agents.save(agent)
    setSettings((s) => (s ? { ...s, agents } : s))
  }, [])

  const addAgentFromTemplate = useCallback(async (templateId: string) => {
    const agent = await window.hub.agents.fromTemplate(templateId)
    setSettings((s) => (s ? { ...s, agents: [...s.agents, agent] } : s))
    return agent
  }, [])

  /** Start a thread with a given agent — the main way to "use an agent". */
  const startWithAgent = useCallback(
    async (agentId: string) => {
      const conv = await window.hub.conversations.create({ agentId })
      setConversations((cs) => [conv, ...cs])
      const tab = { id: crypto.randomUUID(), conversationId: conv.id }
      setTabs((ts) => [...ts, tab])
      setActiveTabId(tab.id)
      return conv
    },
    [],
  )

  return {
    boot,
    settings,
    conversations,
    tabs,
    activeTabId,
    activeTab,
    activeConversation,
    activeAgent,
    activeTurn,
    busy: Boolean(activeTurn),
    activeWorkspace,
    setActiveTabId,
    newChat,
    openInTab,
    closeTab,
    deleteConversation,
    setConversationAgent,
    patchConversation,
    chooseWorkspace,
    setWorkspace,
    sendMessage,
    stop,
    patchSettings,
    saveAgent,
    addAgentFromTemplate,
    startWithAgent,
  }
}

export type Hub = ReturnType<typeof useHub>
