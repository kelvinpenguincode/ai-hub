'use strict'

/**
 * Guards the Electron bootstrap script.
 *
 * This is the script that works around Electron's own installer silently
 * no-opping on Node 24+, so a regression here is the difference between
 * "clone and run" and the confusing "Electron failed to install correctly"
 * error that sent us here in the first place.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const SCRIPT = path.join(ROOT, 'scripts', 'ensure-electron.cjs')

const runScript = (env = {}) =>
  execFileSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

test('the bootstrap script exists and is wired into install and run', () => {
  assert.ok(fs.existsSync(SCRIPT))
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  // postinstall covers a fresh clone; dev/start self-heal if it was skipped
  // (some npm configurations block dependency install scripts).
  assert.match(pkg.scripts.postinstall, /ensure-electron/)
  assert.match(pkg.scripts.dev, /setup/)
  assert.match(pkg.scripts.start, /setup/)
})

test('CI can skip the Electron download', () => {
  const out = runScript({ AIHUB_SKIP_ELECTRON_SETUP: '1' })
  assert.equal(out.trim(), '', 'skip mode should do nothing and say nothing')
})

test('it is a silent no-op once Electron is installed', (t) => {
  const installed = fs.existsSync(path.join(ROOT, 'node_modules', 'electron', 'path.txt'))
  if (!installed) return t.skip('Electron not installed in this environment')

  const started = Date.now()
  const out = runScript()
  assert.equal(out.trim(), '', 'a healthy install should produce no output')
  // Re-running must not re-download; anything slow means the check is broken.
  assert.ok(Date.now() - started < 5000, 'no-op path should be fast')
})

test('a healthy install exposes a real executable, not just a marker file', (t) => {
  const electronDir = path.join(ROOT, 'node_modules', 'electron')
  if (!fs.existsSync(path.join(electronDir, 'path.txt'))) {
    return t.skip('Electron not installed in this environment')
  }
  const rel = fs.readFileSync(path.join(electronDir, 'path.txt'), 'utf8').trim()
  const bin = path.join(electronDir, 'dist', rel)
  assert.ok(fs.existsSync(bin), `expected the binary at ${rel}`)
  assert.ok(fs.statSync(bin).size > 1_000_000, 'binary looks truncated')

  // The version file is what Electron's own loader validates against.
  const version = fs.readFileSync(path.join(electronDir, 'dist', 'version'), 'utf8').replace(/^v/, '').trim()
  const expected = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version
  assert.equal(version, expected)
})

test('packaging config ships the runtime but not the sources', () => {
  const yml = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8')
  // Exclusion-style only: an allowlist would risk dropping the provider SDKs,
  // which are required at run time.
  for (const excluded of ['src/**', 'test/**', 'scripts/**']) {
    assert.ok(yml.includes(`'!${excluded}'`), `expected ${excluded} to be excluded`)
  }
  assert.ok(!/^\s*-\s*'[^!]/m.test(yml.split('files:')[1].split('asar:')[0]), 'files should be exclusions only')
  assert.ok(fs.existsSync(path.join(ROOT, 'build', 'icon.png')), 'icon must be committed for CI builds')
})
