import { useEffect, useRef, useState } from 'react'
import type { Agent, Permission } from '../types'

export default function Composer({
  agents,
  agentId,
  onAgentChange,
  onSend,
  onStop,
  busy,
  disabled,
  permission,
}: {
  agents: Agent[]
  agentId: string | null
  onAgentChange: (id: string) => void
  onSend: (text: string) => void
  onStop: () => void
  busy: boolean
  disabled: boolean
  permission: Permission
}) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`
  }, [text])

  function submit() {
    const t = text.trim()
    if (!t || busy || disabled) return
    onSend(t)
    setText('')
  }

  return (
    <div className="composer">
      <div className="composer-inner">
        <div className="composer-row">
          <textarea
            ref={ref}
            value={text}
            placeholder={disabled ? 'Open or create a chat first' : 'Message… (Enter to send, Shift+Enter for a new line)'}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
          />
          {busy ? (
            <button className="danger" onClick={onStop}>
              Stop
            </button>
          ) : (
            <button className="primary" onClick={submit} disabled={disabled || !text.trim()}>
              Send
            </button>
          )}
        </div>

        <div className="composer-meta">
          <div className="row">
            <span>Agent</span>
            <select value={agentId ?? ''} onChange={(e) => onAgentChange(e.target.value)} disabled={busy}>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <span>
            {permission === 'read'
              ? 'read-only'
              : permission === 'write'
                ? 'can edit files in the workspace'
                : 'full access — can run commands'}
          </span>
        </div>
      </div>
    </div>
  )
}
