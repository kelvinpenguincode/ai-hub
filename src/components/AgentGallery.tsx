import { useEffect, useState } from 'react'
import type { AgentTemplate } from '../types'

/**
 * Role picker for creating a new agent. Templates carry a system prompt, a
 * model chain and a permission level, so "Coder" arrives already able to edit
 * files while "General" stays read-only.
 */
export default function AgentGallery({
  onClose,
  onCreate,
}: {
  onClose: () => void
  onCreate: (templateId: string) => void | Promise<void>
}) {
  const [templates, setTemplates] = useState<AgentTemplate[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    void window.hub.agents.templates().then(setTemplates)
  }, [])

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: 720 }}>
        <div className="modal-head">
          <h2>New agent</h2>
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal-body">
          <p style={{ marginTop: 0, color: 'var(--dim)', fontSize: 13, lineHeight: 1.65 }}>
            Each role comes with its own instructions, model chain and permissions. You can edit all of it
            afterwards in Settings → Agents.
          </p>

          {!templates && <div className="empty">Loading…</div>}

          <div className="tpl-grid">
            {templates?.map((t) => (
              <button
                className="tpl"
                key={t.id}
                disabled={busy !== null}
                onClick={async () => {
                  setBusy(t.id)
                  try {
                    await onCreate(t.id)
                  } finally {
                    setBusy(null)
                  }
                }}
              >
                <div className="top">
                  <span
                    className="g"
                    style={{ background: `${t.accent}1f`, color: t.accent, border: `1px solid ${t.accent}44` }}
                  >
                    {t.icon}
                  </span>
                  <strong>{busy === t.id ? 'Creating…' : t.name}</strong>
                </div>
                <p>{t.blurb}</p>
                {t.needsWorkspace && (
                  <span className="pill" style={{ alignSelf: 'flex-start' }}>
                    works in a folder
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
