'use strict'

const fs = require('node:fs')
const path = require('node:path')

/**
 * Flat-file JSON persistence.
 *
 * Deliberately not SQLite: a native module would need rebuilding against
 * Electron's ABI on every version bump, which is the single most common way
 * an Electron project fails to install on Windows. Conversations and usage
 * records are small and append-shaped, so JSON is sufficient.
 *
 * Writes go through a temp file + rename so a crash mid-write cannot leave a
 * truncated file that fails to parse on next launch.
 */
class JsonStore {
  constructor(file, fallback) {
    this.file = file
    this.fallback = fallback
    this.data = this._read()
    this._flushTimer = null
  }

  _read() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      return JSON.parse(raw)
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Keep the unreadable file so it can be inspected rather than
        // silently overwriting whatever the user had.
        try {
          fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
          console.error(`[store] ${path.basename(this.file)} was unreadable; moved aside.`, err)
        } catch {
          /* ignore */
        }
      }
      return structuredClone(this.fallback)
    }
  }

  get() {
    return this.data
  }

  set(next) {
    this.data = next
    this.flushSoon()
  }

  mutate(fn) {
    fn(this.data)
    this.flushSoon()
    return this.data
  }

  /** Coalesce bursts of writes (every streamed token can touch state). */
  flushSoon() {
    if (this._flushTimer) return
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null
      this.flush()
    }, 250)
  }

  flush() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
    fs.renameSync(tmp, this.file)
  }
}

function createStores(dir) {
  return {
    conversations: new JsonStore(path.join(dir, 'conversations.json'), { items: [] }),
    usage: new JsonStore(path.join(dir, 'usage.json'), { records: [] }),
    settings: new JsonStore(path.join(dir, 'settings.json'), {
      agents: null, // seeded on first run by main.cjs
      budgets: {}, // providerId -> { monthlyUsd?: number, monthlyTokens?: number }
      oaicompat: { baseURL: '', model: 'copilot-chat' },
      cli: {}, // modelId -> { command, args[], format }
      failoverEnabled: true,
      theme: 'dark',
    }),
    pricing: new JsonStore(path.join(dir, 'pricing.json'), { rates: {} }),
  }
}

module.exports = { JsonStore, createStores }
