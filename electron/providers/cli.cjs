'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { KIND, ProviderError } = require('./errors.cjs')

/**
 * Local-CLI driver — the primary path for anyone running on subscriptions
 * rather than metered API keys.
 *
 * Launching never goes through a shell. The binary is resolved against PATH
 * ourselves, and npm's Windows `.cmd` shims are unwrapped to the JavaScript
 * entry point they point at so we can run `node <entry>` directly. That
 * matters for correctness as much as safety: going via `cmd.exe` would make
 * cmd re-parse our arguments, and a prompt containing `&`, `|`, `^` or `>`
 * would be mangled or worse. With a direct exec and an argv array, prompt
 * text is inert.
 *
 * Presets below were derived from each CLI's actual `--help` and verified by
 * running them, not from assumption. They remain user-editable because CLI
 * flags drift between releases.
 */

const PRESETS = {
  'cli:claude': {
    command: 'claude',
    // stream-json needs --verbose when combined with --print.
    args: ['-p', '--output-format', 'stream-json', '--verbose'],
    promptVia: 'stdin',
    // Claude Code takes the system prompt as a real flag, so it does not have
    // to be faked by prepending "[System]" to the conversation text.
    systemFlag: '--append-system-prompt',
    // Only Claude Code takes --allowedTools in this form; the other CLIs use
    // their own permission models, so the flags are opted into per preset
    // rather than sprayed at every command.
    permissionFlags: true,
    format: 'ndjson',
  },
  'cli:gemini': {
    command: 'gemini',
    args: ['-o', 'stream-json', '-p', '{prompt}'],
    promptVia: 'argv',
    format: 'ndjson',
  },
  'cli:copilot': {
    command: 'copilot',
    // stdin is treated as *context* by the Copilot CLI, not as the prompt,
    // so the prompt has to travel in argv. Safe: there is no shell involved.
    args: ['-p', '{prompt}'],
    promptVia: 'argv',
    format: 'text',
  },
  'cli:codex': {
    command: 'codex',
    args: ['exec', '{prompt}'],
    promptVia: 'argv',
    format: 'text',
  },
}

/* --------------------------- prompt assembly ---------------------------- */

/** CLIs are stateless per invocation, so flatten the thread into one prompt. */
function flatten(messages, system, includeSystem) {
  const parts = []
  if (system && includeSystem) parts.push(`[System]\n${system}`)
  for (const m of messages) {
    parts.push(`[${m.role === 'assistant' ? 'Assistant' : 'User'}]\n${m.content}`)
  }
  parts.push('[Assistant]')
  return parts.join('\n\n')
}

/* ------------------------------ launching ------------------------------- */

/** Find the real executable for a bare command name, the way a shell would. */
function resolveCommand(command) {
  if (command.includes('/') || command.includes('\\')) {
    try {
      return fs.statSync(command).isFile() ? command : null
    } catch {
      return null
    }
  }
  const isWin = process.platform === 'win32'
  const exts = isWin ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : []
  const dirs = (process.env.PATH || '').split(path.delimiter)
  for (const dir of dirs) {
    if (!dir) continue
    for (const ext of ['', ...exts]) {
      const candidate = path.join(dir, command + ext)
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        /* keep looking */
      }
    }
  }
  return null
}

/**
 * npm's Windows shims are batch files that ultimately run
 *   "%_prog%" "%dp0%\node_modules\<pkg>\<entry>.js" %*
 * Pulling that path out lets us skip cmd.exe entirely.
 */
function unwrapNpmShim(cmdPath) {
  try {
    const text = fs.readFileSync(cmdPath, 'utf8')
    const m = text.match(/"%dp0%\\([^"]+\.(?:js|mjs|cjs))"/i)
    if (!m) return null
    const entry = path.join(path.dirname(cmdPath), m[1].replace(/\\/g, path.sep))
    return fs.existsSync(entry) ? entry : null
  } catch {
    return null
  }
}

function launchPlan(command, args) {
  const resolved = resolveCommand(command)
  if (!resolved) return null
  const ext = path.extname(resolved).toLowerCase()

  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const entry = unwrapNpmShim(resolved)
    if (entry) return { file: process.execPath, argv: [entry, ...args], via: 'node' }
    // Last resort. cmd.exe re-parses arguments, so this path is only safe
    // for argv that contains no user-supplied text.
    return {
      file: process.env.COMSPEC || 'cmd.exe',
      argv: ['/d', '/s', '/c', resolved, ...args],
      via: 'cmd',
      reparses: true,
    }
  }

  if (process.platform === 'win32' && ext === '.ps1') {
    return {
      file: 'powershell.exe',
      argv: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
      via: 'powershell',
      reparses: true,
    }
  }

  return { file: resolved, argv: args, via: 'direct' }
}

