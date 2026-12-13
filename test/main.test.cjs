'use strict'

/**
 * Integration test for the main process, with `electron` stubbed.
 *
 * This boots main.cjs for real — seeding stores, registering IPC, creating a
 * "window" — then drives a full turn through the IPC surface. The turn runs
 * against a local-CLI agent backed by `node -e`, so the path
 * IPC -> router -> driver -> subprocess -> usage ledger -> persistence is
 * exercised with no network and no API keys.
 *
 * It exists because a crash at require/seed/IPC-registration time is
 * invisible to a typecheck and to the renderer build.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')

/* --------------------------- electron stub ----------------------------- */

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-test-'))
const sent = [] // every webContents.send call
const handlers = new Map() // ipcMain channel -> handler
let readyResolve
const ready = new Promise((r) => (readyResolve = r))

const fakeElectron = {
  app: {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    getPath: () => userData,
    on: () => {},
    quit: () => {},
    whenReady: () => Promise.resolve().then(() => readyResolve()),
  },
  BrowserWindow: class {
    constructor() {
      this.webContents = {
        send: (channel, payload) => sent.push({ channel, payload }),
        setWindowOpenHandler: () => {},
        // main attaches diagnostic listeners (console-message, did-fail-load,
        // render-process-gone) so renderer crashes aren't a silent blank window.
        on: () => {},
      }
    }
    static getAllWindows() {
      return []
    }
    loadURL() {}
    loadFile() {}
    isDestroyed() {
      return false
    }
    isMinimized() {
      return false
    }
    restore() {}
    focus() {}
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
  },
  shell: { openExternal: () => {} },
  // Exercises the real KeyVault code path without a live OS keychain.
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
  },
}

const electronPath = require.resolve('electron')
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: fakeElectron,
  children: [],
  paths: [],
}

require('../electron/main.cjs')

