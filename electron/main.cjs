'use strict'

const path = require('node:path')
const crypto = require('node:crypto')
const { app, BrowserWindow, ipcMain, shell } = require('electron')

const { PROVIDERS, withRates } = require('./catalog.cjs')
const { createStores } = require('./store.cjs')
const { KeyVault } = require('./keys.cjs')
const { UsageLedger } = require('./usage.cjs')
const { Router } = require('./router.cjs')
const { PRESETS: CLI_PRESETS } = require('./providers/cli.cjs')

const isDev = !app.isPackaged
const DEV_URL = 'http://localhost:5173'

let win = null
let stores = null
let keys = null
let usage = null
let router = null

/** streamId -> AbortController, so the UI's stop button can cancel a turn. */
const inflight = new Map()

const uid = () => crypto.randomUUID()

const DEFAULT_AGENTS = [
  {
    id: 'agent-general',
    name: 'General',
    system: 'You are a helpful, concise assistant.',
    chain: ['claude-opus-5', 'gpt-5.2', 'gemini-3.8-pro'],
    params: { effort: 'high', thinking: true, showReasoning: false, maxTokens: 64000 },
  },
  {
    id: 'agent-fast',
    name: 'Fast & cheap',
    system: 'Answer directly and briefly.',
    chain: ['claude-haiku-4-5', 'gpt-5.2-mini', 'gemini-3.8-flash'],
    params: { effort: 'low', thinking: false, showReasoning: false, maxTokens: 8000 },
  },
  {
    id: 'agent-code',
    name: 'Coding',
    system:
      'You are a senior engineer. Prefer working code over explanation. Match the style of the surrounding code.',
    chain: ['claude-opus-5', 'gpt-5.2', 'cli:claude'],
    params: { effort: 'xhigh', thinking: true, showReasoning: true, maxTokens: 64000 },
  },
  {
    id: 'agent-cli',
    name: 'Subscription only (CLI)',
    system: 'You are a helpful assistant.',
    chain: ['cli:claude', 'cli:codex', 'cli:gemini'],
    params: {},
  },
]

function seed() {
  const dir = app.getPath('userData')
  stores = createStores(dir)
  keys = new KeyVault(dir)

  stores.settings.mutate((s) => {
    if (!s.agents || !s.agents.length) s.agents = DEFAULT_AGENTS
    if (!s.oaicompat) s.oaicompat = { baseURL: '', model: 'copilot-chat' }
    if (!s.cli) s.cli = {}
    if (!s.budgets) s.budgets = {}
    if (typeof s.failoverEnabled !== 'boolean') s.failoverEnabled = true
  })

  usage = new UsageLedger(stores.usage, stores.pricing.get().rates || {})
  router = new Router({ keys, stores, usage })
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 940,
    minHeight: 600,
    backgroundColor: '#14161a',
    title: 'AI Hub',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  if (isDev) win.loadURL(DEV_URL)
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))

  // Keep external links in the user's browser rather than opening a
  // chrome-less Electron window with no address bar.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
}

// --------------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------------

function agentById(id) {
  const s = stores.settings.get()
  return s.agents.find((a) => a.id === id) || s.agents[0]
}

function conversationById(id) {
  return stores.conversations.get().items.find((c) => c.id === id) || null
}

