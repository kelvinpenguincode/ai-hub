import { useEffect, useState } from 'react'

/**
 * Opens a file from the workspace for reading, with an edit mode.
 *
 * Plans and notes an agent writes are ordinary files on disk, so they stay
 * useful outside this app — and the user can correct them here rather than
 * having to ask the agent to rewrite a document it already got mostly right.
 */
export default function DocViewer({
  root,
  rel,
  onClose,
}: {
  root: string
  rel: string
  onClose: () => void
}) {
  const [content, setContent] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    setContent(null)
    setError(null)
    setEditing(false)
    window.hub.workspace
      .read({ root, rel })
      .then((r) => {
        if (!alive) return
        setContent(r.content)
        setDraft(r.content)
        setTruncated(r.truncated)
      })
      .catch((e) => alive && setError(String(e?.message || e)))
    return () => {
      alive = false
    }
  }, [root, rel])

  async function save() {
    setSaving(true)
    try {
      await window.hub.workspace.write({ root, rel, content: draft })
      setContent(draft)
      setEditing(false)
    } catch (e) {
      setError(String((e as Error)?.message || e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <h2 style={{ fontFamily: 'var(--mono)', fontSize: 13 }}>{rel}</h2>
          {editing ? (
            <>
              <button onClick={() => { setDraft(content ?? ''); setEditing(false) }}>Cancel</button>
              <button className="primary" onClick={() => void save()} disabled={saving || draft === content}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            </>
          ) : (
            <button onClick={() => setEditing(true)} disabled={content === null || truncated}>
              Edit
            </button>
          )}
          <button className="ghost" onClick={() => void window.hub.workspace.reveal({ root, rel })}>
            Reveal
          </button>
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal-body docview">
          {error && <div className="dangerbox">{error}</div>}
          {content === null && !error && <div className="empty">Loading…</div>}
          {truncated && (
            <div className="warnbox">
              File is large — showing the first 512 KB. Editing is disabled so a partial view can't
              overwrite the rest of the file.
            </div>
          )}
          {content !== null &&
            (editing ? (
              <textarea
                value={draft}
                rows={24}
                style={{ fontFamily: 'var(--mono)', fontSize: 12.5, lineHeight: 1.6 }}
                onChange={(e) => setDraft(e.target.value)}
              />
            ) : (
              <pre>{content}</pre>
            ))}
        </div>
      </div>
    </div>
  )
}
