import { useEffect, useRef } from 'react'
import type { Message } from '../types'
import type { LiveTurn } from '../useHub'
import ToolTrail from './ToolTrail'

function fmt(n: number) {
  return n.toLocaleString()
}

function MessageView({ m }: { m: Message }) {
  const meta: string[] = []
  if (m.usage) {
    meta.push(`${fmt(m.usage.input + m.usage.cacheRead)} in / ${fmt(m.usage.output)} out`)
    if (m.usage.cacheRead) meta.push(`${fmt(m.usage.cacheRead)} cached`)
  }
  if (m.costUsd != null) meta.push(`$${m.costUsd.toFixed(4)}`)
  else if (m.usage) meta.push('cost — set a rate')

  return (
    <div className={`msg ${m.role}`}>
      <div className="msg-head">
        <span className="who">{m.role === 'user' ? 'You' : m.modelLabel || 'Assistant'}</span>
        {m.switched && <span className="chip switch">failed over</span>}
        {m.error && <span className="chip err">{m.errorKind || 'error'}</span>}
      </div>

      {m.tools && m.tools.length > 0 && <ToolTrail tools={m.tools} />}

      {m.reasoning && (
        <details className="reason">
          <summary>Reasoning summary</summary>
          <div className="body">{m.reasoning}</div>
        </details>
      )}

      {m.content && <div className="bubble">{m.content}</div>}

      {m.error && (
        <div className="error-box">
          {m.error}
          {m.content ? '\n\n(Partial response above was kept.)' : ''}
        </div>
      )}

      {meta.length > 0 && <div className="msg-foot">{meta.join(' · ')}</div>}
    </div>
  )
}

function LiveView({ turn }: { turn: LiveTurn }) {
  const current = [...turn.attempts].reverse().find((a) => a.status === 'start')
  return (
    <div className="msg assistant">
      <div className="msg-head">
        <span className="who">{current?.label || 'Routing…'}</span>
        {current?.isFallback && <span className="chip switch">failed over</span>}
      </div>

      {turn.tools.length > 0 && <ToolTrail tools={turn.tools} live />}

      {turn.notes.length > 0 && (
        <div className="notes">
          {turn.notes.map((n, i) => (
            <div className="note" key={i}>
              {n}
            </div>
          ))}
        </div>
      )}

      {turn.reasoning && (
        <details className="reason" open>
          <summary>Thinking…</summary>
          <div className="body">{turn.reasoning}</div>
        </details>
      )}

      <div className="bubble">
        {turn.text}
        <span className="caret" />
      </div>
    </div>
  )
}

export default function Chat({ messages, turn }: { messages: Message[]; turn: LiveTurn | null }) {
  const endRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)

  // Follow the stream, but stop fighting the user if they scroll up to read.
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const onScroll = () => {
      pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80
    }
    box.addEventListener('scroll', onScroll)
    return () => box.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (pinned.current) endRef.current?.scrollIntoView({ block: 'end' })
  }, [messages.length, turn?.text, turn?.reasoning])

  if (!messages.length && !turn) {
    return (
      <div className="messages" ref={boxRef}>
        <div className="empty">
          <h2>Pick an agent and start typing</h2>
          <p>
            Each agent has a role, an ordered model chain, and its own permissions. If the first model is
            rate-limited or out of quota, the next one takes the turn automatically. Set a workspace folder
            to let an agent read and write real files — everything it touches shows up as it happens.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="messages" ref={boxRef}>
      <div className="thread">
        {messages.map((m) => (
          <MessageView key={m.id} m={m} />
        ))}
        {turn && <LiveView turn={turn} />}
        <div ref={endRef} />
      </div>
    </div>
  )
}