function publicState() {
  const settings = stores.settings.get()
  return {
    models: withRates(stores.pricing.get().rates || {}),
    providers: PROVIDERS,
    cliPresets: CLI_PRESETS,
    keyStatus: keys.status(PROVIDERS),
    keychainAvailable: keys.available(),
    settings,
    conversations: stores.conversations.get().items,
    rates: stores.pricing.get().rates || {},
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

// --------------------------------------------------------------------------
// IPC
// --------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('hub:bootstrap', () => publicState())

  ipcMain.handle('hub:settings:get', () => stores.settings.get())

  ipcMain.handle('hub:settings:patch', (_e, partial) => {
    stores.settings.mutate((s) => Object.assign(s, partial))
    stores.settings.flush()
    return stores.settings.get()
  })

  ipcMain.handle('hub:keys:status', () => ({
    status: keys.status(PROVIDERS),
    keychainAvailable: keys.available(),
  }))

  ipcMain.handle('hub:keys:set', (_e, { providerId, value }) => {
    if (!PROVIDERS[providerId]) throw new Error(`Unknown provider: ${providerId}`)
    keys.set(providerId, value ? String(value).trim() : null)
    // A newly supplied key invalidates any auth cooldown on its models.
    for (const m of withRates({})) if (m.provider === providerId) router.clearCooldown(m.id)
    return keys.status(PROVIDERS)
  })

  ipcMain.handle('hub:rates:set', (_e, { modelId, rate }) => {
    stores.pricing.mutate((p) => {
      p.rates ||= {}
      if (rate && typeof rate.in === 'number' && typeof rate.out === 'number') p.rates[modelId] = rate
      else delete p.rates[modelId]
    })
    stores.pricing.flush()
    usage.setRates(stores.pricing.get().rates)
    return stores.pricing.get().rates
  })

  ipcMain.handle('hub:usage:summary', (_e, opts) => ({
    ...usage.summary(opts || {}),
    monthToDate: usage.monthToDate(),
    budgets: stores.settings.get().budgets || {},
  }))

  ipcMain.handle('hub:availability', (_e, chain) => router.availability(chain))

  ipcMain.handle('hub:agents:save', (_e, agent) => {
    stores.settings.mutate((s) => {
      const i = s.agents.findIndex((a) => a.id === agent.id)
      if (i >= 0) s.agents[i] = agent
      else s.agents.push({ ...agent, id: agent.id || uid() })
    })
    stores.settings.flush()
    return stores.settings.get().agents
  })

  ipcMain.handle('hub:agents:remove', (_e, id) => {
    stores.settings.mutate((s) => {
      if (s.agents.length > 1) s.agents = s.agents.filter((a) => a.id !== id)
    })
    stores.settings.flush()
    return stores.settings.get().agents
  })

  ipcMain.handle('hub:conv:create', (_e, payload = {}) => {
    const conv = {
      id: uid(),
      title: payload.title || 'New chat',
      agentId: payload.agentId || stores.settings.get().agents[0].id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    }
    stores.conversations.mutate((d) => d.items.unshift(conv))
    stores.conversations.flush()
    return conv
  })

  ipcMain.handle('hub:conv:update', (_e, { id, patch }) => {
    let out = null
    stores.conversations.mutate((d) => {
      const c = d.items.find((x) => x.id === id)
      if (c) {
        Object.assign(c, patch, { updatedAt: Date.now() })
        out = c
      }
    })
    stores.conversations.flush()
    return out
  })

  ipcMain.handle('hub:conv:remove', (_e, id) => {
    stores.conversations.mutate((d) => {
      d.items = d.items.filter((c) => c.id !== id)
    })
    stores.conversations.flush()
    return stores.conversations.get().items
  })

  ipcMain.handle('hub:abort', (_e, streamId) => {
    const ctrl = inflight.get(streamId)
    if (ctrl) ctrl.abort()
    return Boolean(ctrl)
  })

  ipcMain.handle('hub:send', async (_e, { conversationId, content }) => {
    const conv = conversationById(conversationId)
    if (!conv) throw new Error('Conversation not found.')
    const agent = agentById(conv.agentId)

    const userMsg = { id: uid(), role: 'user', content, createdAt: Date.now() }
    const assistantId = uid()
    stores.conversations.mutate(() => {
      conv.messages.push(userMsg)
      conv.updatedAt = Date.now()
      // Name the thread from its first line so the sidebar is navigable.
      if (conv.messages.length === 1) conv.title = content.slice(0, 60).replace(/\s+/g, ' ').trim() || 'New chat'
    })

    const streamId = uid()
    const ctrl = new AbortController()
    inflight.set(streamId, ctrl)

    // Resolve immediately so the renderer can render the pending bubble and
    // wire its listeners; the turn then reports progress over events.
    const turn = (async () => {
      let text = ''
      let reasoning = ''
      try {
        const result = await router.run({
          chain: agent.chain,
          messages: conv.messages.map((m) => ({ role: m.role, content: m.content })),
          system: agent.system,
          params: agent.params || {},
          conversationId: conv.id,
          signal: ctrl.signal,
          onDelta: (t) => {
            text += t
            send('hub:delta', { streamId, text: t })
          },
          onReason: (t) => {
            reasoning += t
            send('hub:reason', { streamId, text: t })
          },
          onNote: (note) => send('hub:note', { streamId, note }),
          onAttempt: (info) => send('hub:attempt', { streamId, ...info }),
        })

        const msg = {
          id: assistantId,
          role: 'assistant',
          content: text,
          reasoning: reasoning || undefined,
          modelId: result.modelId,
          modelLabel: result.label,
          provider: result.provider,
          usage: result.usage,
          costUsd: result.costUsd,
          switched: result.switched,
          createdAt: Date.now(),
        }
        stores.conversations.mutate(() => {
          conv.messages.push(msg)
          conv.updatedAt = Date.now()
        })
        stores.conversations.flush()
        send('hub:done', { streamId, message: msg, attempts: result.attempts })
      } catch (err) {
        const aborted = err?.kind === 'aborted'
        const msg = {
          id: assistantId,
          role: 'assistant',
          content: text,
          reasoning: reasoning || undefined,
          error: aborted ? 'Stopped.' : err?.message || String(err),
          errorKind: err?.kind || 'unknown',
          attempts: err?.attempts || null,
          createdAt: Date.now(),
        }
        // Persist the partial: losing half a response to a provider hiccup is
        // worse than showing it with the failure attached.
        stores.conversations.mutate(() => {
          conv.messages.push(msg)
          conv.updatedAt = Date.now()
        })
        stores.conversations.flush()
        send('hub:error', { streamId, message: msg })
      } finally {
        inflight.delete(streamId)
      }
    })()

    // Surface unexpected throws instead of becoming an unhandled rejection.
    turn.catch((e) => console.error('[turn]', e))

    return { streamId, userMessage: userMsg, assistantId, conversation: conv }
  })
}

// --------------------------------------------------------------------------
// lifecycle
// --------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    seed()
    registerIpc()
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    for (const ctrl of inflight.values()) ctrl.abort()
    // Force a synchronous flush; the debounced writer may have pending state.
    for (const s of Object.values(stores || {})) {
      try {
        s.flush()
      } catch (e) {
        console.error('[flush]', e)
      }
    }
  })
}
