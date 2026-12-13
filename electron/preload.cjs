'use strict'

const { contextBridge, ipcRenderer } = require('electron')

/**
 * The renderer gets an explicit, enumerated API — no `ipcRenderer` handle and
 * no Node access. API keys are deliberately write-only across this boundary:
 * `keys.set` and `keys.status` exist, but there is no `keys.get`, so renderer
 * code (or anything injected into it) cannot read a secret back out.
 */

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('hub', {
  bootstrap: () => ipcRenderer.invoke('hub:bootstrap'),

  send: (payload) => ipcRenderer.invoke('hub:send', payload),
  abort: (streamId) => ipcRenderer.invoke('hub:abort', streamId),

  conversations: {
    create: (payload) => ipcRenderer.invoke('hub:conv:create', payload),
    update: (payload) => ipcRenderer.invoke('hub:conv:update', payload),
    remove: (id) => ipcRenderer.invoke('hub:conv:remove', id),
  },

  agents: {
    save: (agent) => ipcRenderer.invoke('hub:agents:save', agent),
    remove: (id) => ipcRenderer.invoke('hub:agents:remove', id),
    templates: () => ipcRenderer.invoke('hub:agents:templates'),
    fromTemplate: (templateId) => ipcRenderer.invoke('hub:agents:fromTemplate', templateId),
  },

  workspace: {
    pick: () => ipcRenderer.invoke('hub:ws:pick'),
    forget: (id) => ipcRenderer.invoke('hub:ws:forget', id),
    list: (p) => ipcRenderer.invoke('hub:ws:list', p),
    docs: (p) => ipcRenderer.invoke('hub:ws:docs', p),
    read: (p) => ipcRenderer.invoke('hub:ws:read', p),
    write: (p) => ipcRenderer.invoke('hub:ws:write', p),
    reveal: (p) => ipcRenderer.invoke('hub:ws:reveal', p),
  },

  integrations: {
    clis: () => ipcRenderer.invoke('hub:integrations:clis'),
    mcp: (cliId) => ipcRenderer.invoke('hub:integrations:mcp', cliId),
    retryAuth: (modelId) => ipcRenderer.invoke('hub:integrations:retryAuth', modelId),
  },

  settings: {
    get: () => ipcRenderer.invoke('hub:settings:get'),
    patch: (partial) => ipcRenderer.invoke('hub:settings:patch', partial),
  },

  keys: {
    status: () => ipcRenderer.invoke('hub:keys:status'),
    set: (providerId, value) => ipcRenderer.invoke('hub:keys:set', { providerId, value }),
  },

  rates: {
    set: (modelId, rate) => ipcRenderer.invoke('hub:rates:set', { modelId, rate }),
  },

  usage: {
    summary: (opts) => ipcRenderer.invoke('hub:usage:summary', opts),
  },

  availability: (chain) => ipcRenderer.invoke('hub:availability', chain),

  // Streaming events, scoped by streamId in the payload.
  onDelta: (h) => subscribe('hub:delta', h),
  onReason: (h) => subscribe('hub:reason', h),
  onNote: (h) => subscribe('hub:note', h),
  onAttempt: (h) => subscribe('hub:attempt', h),
  onTool: (h) => subscribe('hub:tool', h),
  onDone: (h) => subscribe('hub:done', h),
  onError: (h) => subscribe('hub:error', h),
})
