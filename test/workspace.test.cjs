'use strict'

/**
 * Workspace, integration-discovery and agent-seeding behaviour.
 *
 * The path-safety cases matter most: every path here arrives from the
 * renderer, and a traversal bug would turn "read a file in my project" into
 * "read any file on the machine".
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ws = require('../electron/workspace.cjs')
const { parseMcpList } = require('../electron/integrations.cjs')
const { seedAgents, TEMPLATES } = require('../electron/agents.cjs')

/* ------------------------------ fixtures -------------------------------- */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-ws-'))

test.before(() => {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'node_modules', 'junk'), { recursive: true })
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, 'PLAN.md'), '# Plan\n\nStep one.\n')
  fs.writeFileSync(path.join(root, 'notes.txt'), 'hello')
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const x = 1\n')
  fs.writeFileSync(path.join(root, 'src', 'DESIGN.md'), '# Design\n')
  fs.writeFileSync(path.join(root, 'node_modules', 'junk', 'a.md'), 'noise')
})

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/* ---------------------------- path safety ------------------------------- */

test('refuses to escape the workspace with ..', () => {
  assert.throws(() => ws.safeJoin(root, '../../../etc/passwd'), /outside the workspace/)
  assert.throws(() => ws.safeJoin(root, '..'), /outside the workspace/)
})

test('refuses an absolute path outside the workspace', () => {
  const outside = process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/passwd'
  assert.throws(() => ws.safeJoin(root, outside), /outside the workspace/)
})

test('a sibling directory with the same prefix is not inside the workspace', () => {
  // `/tmp/ws-evil` must not be treated as living under `/tmp/ws`.
  assert.throws(() => ws.safeJoin(root, `../${path.basename(root)}-evil/secret`), /outside the workspace/)
})

test('allows ordinary paths inside the workspace', () => {
  assert.equal(ws.safeJoin(root, 'src/app.ts'), path.join(root, 'src', 'app.ts'))
  assert.equal(ws.safeJoin(root, '.'), path.resolve(root))
})

test('reads and writes are confined to the workspace', async () => {
  await assert.rejects(ws.readFile(root, '../outside.txt'), /outside the workspace/)
  await assert.rejects(ws.writeFile(root, '../outside.txt', 'x'), /outside the workspace/)
})

/* ------------------------------- listing -------------------------------- */

test('listing hides noise directories and sorts folders first', async () => {
  const entries = await ws.listDir(root, '.')
  const names = entries.map((e) => e.name)
  assert.ok(!names.includes('node_modules'), 'node_modules should be hidden')
  assert.ok(!names.includes('.git'), 'dotfiles should be hidden')
  assert.equal(entries[0].name, 'src', 'directories sort first')
  assert.ok(names.includes('PLAN.md'))
})

test('documents are collected recursively but skip dependency folders', async () => {
  const docs = await ws.listDocs(root)
  const rels = docs.map((d) => d.rel)
  assert.ok(rels.includes('PLAN.md'))
  assert.ok(rels.includes('notes.txt'))
  assert.ok(rels.includes('src/DESIGN.md'))
  assert.ok(!rels.some((r) => r.includes('node_modules')), 'must not trawl node_modules')
  assert.ok(!rels.includes('src/app.ts'), 'code is not a document')
})

test('round-trips a file an agent would write', async () => {
  await ws.writeFile(root, 'docs/launch.md', '# Launch\n')
  const read = await ws.readFile(root, 'docs/launch.md')
  assert.equal(read.content, '# Launch\n')
  assert.equal(read.truncated, false)
})

test('a large file is truncated rather than loaded whole', async () => {
  await ws.writeFile(root, 'big.txt', 'x'.repeat(600 * 1024))
  const read = await ws.readFile(root, 'big.txt')
  assert.equal(read.truncated, true)
  assert.ok(read.content.length <= 512 * 1024)
})

test('listing a missing folder is empty rather than fatal', async () => {
  assert.deepEqual(await ws.listDir(root, 'does-not-exist'), [])
  assert.equal(ws.exists(path.join(root, 'nope')), false)
})

/* ---------------------------- integrations ------------------------------ */

