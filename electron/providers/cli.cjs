'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { KIND, ProviderError } = require('./errors.cjs')

/**
 * Local-CLI driver — runs `claude`, `codex`, `gemini`, `copilot` etc. as a
 * one-shot subprocess. This is the route that uses your existing
 * subscription instead of metered API keys, which is why it exists even
 * though it gives up streaming granularity and (for most CLIs) token counts.
 *
 * The prompt goes in on **stdin**, never in argv. That sidesteps shell
 * quoting entirely: a prompt containing quotes, backticks, newlines or `&&`
 * cannot alter the command line, because it never touches it.
 *
 * Argv templates are configuration rather than hard-coded, because CLI flags
 * drift between releases and I would rather you edit one settings field than
 * have the app confidently pass a flag that no longer exists.
 */

const PRESETS = {
  'cli:claude': {
    command: 'claude',
    // -p prints and exits; stream-json gives incremental output plus usage.
    args: ['-p', '--output-format', 'stream-json', '--verbose'],
    format: 'ndjson',
  },
  'cli:codex': { command: 'codex', args: ['exec', '-'], format: 'text' },
  'cli:gemini': { command: 'gemini', args: ['-p'], format: 'text' },
  'cli:copilot': { command: 'copilot', args: ['-p'], format: 'text' },
}

/** CLIs are stateless per invocation, so flatten the thread into one prompt. */
function flatten(messages, system) {
  const parts = []
  if (system) parts.push(`[System]\n${system}`)
  for (const m of messages) {
    parts.push(`[${m.role === 'assistant' ? 'Assistant' : 'User'}]\n${m.content}`)
  }
  parts.push('[Assistant]')
  return parts.join('\n\n')
}

/**
 * Parse one NDJSON line from a Claude-Code-style stream. Written to tolerate
 * schema drift: pull text out of whatever shape we find, and ignore lines we
 * don't recognise rather than failing the whole turn.
 */
function parseNdjsonLine(line, onDelta, usage) {
  let obj
  try {
    obj = JSON.parse(line)
  } catch {
    return false
  }

  const content = obj?.message?.content ?? obj?.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text' && block.text) onDelta(block.text)
    }
  } else if (typeof obj?.delta?.text === 'string') {
    onDelta(obj.delta.text)
  }

  const u = obj?.usage || obj?.message?.usage
  if (u) {
    usage.input = u.input_tokens ?? usage.input
    usage.output = u.output_tokens ?? usage.output
    usage.cacheRead = u.cache_read_input_tokens ?? usage.cacheRead
    usage.cacheWrite = u.cache_creation_input_tokens ?? usage.cacheWrite
  }
  return true
}

/**
 * Find the real executable for a bare command name, the way a shell would.
 *
 * Done explicitly rather than via `shell: true` because passing an args array
 * with a shell concatenates instead of escaping (Node DEP0190). Resolving the
 * binary ourselves means every launch below is a direct, un-parsed exec.
 */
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
 * Windows cannot CreateProcess a .cmd/.bat/.ps1 directly, so those need an
 * interpreter named explicitly as the executable — still with an args array,
 * so nothing is shell-parsed.
 */
function launchPlan(command, args) {
  const resolved = resolveCommand(command)
  if (!resolved) return null
  const ext = path.extname(resolved).toLowerCase()
  if (process.platform === 'win32') {
    if (ext === '.cmd' || ext === '.bat') {
      return { file: process.env.COMSPEC || 'cmd.exe', argv: ['/d', '/s', '/c', resolved, ...args] }
    }
    if (ext === '.ps1') {
      return {
        file: 'powershell.exe',
        argv: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
      }
    }
  }
  return { file: resolved, argv: args }
}

async function run(ctx) {
  const { model, modelId, messages, system, settings, signal, onDelta, onNote } = ctx
  const cfg = { ...(PRESETS[modelId] || {}), ...((settings.cli && settings.cli[modelId]) || {}) }

  if (!cfg.command) {
    throw new ProviderError(
      KIND.FATAL,
      `No command configured for ${model.label}. Set it in Settings → Local CLIs.`,
    )
  }

  const prompt = flatten(messages, system)
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

  const plan = launchPlan(cfg.command, cfg.args || [])
  if (!plan) {
    throw new ProviderError(
      KIND.FATAL,
      `"${cfg.command}" is not on your PATH. Install it, or change the command in Settings → Local CLIs.`,
    )
  }

  {
    const child = spawn(plan.file, plan.argv, {
      shell: false,
      windowsHide: true,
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
          if (line && parseNdjsonLine(line, onDelta, usage)) sawAnyJson = true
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
        // Flush a final line with no trailing newline. If it is not JSON it
        // must still be kept as text — dropping it loses the whole response
        // for a CLI that printed prose instead of the expected stream-json.
        const tail = buffer.trim()
        if (tail && cfg.format === 'ndjson') {
          if (parseNdjsonLine(tail, onDelta, usage)) sawAnyJson = true
          else rawText += tail
        }
        resolve({ code, stderr, spawnFailed, sawAnyJson, rawText })
      })

      child.stdin.on('error', () => {
        /* CLI exited before reading stdin; `close` reports the real reason. */
      })
      child.stdin.end(prompt)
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

    if (result.code !== 0) {
      const detail = (result.stderr || '').trim().slice(0, 600) || `exit code ${result.code}`

      // A shell launch reports a missing command as a non-zero exit with a
      // "not recognized" message rather than ENOENT, so the spawn-error path
      // above never sees it. Without this it would be classified transient,
      // get a cooldown, and be retried forever instead of telling the user
      // to fix the command.
      if (/is not recognized as|command not found|: not found|No such file or directory/i.test(detail)) {
        throw new ProviderError(
          KIND.FATAL,
          `"${cfg.command}" is not on your PATH. Install it, or change the command in Settings → Local CLIs.`,
        )
      }

      // A CLI that is signed out or over its plan limit says so on stderr;
      // treat that as exhausted so the chain moves on to the next model.
      const kind = /rate.?limit|quota|usage limit|too many requests|resets at/i.test(detail)
        ? KIND.EXHAUSTED
        : /not logged in|unauthorized|authenticate|login/i.test(detail)
          ? KIND.AUTH
          : KIND.OVERLOADED
      throw new ProviderError(kind, `${cfg.command}: ${detail}`)
    }

    if (cfg.format === 'ndjson' && !result.sawAnyJson) {
      // Flags drifted and we got plain text. Emit it rather than losing the
      // response, and tell the user why their token counts are empty.
      if (result.rawText) onDelta(result.rawText)
      onNote?.(
        `${cfg.command} did not return stream-json — emitted raw output and skipped token counts. Check the argv template in Settings → Local CLIs.`,
      )
    }

    return { usage, stopReason: 'end_turn', metered: cfg.format === 'ndjson' && result.sawAnyJson }
  }
}

module.exports = { run, PRESETS }
