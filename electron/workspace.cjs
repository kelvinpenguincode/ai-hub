'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

/**
 * Workspace = the folder an agent works in.
 *
 * It is the agent's working directory when a CLI runs, which is what makes
 * "read my project" and "write the plan to a file" act on real files. It also
 * backs the Files and Documents panels.
 *
 * Every path that comes from the renderer is resolved and checked to be
 * inside the workspace root before any read or write. The renderer is not a
 * trusted source of paths — a bug or injected string must not be able to walk
 * out of the workspace via `..` or an absolute path.
 */

const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.rst', '.org'])
const TEXT_EXTENSIONS = new Set([
  ...DOC_EXTENSIONS,
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.jsonc',
  '.css', '.scss', '.html', '.htm', '.xml', '.yml', '.yaml', '.toml', '.ini',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.cs', '.c', '.h', '.cpp', '.hpp',
  '.sh', '.bash', '.ps1', '.sql', '.lua', '.luau', '.svelte', '.vue', '.env',
])

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'release', '.next', '.cache',
  'out', 'target', '__pycache__', '.venv', 'venv', '.idea', '.vscode',
])

const MAX_READ_BYTES = 512 * 1024

/** Resolve `rel` inside `root`, refusing anything that escapes it. */
function safeJoin(root, rel) {
  const base = path.resolve(root)
  const full = path.resolve(base, rel || '.')
  const within = full === base || full.startsWith(base + path.sep)
  if (!within) throw new Error('Path is outside the workspace.')
  return full
}

function isTextFile(name) {
  const ext = path.extname(name).toLowerCase()
  return TEXT_EXTENSIONS.has(ext) || !ext
}

function isDoc(name) {
  return DOC_EXTENSIONS.has(path.extname(name).toLowerCase())
}

/** One directory level, directories first. Used by the file sidebar. */
async function listDir(root, rel = '.') {
  const dir = safeJoin(root, rel)
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }

  const out = []
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.env') continue
    if (e.isDirectory() && IGNORED_DIRS.has(e.name)) continue
    const childRel = path.join(rel === '.' ? '' : rel, e.name)
    let size = null
    let mtime = null
    try {
      const st = await fsp.stat(path.join(dir, e.name))
      size = st.size
      mtime = st.mtimeMs
    } catch {
      /* vanished between readdir and stat */
    }
    out.push({
      name: e.name,
      rel: childRel.split(path.sep).join('/'),
      dir: e.isDirectory(),
      doc: !e.isDirectory() && isDoc(e.name),
      text: !e.isDirectory() && isTextFile(e.name),
      size,
      mtime,
    })
  }

  out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
  return out
}

/**
 * Recursively collect documents (md/txt) for the Documents panel. Bounded in
 * both depth and count so a huge tree can't stall the UI.
 */
async function listDocs(root, { maxDepth = 3, limit = 300 } = {}) {
  const found = []

  async function walk(rel, depth) {
    if (depth > maxDepth || found.length >= limit) return
    let entries
    try {
      entries = await listDir(root, rel)
    } catch {
      return
    }
    for (const e of entries) {
      if (found.length >= limit) return
      if (e.dir) await walk(e.rel, depth + 1)
      else if (e.doc) found.push(e)
    }
  }

  await walk('.', 0)
  found.sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
  return found
}

async function readFile(root, rel) {
  const full = safeJoin(root, rel)
  const st = await fsp.stat(full)
  if (!st.isFile()) throw new Error('Not a file.')
  if (st.size > MAX_READ_BYTES) {
    const fh = await fsp.open(full, 'r')
    try {
      const buf = Buffer.alloc(MAX_READ_BYTES)
      await fh.read(buf, 0, MAX_READ_BYTES, 0)
      return { rel, content: buf.toString('utf8'), truncated: true, size: st.size }
    } finally {
      await fh.close()
    }
  }
  return { rel, content: await fsp.readFile(full, 'utf8'), truncated: false, size: st.size }
}

async function writeFile(root, rel, content) {
  const full = safeJoin(root, rel)
  await fsp.mkdir(path.dirname(full), { recursive: true })
  await fsp.writeFile(full, content, 'utf8')
  const st = await fsp.stat(full)
  return { rel, size: st.size, mtime: st.mtimeMs }
}

/** A compact tree summary an agent can be given as starting context. */
async function describe(root, { maxEntries = 60 } = {}) {
  const top = await listDir(root, '.')
  const names = top.slice(0, maxEntries).map((e) => (e.dir ? `${e.name}/` : e.name))
  return { root, entries: top.length, preview: names }
}

function exists(root) {
  try {
    return fs.statSync(root).isDirectory()
  } catch {
    return false
  }
}

module.exports = { listDir, listDocs, readFile, writeFile, describe, exists, safeJoin, isDoc, isTextFile }
