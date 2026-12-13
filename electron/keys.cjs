'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { safeStorage } = require('electron')

/**
 * API keys at rest.
 *
 * Encrypted with Electron's safeStorage, which on Windows uses DPAPI scoped
 * to the logged-in user — so the file is not readable by another account or
 * if copied to another machine. If encryption is unavailable we refuse to
 * silently write plaintext secrets to disk; the caller surfaces that to the
 * UI instead. An unavailable keychain is a reason to tell the user, not a
 * reason to downgrade their secrets to cleartext.
 *
 * Keys are never sent to the renderer. The renderer can ask whether a key
 * exists (`has`) and can set or clear one, but cannot read one back.
 */
class KeyVault {
  constructor(dir) {
    this.file = path.join(dir, 'keys.enc')
    this.cache = null
  }

  available() {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  _load() {
    if (this.cache) return this.cache
    try {
      const buf = fs.readFileSync(this.file)
      const json = safeStorage.decryptString(buf)
      this.cache = JSON.parse(json)
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[keys] could not decrypt key store', err)
      this.cache = {}
    }
    return this.cache
  }

  _save() {
    if (!this.available()) throw new Error('OS keychain unavailable; refusing to store keys in plaintext.')
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const buf = safeStorage.encryptString(JSON.stringify(this.cache || {}))
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, buf)
    fs.renameSync(tmp, this.file)
  }

  /**
   * Resolution order: stored key, then the provider's conventional env var.
   * The env fallback means an existing shell setup works with zero config.
   */
  get(providerId, envVar) {
    const stored = this._load()[providerId]
    if (stored) return stored
    if (envVar && process.env[envVar]) return process.env[envVar]
    return null
  }

  has(providerId, envVar) {
    return Boolean(this.get(providerId, envVar))
  }

  set(providerId, value) {
    this._load()
    if (value) this.cache[providerId] = value
    else delete this.cache[providerId]
    this._save()
  }

  /** Which providers are configured, and from where — no secret values. */
  status(providers) {
    const stored = this._load()
    const out = {}
    for (const p of Object.values(providers)) {
      if (p.id === 'cli') {
        out[p.id] = { configured: true, source: 'cli' }
        continue
      }
      if (stored[p.id]) out[p.id] = { configured: true, source: 'keychain' }
      else if (p.keyEnv && process.env[p.keyEnv]) out[p.id] = { configured: true, source: 'env' }
      else out[p.id] = { configured: false, source: null }
    }
    return out
  }
}

module.exports = { KeyVault }