/* ------------------------------- parsing -------------------------------- */

/**
 * Turn a raw tool call into something worth showing in the activity rail.
 *
 * MCP tools arrive namespaced as `mcp__<server>__<tool>`, which is how an
 * integration like Roblox Studio becomes visible: we can attribute the call
 * to the server that provides it rather than showing an opaque identifier.
 */
function describeTool(name, input) {
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name)
  const server = mcp ? mcp[1].replace(/[-_]+/g, ' ') : null
  const tool = mcp ? mcp[2] : name

  let target = null
  if (input && typeof input === 'object') {
    target =
      input.file_path ||
      input.path ||
      input.pattern ||
      input.command ||
      input.url ||
      input.query ||
      input.notebook_path ||
      null
    if (typeof target !== 'string') target = null
  }

  return {
    server,
    tool,
    kind: mcp ? 'mcp' : /^(Read|Glob|Grep|NotebookRead)$/.test(tool) ? 'read'
      : /^(Edit|Write|NotebookEdit)$/.test(tool) ? 'write'
      : /^(Bash|PowerShell)$/.test(tool) ? 'shell'
      : /^(WebFetch|WebSearch)$/.test(tool) ? 'web'
      : /^(Task|Agent)$/.test(tool) ? 'agent'
      : 'other',
    target: target ? target.slice(0, 180) : null,
  }
}

function previewOf(content) {
  if (typeof content === 'string') return content.slice(0, 200)
  if (Array.isArray(content)) {
    const text = content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
    if (text) return text.slice(0, 200)
  }
  return null
}

/**
 * Parse one NDJSON line. Tolerant by design: pull text and usage out of
 * whatever shape appears and ignore unrecognised lines, so a CLI changing its
 * event schema degrades rather than breaking the turn.
 */
function parseNdjsonLine(line, onDelta, state, onTool) {
  let obj
  try {
    obj = JSON.parse(line)
  } catch {
    return false
  }

  // Claude Code's terminal `result` event repeats the full answer, which has
  // already been streamed via `assistant` events — emitting it again would
  // duplicate the whole response.
  const isResult = obj?.type === 'result'

  const content = obj?.message?.content ?? obj?.content
  if (!isResult && Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text' && block.text) onDelta(block.text)
      else if (block?.type === 'tool_use') {
        state.tools.push({ id: block.id, name: block.name })
        onTool?.({
          phase: 'use',
          id: block.id,
          name: block.name,
          ...describeTool(block.name, block.input),
        })
      } else if (block?.type === 'tool_result') {
        onTool?.({
          phase: 'result',
          id: block.tool_use_id,
          isError: Boolean(block.is_error),
          preview: previewOf(block.content),
        })
      }
    }
  } else if (!isResult && typeof obj?.delta?.text === 'string') {
    onDelta(obj.delta.text)
  } else if (!isResult && typeof obj?.text === 'string' && obj.type !== 'system') {
    onDelta(obj.text)
  }

  const u = obj?.usage || obj?.message?.usage
  if (u) {
    state.usage.input = u.input_tokens ?? u.inputTokens ?? state.usage.input
    state.usage.output = u.output_tokens ?? u.outputTokens ?? state.usage.output
    state.usage.cacheRead = u.cache_read_input_tokens ?? u.cachedContentTokenCount ?? state.usage.cacheRead
    state.usage.cacheWrite = u.cache_creation_input_tokens ?? state.usage.cacheWrite
  }

  // The CLI has already priced the turn against the real account — far more
  // trustworthy than multiplying tokens by a rate table we'd have to guess.
  if (typeof obj?.total_cost_usd === 'number') state.costUsd = obj.total_cost_usd

  // Subscription window state: the actual "have I run out?" signal.
  if (obj?.type === 'rate_limit_event' && obj.rate_limit_info) {
    const info = obj.rate_limit_info
    state.rateLimit = {
      status: info.status || null,
      // resetsAt is unix seconds.
      resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : null,
      window: info.rateLimitType || null,
    }
  }

  if (obj?.subtype === 'error' || obj?.is_error === true) {
    state.errorText = obj.result || obj.error || state.errorText
  }

  return true
}