const invoke = (channel, arg) => {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler registered for ${channel}`)
  return fn({}, arg)
}

const waitFor = (pred, ms = 10_000) =>
  new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const hit = pred()
      if (hit) return resolve(hit)
      if (Date.now() - started > ms) return reject(new Error('timed out waiting for condition'))
      setTimeout(tick, 25)
    }
    tick()
  })

test.before(async () => {
  await ready
  await new Promise((r) => setTimeout(r, 50)) // let whenReady().then(...) run
})

test.after(() => {
  try {
    fs.rmSync(userData, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

/* ------------------------------- tests --------------------------------- */

test('the main process boots and registers its IPC surface', () => {
  for (const ch of [
    'hub:bootstrap',
    'hub:send',
    'hub:abort',
    'hub:conv:create',
    'hub:settings:patch',
    'hub:keys:set',
    'hub:usage:summary',
    'hub:availability',
  ]) {
    assert.ok(handlers.has(ch), `missing handler: ${ch}`)
  }
})

test('bootstrap seeds default agents and exposes no secrets', async () => {
  const b = await invoke('hub:bootstrap')
  assert.ok(b.models.length > 5)
  assert.ok(b.settings.agents.length >= 4)
  assert.equal(b.settings.failoverEnabled, true)

  // The payload crossing to the renderer must not carry key material.
  const json = JSON.stringify(b)
  assert.ok(!/sk-[A-Za-z0-9]/.test(json), 'bootstrap must not leak API keys')
  for (const st of Object.values(b.keyStatus)) {
    assert.deepEqual(Object.keys(st).sort(), ['configured', 'source'])
  }
})

test('a stored key is reported as configured but never returned', async () => {
  const status = await invoke('hub:keys:set', { providerId: 'anthropic', value: 'sk-secret-value' })
  assert.equal(status.anthropic.configured, true)
  assert.equal(status.anthropic.source, 'keychain')

  const b = await invoke('hub:bootstrap')
  assert.ok(!JSON.stringify(b).includes('sk-secret-value'), 'key value must not cross the IPC boundary')

  // It is encrypted at rest, not written as plaintext.
  const raw = fs.readFileSync(path.join(userData, 'keys.enc'), 'utf8')
  assert.ok(raw.startsWith('enc:'), 'key store should be encrypted')

  await invoke('hub:keys:set', { providerId: 'anthropic', value: null })
})

test('an unknown provider id is rejected rather than silently stored', async () => {
  await assert.rejects(
    async () => invoke('hub:keys:set', { providerId: 'not-a-provider', value: 'x' }),
    /Unknown provider/,
  )
})

test('a full turn runs end to end and persists usage', async () => {
  // Point the claude CLI model at a local script so no network is involved.
  const script = `
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({message:{content:[{type:'text', text:'pong'}]}}) + '\\n');
      process.stdout.write(JSON.stringify({usage:{input_tokens:12, output_tokens:3}}) + '\\n');
    });
  `
  const settings = await invoke('hub:settings:patch', {
    cli: { 'cli:claude': { command: process.execPath, args: ['-e', script], format: 'ndjson' } },
  })
  const cliAgent = settings.agents.find((a) => a.chain[0] === 'cli:claude')
  assert.ok(cliAgent, 'expected a CLI-backed default agent')

  const conv = await invoke('hub:conv:create', { agentId: cliAgent.id })
  const res = await invoke('hub:send', { conversationId: conv.id, content: 'ping' })
  assert.ok(res.streamId)

  const done = await waitFor(() => sent.find((e) => e.channel === 'hub:done' && e.payload.streamId === res.streamId))
  const msg = done.payload.message
  assert.equal(msg.role, 'assistant')
  assert.match(msg.content, /pong/)
  assert.equal(msg.modelId, 'cli:claude')
  assert.deepEqual(msg.usage, { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 })

  // Tokens metered, but no cost claimed for an unpriced CLI model.
  assert.equal(msg.costUsd, null)

  const deltas = sent.filter((e) => e.channel === 'hub:delta' && e.payload.streamId === res.streamId)
  assert.ok(deltas.length > 0, 'text should stream rather than arrive only at the end')

  const summary = await invoke('hub:usage:summary', {})
  assert.equal(summary.totals.tokens, 15)
  assert.equal(summary.totals.costKnown, false)

  // The exchange is on disk, not just in memory.
  const onDisk = JSON.parse(fs.readFileSync(path.join(userData, 'conversations.json'), 'utf8'))
  const saved = onDisk.items.find((c) => c.id === conv.id)
  assert.equal(saved.messages.length, 2)
  assert.equal(saved.messages[0].content, 'ping')
  assert.equal(saved.title, 'ping', 'thread should be titled from its first message')
})

test('a failed turn still persists the partial and reports the attempts', async () => {
  const settings = await invoke('hub:settings:patch', {
    cli: {
      'cli:claude': {
        command: process.execPath,
        args: ['-e', `process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('usage limit reached'); process.exit(1) });`],
        format: 'ndjson',
      },
    },
  })
  const cliAgent = settings.agents.find((a) => a.chain[0] === 'cli:claude')
  const conv = await invoke('hub:conv:create', { agentId: cliAgent.id })
  const res = await invoke('hub:send', { conversationId: conv.id, content: 'will fail' })

  const err = await waitFor(() => sent.find((e) => e.channel === 'hub:error' && e.payload.streamId === res.streamId))
  assert.ok(err.payload.message.error, 'the failure reason is attached to the message')

  const onDisk = JSON.parse(fs.readFileSync(path.join(userData, 'conversations.json'), 'utf8'))
  const saved = onDisk.items.find((c) => c.id === conv.id)
  assert.equal(saved.messages.length, 2, 'the failed turn is recorded, not dropped')
})

test('tool activity reaches the UI and is saved with the message', async () => {
  // Emits the exact event shapes Claude Code produces for a tool call,
  // including an MCP-namespaced one.
  const script = `
    process.stdin.resume();
    process.stdin.on('end', () => {
      const w = o => process.stdout.write(JSON.stringify(o) + '\\n');
      w({type:'assistant', message:{content:[
        {type:'tool_use', id:'t1', name:'Read', input:{file_path:'/p/a.ts'}}
      ]}});
      w({type:'user', message:{content:[
        {type:'tool_result', tool_use_id:'t1', is_error:false, content:'ok'}
      ]}});
      w({type:'assistant', message:{content:[
        {type:'tool_use', id:'t2', name:'mcp__Roblox_Studio__insert_model', input:{name:'Tree'}}
      ]}});
      w({type:'assistant', message:{content:[{type:'text', text:'done'}]}});
      w({type:'result', usage:{input_tokens:5, output_tokens:2}, total_cost_usd: 0.0042});
    });
  `
  // Uses its own agent and CLI slot: an earlier test deliberately exhausts
  // cli:claude, and that cooldown is supposed to persist — so this test must
  // not depend on it being clear.
  await invoke('hub:settings:patch', {
    cli: { 'cli:codex': { command: process.execPath, args: ['-e', script], format: 'ndjson' } },
  })
  await invoke('hub:agents:save', {
    id: 'test-tools-agent',
    name: 'Tool test',
    system: '',
    chain: ['cli:codex'],
    params: { permissions: 'read' },
  })
  const conv = await invoke('hub:conv:create', { agentId: 'test-tools-agent' })
  const res = await invoke('hub:send', { conversationId: conv.id, content: 'go' })

  const done = await waitFor(() => {
    const ok = sent.find((e) => e.channel === 'hub:done' && e.payload.streamId === res.streamId)
    if (ok) return ok
    const bad = sent.find((e) => e.channel === 'hub:error' && e.payload.streamId === res.streamId)
    if (bad) throw new Error(`turn failed: ${bad.payload.message.error}`)
    return null
  })

  const live = sent.filter((e) => e.channel === 'hub:tool' && e.payload.streamId === res.streamId)
  assert.ok(live.length >= 3, 'tool events should stream as they happen')

  const tools = done.payload.message.tools
  assert.equal(tools.length, 2)
  assert.equal(tools[0].tool, 'Read')
  assert.equal(tools[0].target, '/p/a.ts')
  assert.equal(tools[0].done, true, 'the result should close out the matching call')

  // The integration is named, not shown as an opaque mcp__ identifier.
  assert.equal(tools[1].server, 'Roblox Studio')
  assert.equal(tools[1].tool, 'insert_model')

  // The CLI priced the turn itself; that figure is used rather than a guess.
  assert.equal(done.payload.message.costUsd, 0.0042)
  assert.match(done.payload.message.content, /done/)
})

test('a workspace that no longer exists fails clearly instead of running elsewhere', async () => {
  const settings = await invoke('hub:settings:patch', {
    cli: {
      'cli:claude': {
        command: process.execPath,
        args: ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write("x"))'],
        format: 'text',
      },
    },
  })
  const cliAgent = settings.agents.find((a) => a.chain[0] === 'cli:claude')
  const conv = await invoke('hub:conv:create', { agentId: cliAgent.id })
  await invoke('hub:conv:update', { id: conv.id, patch: { workspace: path.join(userData, 'no-such-dir') } })

  const res = await invoke('hub:send', { conversationId: conv.id, content: 'hi' })
  const err = await waitFor(() => sent.find((e) => e.channel === 'hub:error' && e.payload.streamId === res.streamId))
  assert.match(err.payload.message.error, /Workspace folder not found/)
})

test('availability explains why each chain entry is unusable', async () => {
  const avail = await invoke('hub:availability', ['claude-opus-5', 'gpt-5.2', 'cli:claude'])
  assert.equal(avail.length, 3)
  // No keys are configured at this point in the run.
  assert.match(avail[0].blocked, /no API key/)
  assert.match(avail[1].blocked, /no API key/)
  // The preceding test hit a usage limit on this CLI, so it should still be
  // cooling down — which is the cooldown surviving a round trip through IPC.
  assert.match(avail[2].blocked, /cooling down/)

  const fresh = await invoke('hub:availability', ['cli:gemini'])
  assert.equal(fresh[0].blocked, null, 'an untouched CLI model needs no key')
})

test('an OpenAI-compatible model is blocked until a base URL is set', async () => {
  const avail = await invoke('hub:availability', ['copilot-chat'])
  assert.match(avail[0].blocked, /base URL/)
})

test('conversations can be deleted', async () => {
  const conv = await invoke('hub:conv:create', {})
  const after = await invoke('hub:conv:remove', conv.id)
  assert.ok(!after.find((c) => c.id === conv.id))
})
