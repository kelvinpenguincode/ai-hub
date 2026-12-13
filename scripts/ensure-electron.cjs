'use strict'

/**
 * Makes sure the Electron binary is actually present, and installs it if not.
 *
 * Why this exists
 * ---------------
 * Electron's own postinstall extracts its binary zip with `extract-zip@2`,
 * which on Node 24+ returns a promise that never settles: the event loop
 * empties, the process exits 0, and nothing is written. The install therefore
 * *reports success while doing nothing*, and the first `electron .` fails with
 * "Electron failed to install correctly, please delete node_modules/electron
 * and try installing again" — advice that does not help, because reinstalling
 * hits the same bug.
 *
 * Downloading is fine; only extraction is broken. So we reuse @electron/get for
 * the download (and its cache) and extract with the platform's own zip tool,
 * which has no such bug.
 *
 * Safe to run repeatedly — it is a fast no-op once the binary is in place.
 */

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ELECTRON_DIR = path.join(__dirname, '..', 'node_modules', 'electron')
const DIST = path.join(ELECTRON_DIR, 'dist')

/** Relative path to the executable inside dist/, per platform. */
function platformBinary() {
  switch (process.platform) {
    case 'win32':
      return 'electron.exe'
    case 'darwin':
      return path.join('Electron.app', 'Contents', 'MacOS', 'Electron')
    default:
      return 'electron'
  }
}

function requiredVersion() {
  return require(path.join(ELECTRON_DIR, 'package.json')).version
}

function alreadyInstalled(version) {
  try {
    const onDisk = fs.readFileSync(path.join(DIST, 'version'), 'utf8').replace(/^v/, '').trim()
    if (onDisk !== version) return false
    if (!fs.existsSync(path.join(DIST, platformBinary()))) return false
    return fs.existsSync(path.join(ELECTRON_DIR, 'path.txt'))
  } catch {
    return false
  }
}

/**
 * Extraction candidates, most reliable first. Each is a plain system tool:
 *  - Windows ships bsdtar at System32\tar.exe, which reads zip. (Note that a
 *    `tar` found on PATH may be GNU tar from Git for Windows, which cannot —
 *    hence the absolute path.)
 *  - macOS `ditto` is the Apple-sanctioned unzip and preserves bundle metadata.
 */
function extractors() {
  if (process.platform === 'win32') {
    const sysroot = process.env.SystemRoot || 'C:\\Windows'
    return [
      { name: 'bsdtar', file: path.join(sysroot, 'System32', 'tar.exe'), args: (z, d) => ['-xf', z, '-C', d] },
      {
        name: 'Expand-Archive',
        file: 'powershell.exe',
        args: (z, d) => [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${z}' -DestinationPath '${d}' -Force`,
        ],
      },
    ]
  }
  if (process.platform === 'darwin') {
    return [
      { name: 'ditto', file: 'ditto', args: (z, d) => ['-x', '-k', z, d] },
      { name: 'unzip', file: 'unzip', args: (z, d) => ['-q', '-o', z, '-d', d] },
    ]
  }
  return [
    { name: 'unzip', file: 'unzip', args: (z, d) => ['-q', '-o', z, '-d', d] },
    { name: 'bsdtar', file: 'bsdtar', args: (z, d) => ['-xf', z, '-C', d] },
  ]
}

function extract(zip, dest) {
  fs.mkdirSync(dest, { recursive: true })
  const failures = []

  for (const ex of extractors()) {
    try {
      execFileSync(ex.file, ex.args(zip, dest), { stdio: 'ignore' })
    } catch (err) {
      failures.push(`${ex.name}: ${err.message.split('\n')[0]}`)
      continue
    }
    // Exit code 0 is not proof of success — verify the binary landed.
    if (fs.existsSync(path.join(dest, platformBinary()))) return ex.name
    failures.push(`${ex.name}: ran but produced no ${platformBinary()}`)
  }

  throw new Error(`Could not extract ${path.basename(zip)}.\n  ${failures.join('\n  ')}`)
}

async function main() {
  if (process.env.AIHUB_SKIP_ELECTRON_SETUP) {
    // Packaging builds don't need a runnable Electron in node_modules —
    // electron-builder downloads its own copy — so CI skips the ~120MB fetch.
    return
  }
  if (!fs.existsSync(ELECTRON_DIR)) {
    // Dependencies have not been installed yet; nothing to do.
    return
  }

  const version = requiredVersion()
  if (alreadyInstalled(version)) return

  console.log(`[ensure-electron] installing Electron ${version} for ${process.platform}-${process.arch}…`)

  let zipPath
  try {
    const { downloadArtifact } = require('@electron/get')
    zipPath = await downloadArtifact({
      version,
      artifactName: 'electron',
      platform: process.env.npm_config_platform || process.platform,
      arch: process.env.npm_config_arch || process.arch,
      checksums: require(path.join(ELECTRON_DIR, 'checksums.json')),
    })
  } catch (err) {
    console.error(
      `[ensure-electron] download failed: ${err.message}\n` +
        `  Check your network/proxy, then re-run: npm run setup`,
    )
    process.exitCode = 1
    return
  }

  // Clear a partial extraction from a previous failed attempt.
  fs.rmSync(DIST, { recursive: true, force: true })

  let used
  try {
    used = extract(zipPath, DIST)
  } catch (err) {
    console.error(`[ensure-electron] ${err.message}`)
    process.exitCode = 1
    return
  }

  fs.writeFileSync(path.join(ELECTRON_DIR, 'path.txt'), platformBinary())

  if (process.platform !== 'win32') {
    // The zip does not always carry the executable bit through.
    try {
      fs.chmodSync(path.join(DIST, platformBinary()), 0o755)
    } catch {
      /* non-fatal */
    }
  }

  console.log(`[ensure-electron] done (extracted with ${used}).`)
}

main().catch((err) => {
  console.error(`[ensure-electron] unexpected failure: ${err.stack || err}`)
  process.exitCode = 1
})
