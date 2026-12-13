import type { ToolEvent } from '../types'

const ICONS: Record<string, string> = {
  mcp: '◇',
  read: '◂',
  write: '▸',
  shell: '>_',
  web: '◍',
  agent: '◈',
  other: '•',
}

/**
 * What the agent actually did this turn: files read and written, commands
 * run, and calls into integrations.
 *
 * MCP tools arrive namespaced (`mcp__roblox_studio__insert_model`), so the
 * server is shown separately — that is what makes an integration legible as
 * "Roblox Studio" rather than an opaque tool id.
 */
export default function ToolTrail({ tools, live }: { tools: ToolEvent[]; live?: boolean }) {
  if (!tools.length) return null

  return (
    <div className="tools">
      {tools.map((t, i) => {
        const state = t.isError ? 'err' : t.done ? 'ok' : live ? 'run' : 'ok'
        return (
          <div className={`tool ${state}`} key={`${t.id}-${i}`}>
            <span className="dot" />
            <span className="ic" style={{ color: 'var(--dim)', width: 14 }}>
              {ICONS[t.kind || 'other'] || '•'}
            </span>
            {t.server && <span className="srv">{t.server}</span>}
            <span className="nm">{t.tool || t.name}</span>
            {t.target && <span className="tg" title={t.target}>{t.target}</span>}
          </div>
        )
      })}
    </div>
  )
}