/**
 * The Copilot CLI prints a summary block to stderr:
 *   AI Credits 0.11 (4s)
 *   Tokens     ↑ 17.5k (7.7k cached) • ↓ 5
 * It is the only usage signal it emits, so it is worth reading.
 */
function parseStderrSummary(stderr, state) {
  const credits = stderr.match(/AI Credits\s+([\d.]+)/i)
  if (credits) state.credits = Number(credits[1])

  const toks = stderr.match(/Tokens\s+↑\s*([\d.]+)\s*([kKmM]?)([^•\n]*)•\s*↓\s*([\d.]+)\s*([kKmM]?)/)
  if (toks) {
    const scale = (s) => (s.toLowerCase() === 'k' ? 1e3 : s.toLowerCase() === 'm' ? 1e6 : 1)
    state.usage.input = Math.round(Number(toks[1]) * scale(toks[2]))
    state.usage.output = Math.round(Number(toks[4]) * scale(toks[5]))
    const cached = toks[3].match(/([\d.]+)\s*([kKmM]?)\s*cached/)
    if (cached) state.usage.cacheRead = Math.round(Number(cached[1]) * scale(cached[2]))
  }
}

/* -------------------------------- driver -------------------------------- */

/**
 * Map an agent's permission mode onto CLI flags.
 *
 * Default is read-only. An assistant that can silently edit files or run
 * shell commands on the user's machine is a materially different thing from
 * one that can read them, so the capability is opt-in per agent rather than
 * inherited from whatever the CLI happens to default to.
 */
function permissionArgs(mode, cfg) {
  if (!cfg.permissionFlags) return []
  switch (mode) {
    case 'write':
      return ['--allowedTools', 'Read Glob Grep WebFetch WebSearch Edit Write NotebookEdit']
    case 'full':
      // Everything the CLI offers, including shell. Only reachable when the
      // user explicitly selects it against a visible warning in Settings.
      return ['--permission-mode', 'acceptEdits']
    case 'read':
    default:
      return ['--allowedTools', 'Read Glob Grep WebFetch WebSearch']
  }
}

