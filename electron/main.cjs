'use strict'

const path = require('node:path')
const crypto = require('node:crypto')
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron')

const { PROVIDERS, withRates } = require('./catalog.cjs')
const { createStores } = require('./store.cjs')
const { KeyVault } = require('./keys.cjs')
const { UsageLedger } = require('./usage.cjs')
const { Router } = require('./router.cjs')
const { PRESETS: CLI_PRESETS } = require('./providers/cli.cjs')
const { TEMPLATES, seedAgents } = require('./agents.cjs')
const { detectClis, listMcpServers } = require('./integrations.cjs')
const workspace = require('./workspace.cjs')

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

function seed() {
  const dir = app.getPath('userData')
  stores = createStores(dir)
  keys = new KeyVault(dir)

  stores.settings.mutate((s) => {
    if (!s.oaicompat) s.oaicompat = { baseURL: '', model: 'copilot-chat' }
    if (!s.cli) s.cli = {}
    if (!s.budgets) s.budgets = {}
    if (!s.workspaces) s.workspaces = []
    if (typeof s.failoverEnabled !== 'boolean') s.failoverEnabled = true

    // Seed against what is actually installed, so a first-run agent isn't a
    // chain of models this machine cannot reach.
    const installed = detectClis(s)
      .filter((c) => c.installed)
      .map((c) => c.id)

    if (!s.agents || !s.agents.length) {
      s.agents = seedAgents(installed)
    } else {
      // Migrate installs created before agents had roles. The original
      // defaults are replaced wholesale; anything the user added or edited is
      // kept and only has the new fields backfilled, so customisation is
      // never silently discarded.
      const LEGACY_IDS = new Set(['agent-general', 'agent-fast', 'agent-code', 'agent-cli'])
      const custom = s.agents.filter((a) => !LEGACY_IDS.has(a.id))
      const hadOnlyLegacyDefaults = custom.length === 0

      if (hadOnlyLegacyDefaults) {
        s.agents = seedAgents(installed)
      } else {
        for (const a of custom) {
          a.params ||= {}
          if (!a.params.permissions) a.params.permissions = 'read'
          if (!a.icon) a.icon = '●'
          if (!a.accent) a.accent = '#9aa3b0'
          if (a.workspace === undefined) a.workspace = null
        }
        // Keep the user's agents first; add any role templates they're missing.
        const have = new Set(custom.map((a) => a.template).filter(Boolean))
        s.agents = [...custom, ...seedAgents(installed).filter((t) => !have.has(t.template))]
      }
    }

    // One-time backfill for agents seeded before chains included every
    // installed CLI. Guarded by a flag so it runs exactly once — if the user
    // later removes a CLI from a chain on purpose, we must not put it back.
    if (!s.cliBackfillV1) {
      for (const a of s.agents) {
        for (const id of installed) if (!a.chain.includes(id)) a.chain.push(id)
        // Same CLI-before-API ordering as a fresh seed.
        a.chain = [
          ...a.chain.filter((m) => m.startsWith('cli:')),
          ...a.chain.filter((m) => !m.startsWith('cli:')),
        ]
      }
      s.cliBackfillV1 = true
    }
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

  // Surface renderer errors in the terminal. Without this a crash in the UI
  // is a silent blank window, with the stack trace stuck in a devtools panel
  // nobody has open.
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) console.error(`[renderer] ${message}  (${sourceId}:${line})`)
  })
  win.webContents.on('render-process-gone', (_e, details) =>
    console.error('[renderer] process gone:', details.reason),
  )
  win.webContents.on('did-fail-load', (_e, code, desc) =>
    console.error(`[renderer] failed to load: ${desc} (${code})`),
  )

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

  /* ----------------------------- workspaces ---------------------------- */

  ipcMain.handle('hub:ws:pick', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose a workspace folder',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (res.canceled || !res.filePaths.length) return null
    const dir = res.filePaths[0]
    const entry = { id: uid(), name: path.basename(dir) || dir, path: dir }
    stores.settings.mutate((s) => {
      s.workspaces = (s.workspaces || []).filter((w) => w.path !== dir)
      s.workspaces.unshift(entry)
    })
    stores.settings.flush()
    return entry
  })

  ipcMain.handle('hub:ws:forget', (_e, id) => {
    stores.settings.mutate((s) => {
      s.workspaces = (s.workspaces || []).filter((w) => w.id !== id)
    })
    stores.settings.flush()
    return stores.settings.get().workspaces
  })

  ipcMain.handle('hub:ws:list', async (_e, { root, rel }) => {
    if (!root || !workspace.exists(root)) return { missing: true, entries: [] }
    return { missing: false, entries: await workspace.listDir(root, rel || '.') }
  })

  ipcMain.handle('hub:ws:docs', async (_e, { root }) => {
    if (!root || !workspace.exists(root)) return { missing: true, docs: [] }
    return { missing: false, docs: await workspace.listDocs(root) }
  })

  ipcMain.handle('hub:ws:read', async (_e, { root, rel }) => workspace.readFile(root, rel))

  ipcMain.handle('hub:ws:write', async (_e, { root, rel, content }) =>
    workspace.writeFile(root, rel, content),
  )

  ipcMain.handle('hub:ws:reveal', (_e, { root, rel }) => {
    const full = workspace.safeJoin(root, rel || '.')
    shell.showItemInFolder(full)
    return true
  })

  /* ---------------------------- integrations --------------------------- */

  ipcMain.handle('hub:integrations:clis', () =>
    detectClis(stores.settings.get()).map((c) => ({
      ...c,
      // Surfaced so a signed-out CLI reads as "needs sign-in" rather than
      // looking available and failing on every turn.
      authProblem: router.authProblem(c.id),
    })),
  )

  ipcMain.handle('hub:integrations:retryAuth', (_e, modelId) => {
    router.clearAuthNeeded(modelId)
    return true
  })

  ipcMain.handle('hub:integrations:mcp', async (_e, cliId) =>
    listMcpServers(cliId || 'cli:claude', stores.settings.get()),
  )

  ipcMain.handle('hub:agents:templates', () =>
    TEMPLATES.map((t) => ({
      id: t.id,
      name: t.name,
      icon: t.icon,
      accent: t.accent,
      blurb: t.blurb,
      needsWorkspace: t.needsWorkspace,
    })),
  )

  ipcMain.handle('hub:agents:fromTemplate', (_e, templateId) => {
    const t = TEMPLATES.find((x) => x.id === templateId)
    if (!t) throw new Error(`Unknown template: ${templateId}`)
    const installed = detectClis(stores.settings.get())
      .filter((c) => c.installed)
      .map((c) => c.id)
    const [agent] = seedAgents(installed).filter((a) => a.template === templateId)
    agent.id = uid()
    stores.settings.mutate((s) => s.agents.push(agent))
    stores.settings.flush()
    return agent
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
      const tools = []
      try {
        const result = await router.run({
          chain: agent.chain,
          messages: conv.messages.map((m) => ({ role: m.role, content: m.content })),
          system: agent.system,
          params: agent.params || {},
          // Conversation-level workspace wins, so one agent can be pointed at
          // different projects in different tabs.
          workspace: conv.workspace || agent.workspace || null,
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
          onTool: (ev) => {
            if (ev.phase === 'use') tools.push(ev)
            else {
              const open = tools.find((t) => t.id === ev.id)
              if (open) Object.assign(open, { done: true, isError: ev.isError, preview: ev.preview })
            }
            send('hub:tool', { streamId, ...ev })
          },
        })

        const msg = {
          id: assistantId,
          role: 'assistant',
          content: text,
          reasoning: reasoning || undefined,
          tools: tools.length ? tools : undefined,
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
          tools: tools.length ? tools : undefined,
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