test('parses the MCP server list, including auth and failure states', () => {
  const servers = parseMcpList(
    [
      'Checking MCP server health…',
      '',
      'claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected',
      'claude.ai Figma: https://mcp.figma.com/mcp - ! Needs authentication',
      'Roblox Studio: node C:\\tools\\roblox-mcp.js (STDIO) - ✘ Failed to connect',
    ].join('\n'),
  )

  assert.equal(servers.length, 3)
  assert.deepEqual(
    servers.map((s) => [s.name, s.status]),
    [
      ['claude.ai Notion', 'connected'],
      ['claude.ai Figma', 'needs-auth'],
      ['Roblox Studio', 'error'],
    ],
  )
  assert.match(servers[2].endpoint, /roblox-mcp/)
})

test('MCP parsing ignores chatter it does not recognise', () => {
  assert.deepEqual(parseMcpList('no servers configured\n\n'), [])
})

/* ------------------------------- agents --------------------------------- */

test('seeded agents drop CLIs that are not installed', () => {
  const agents = seedAgents(['cli:claude'])
  for (const a of agents) {
    assert.ok(!a.chain.includes('cli:gemini'), `${a.name} should not chain an absent CLI`)
    assert.ok(!a.chain.includes('cli:copilot'))
  }
  const coder = agents.find((a) => a.template === 'coder')
  assert.ok(coder.chain.includes('cli:claude'))
  // API models stay: they're skipped cleanly until a key exists, and start
  // working the moment one is added.
  assert.ok(coder.chain.some((m) => !m.startsWith('cli:')))
})

test('an agent is never seeded with an empty chain', () => {
  const agents = seedAgents([]) // nothing installed at all
  for (const a of agents) assert.ok(a.chain.length > 0, `${a.name} has no models`)
})

test('every template ships a role prompt and an explicit permission level', () => {
  assert.ok(TEMPLATES.length >= 4)
  for (const t of TEMPLATES) {
    assert.ok(t.system.trim().length > 40, `${t.name} needs a system prompt`)
    assert.ok(['read', 'write', 'full'].includes(t.params.permissions))
    // Shipping an agent that can run shell commands out of the box would make
    // the safe default a decision the user never got to make.
    assert.notEqual(t.params.permissions, 'full', `${t.name} must not ship with shell access by default`)
  }

  // The specialist roles carry actual working instructions, not just a name.
  for (const t of TEMPLATES.filter((x) => x.id !== 'general')) {
    assert.ok(t.system.length > 300, `${t.name} should describe how it works`)
  }
  assert.equal(
    TEMPLATES.find((t) => t.id === 'general').params.permissions,
    'read',
    'the general-purpose agent should not be able to change files',
  )
})

test('template ids are unique', () => {
  const ids = TEMPLATES.map((t) => t.id)
  assert.equal(new Set(ids).size, ids.length)
})

test('every installed CLI appears in every chain', () => {
  // The bug this guards: a template naming only some CLIs left a working
  // provider unused, which reads as "why does it only have Claude?".
  const agents = seedAgents(['cli:claude', 'cli:copilot', 'cli:gemini'])
  for (const a of agents) {
    for (const cli of ['cli:claude', 'cli:copilot', 'cli:gemini']) {
      assert.ok(a.chain.includes(cli), `${a.name} is missing ${cli}`)
    }
  }
})

test('CLIs stay ahead of API models in the chain', () => {
  const agents = seedAgents(['cli:claude', 'cli:copilot', 'cli:gemini'])
  for (const a of agents) {
    const lastCli = a.chain.reduce((acc, m, i) => (m.startsWith('cli:') ? i : acc), -1)
    const firstApi = a.chain.findIndex((m) => !m.startsWith('cli:'))
    if (firstApi !== -1) {
      assert.ok(lastCli < firstApi, `${a.name} puts an API model before a CLI: ${a.chain.join(' > ')}`)
    }
  }
})

test('an uninstalled CLI is never injected', () => {
  const agents = seedAgents(['cli:claude'])
  for (const a of agents) {
    assert.ok(!a.chain.includes('cli:codex'), `${a.name} chained a CLI that is not installed`)
  }
})