async function run(ctx) {
  const { model, modelId, messages, system, settings, params, workspace, signal, onDelta, onNote, onTool } = ctx
  const preset = PRESETS[modelId] || {}
  const override = (settings.cli && settings.cli[modelId]) || {}
  // Preset flags describe a specific binary. If the user repoints this entry
  // at a different command, inheriting them would pass flags the new command
  // has never heard of — so the override stands alone.
  const base = override.command && override.command !== preset.command ? {} : preset
  const cfg = { ...base, ...override }

  if (!cfg.command) {
    throw new ProviderError(
      KIND.FATAL,
      `No command configured for ${model.label}. Set it in Settings → Local CLIs.`,
    )
  }

  const useSystemFlag = Boolean(cfg.systemFlag && system)
  const prompt = flatten(messages, system, !useSystemFlag)

  let args = [...(cfg.args || [])]
  if (useSystemFlag) args.push(cfg.systemFlag, system)
  args.push(...permissionArgs(params?.permissions || 'read', cfg))

  const promptVia = cfg.promptVia || (args.some((a) => a.includes('{prompt}')) ? 'argv' : 'stdin')
  if (promptVia === 'argv') args = args.map((a) => (a === '{prompt}' ? prompt : a.replace('{prompt}', prompt)))

  const plan = launchPlan(cfg.command, args)
  if (!plan) {
    throw new ProviderError(
      KIND.FATAL,
      `"${cfg.command}" is not on your PATH. Install it, or set its full path in Settings → Local CLIs.`,
    )
  }

  // Refuse to hand user text to an interpreter that will re-parse it.
  if (plan.reparses && promptVia === 'argv') {
    throw new ProviderError(
      KIND.FATAL,
      `Cannot safely pass the prompt to "${cfg.command}" through ${plan.via}. ` +
        `Set the command to the real executable (or its .js entry point) in Settings → Local CLIs.`,
    )
  }

  const state = {
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: null,
    credits: null,
    rateLimit: null,
    errorText: null,
    tools: [],
  }

  // The workspace is the agent's working directory: it is what makes "read
  // my project" or "write the plan to a file" act on real files instead of
  // wherever the app happened to be launched from.
  let cwd
  if (workspace) {
    try {
      if (fs.statSync(workspace).isDirectory()) cwd = workspace
    } catch {
      throw new ProviderError(
        KIND.FATAL,
        `Workspace folder not found: ${workspace}. Pick another in the workspace selector.`,
      )
    }
  }

  const child = spawn(plan.file, plan.argv, {
    shell: false,
    windowsHide: true,
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const result = await new Promise((resolve) => {
    let stderr = ''
    let buffer = ''
    let sawAnyJson = false
    let rawText = ''
    let spawnFailed = null

    const onAbort = () => child.kill()
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (cfg.format !== 'ndjson') {
        rawText += chunk
        onDelta(chunk)
        return
      }
      buffer += chunk
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line && parseNdjsonLine(line, onDelta, state, onTool)) sawAnyJson = true
        else if (line) rawText += `${line}\n`
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => {
      stderr += c
    })

    child.on('error', (err) => {
      spawnFailed = err
    })

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      // Flush a trailing line with no newline. If it is not JSON it must
      // still be kept as text, or a CLI that printed prose instead of the
      // expected stream-json would lose its entire response.
      const tail = buffer.trim()
      if (tail && cfg.format === 'ndjson') {
        if (parseNdjsonLine(tail, onDelta, state, onTool)) sawAnyJson = true
        else rawText += tail
      }
      parseStderrSummary(stderr, state)
      resolve({ code, stderr, spawnFailed, sawAnyJson, rawText })
    })

    child.stdin.on('error', () => {
      /* CLI exited before reading stdin; `close` reports the real reason. */
    })
    child.stdin.end(promptVia === 'stdin' ? prompt : '')
  })

  if (result.spawnFailed) {
    const notFound = result.spawnFailed.code === 'ENOENT'
    throw new ProviderError(
      notFound ? KIND.FATAL : KIND.OVERLOADED,
      notFound
        ? `"${cfg.command}" could not be executed. Check the command in Settings → Local CLIs.`
        : `Could not start "${cfg.command}": ${result.spawnFailed.message}`,
    )
  }

  if (signal?.aborted) throw new ProviderError(KIND.ABORTED, 'Cancelled.')

  // A subscription window that is used up is the CLI equivalent of a 429 —
  // fail over, and stay cooled down until the window actually resets.
  if (state.rateLimit && state.rateLimit.status && state.rateLimit.status !== 'allowed') {
    const retryAfterMs = state.rateLimit.resetsAt ? Math.max(0, state.rateLimit.resetsAt - Date.now()) : null
    throw new ProviderError(
      KIND.EXHAUSTED,
      `${model.label}: ${state.rateLimit.window || 'usage'} limit reached${
        state.rateLimit.resetsAt ? ` (resets ${new Date(state.rateLimit.resetsAt).toLocaleTimeString()})` : ''
      }.`,
      { retryAfterMs },
    )
  }

  if (result.code !== 0) {
    const detail = (result.stderr || state.errorText || '').trim().slice(0, 600) || `exit code ${result.code}`

    if (/is not recognized as|command not found|: not found|No such file or directory/i.test(detail)) {
      throw new ProviderError(
        KIND.FATAL,
        `"${cfg.command}" is not on your PATH. Install it, or set its full path in Settings → Local CLIs.`,
      )
    }

    // Sign-in and missing-credential messages vary a lot between CLIs; a
    // misclassification here would put a permanently broken CLI on a cooldown
    // and silently retry it forever instead of telling the user to log in.
    const needsAuth =
      /not logged in|unauthorized|authenticate|please (run )?login|must specify the [A-Z_]*API_KEY|[A-Z_]*API_KEY environment variable|no credentials|sign ?in/i.test(
        detail,
      )
    const exhausted = /rate.?limit|quota|usage limit|too many requests|resets at|out of credits|insufficient credits/i.test(
      detail,
    )

    throw new ProviderError(
      needsAuth ? KIND.AUTH : exhausted ? KIND.EXHAUSTED : KIND.OVERLOADED,
      `${cfg.command}: ${detail}`,
    )
  }

  if (cfg.format === 'ndjson' && !result.sawAnyJson) {
    if (result.rawText) onDelta(result.rawText)
    onNote?.(
      `${cfg.command} did not return stream-json — emitted raw output and skipped token counts. Check the arguments in Settings → Local CLIs.`,
    )
  }

  return {
    usage: state.usage,
    stopReason: 'end_turn',
    // Cost the CLI reported itself, if any. Null means "unknown", never zero.
    costUsd: state.costUsd,
    credits: state.credits,
    rateLimit: state.rateLimit,
    metered: state.usage.input > 0 || state.usage.output > 0,
  }
}

module.exports = {
  run,
  PRESETS,
  resolveCommand,
  unwrapNpmShim,
  launchPlan,
  parseStderrSummary,
  describeTool,
  permissionArgs,
}
