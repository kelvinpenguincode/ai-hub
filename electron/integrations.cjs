'use strict'

const { execFile } = require('node:child_process')
const { resolveCommand, unwrapNpmShim, launchPlan } = require('./providers/cli.cjs')

/**
 * Discovers what's available on this machine: which agent CLIs are installed,
 * and which MCP integrations they can reach (Roblox Studio, Figma, Notion,
 * Drive, and so on).
 *
 * The integrations themselves are configured in the CLI, not here. That is
 * deliberate — those tools already implement MCP transport, OAuth refresh and
 * tool dispatch, and reimplementing that inside this app would mean a second,
 * worse copy that drifts. This module reads what is configured and surfaces
 * it; the CLI remains the source of truth.
 */

const CLI_PROBES = [
  { id: 'cli:claude', command: 'claude', label: 'Claude Code', supportsMcp: true },
  { id: 'cli:codex', command: 'codex', label: 'Codex', supportsMcp: false },
  { id: 'cli:gemini', command: 'gemini', label: 'Gemini CLI', supportsMcp: true },
  { id: 'cli:copilot', command: 'copilot', label: 'Copilot CLI', supportsMcp: true },
]

function exec(file, args, { timeout = 30_000, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, cwd, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' })
    })
  })
}

/** Which agent CLIs exist, and where. */
function detectClis(settings) {
  return CLI_PROBES.map((probe) => {
    const override = settings?.cli?.[probe.id]
    const command = override?.command || probe.command
    const resolved = resolveCommand(command)
    const entry = resolved ? unwrapNpmShim(resolved) : null
    return {
      ...probe,
      command,
      installed: Boolean(resolved),
      path: resolved,
      // Shown in Settings so a surprising launch route is visible rather
      // than mysterious.
      launchVia: resolved ? launchPlan(command, []).via : null,
      entry,
    }
  })
}

/**
 * Parse `claude mcp list`. Lines look like:
 *   name: https://host/mcp - ✔ Connected
 *   name: command args (STDIO) - ✘ Failed to connect
 */
function parseMcpList(stdout) {
  const out = []
  for (const line of stdout.split('\n')) {
    const m = /^\s*([^:]+):\s*(.+?)\s+-\s+(.+?)\s*$/.exec(line)
    if (!m) continue
    const [, name, endpoint, statusRaw] = m
    if (/^checking/i.test(name)) continue
    const connected = /connected|✔|✓/i.test(statusRaw) && !/fail/i.test(statusRaw)
    const needsAuth = /auth/i.test(statusRaw)
    out.push({
      name: name.trim(),
      endpoint: endpoint.trim(),
      status: needsAuth ? 'needs-auth' : connected ? 'connected' : 'error',
      statusText: statusRaw.replace(/[✔✓✘✗!]/g, '').trim(),
    })
  }
  return out
}

/**
 * List MCP integrations for a CLI. Health-checking every server takes a few
 * seconds, so callers should treat this as a refresh action rather than
 * something to run on every render.
 */
async function listMcpServers(cliId, settings) {
  const probe = CLI_PROBES.find((p) => p.id === cliId)
  if (!probe || !probe.supportsMcp) return { supported: false, servers: [] }

  const command = settings?.cli?.[cliId]?.command || probe.command
  const plan = launchPlan(command, ['mcp', 'list'])
  if (!plan) return { supported: true, installed: false, servers: [] }

  const { err, stdout, stderr } = await exec(plan.file, plan.argv, { timeout: 60_000 })
  const text = `${stdout}\n${stderr}`
  const servers = parseMcpList(text)

  if (!servers.length && err) {
    return { supported: true, installed: true, servers: [], error: (stderr || err.message).slice(0, 300) }
  }
  return { supported: true, installed: true, servers }
}

module.exports = { detectClis, listMcpServers, parseMcpList, CLI_PROBES }
