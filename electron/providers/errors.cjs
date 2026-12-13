'use strict'

/**
 * Error classification drives failover. Getting this wrong in either
 * direction is costly:
 *
 *  - Treating a malformed request (400) as failover-worthy burns every model
 *    in the chain on a request that cannot succeed anywhere, and buries the
 *    real error behind "all providers failed".
 *  - Treating a 429 as fatal defeats the whole point of the app.
 *
 * So: only fail over on conditions that are about *this provider right now*.
 */

const KIND = {
  EXHAUSTED: 'exhausted', // rate limited / out of quota / billing — try next, cool down
  OVERLOADED: 'overloaded', // transient server-side — try next, brief cooldown
  AUTH: 'auth', // bad or missing credentials — try next, flag config
  REFUSAL: 'refusal', // model declined the request — another model may not
  FATAL: 'fatal', // our request is wrong — do not fail over
  ABORTED: 'aborted', // user cancelled
  UNKNOWN: 'unknown', // treated as overloaded, but reported honestly
}

const FAILOVER_KINDS = new Set([KIND.EXHAUSTED, KIND.OVERLOADED, KIND.AUTH, KIND.REFUSAL, KIND.UNKNOWN])

/** Default cooldown per kind, in ms, when the provider gives us no hint. */
const COOLDOWN_MS = {
  [KIND.EXHAUSTED]: 5 * 60_000,
  [KIND.OVERLOADED]: 30_000,
  [KIND.AUTH]: 0, // no point cooling down; it won't fix itself
  [KIND.REFUSAL]: 0, // request-specific, not provider-specific
  [KIND.UNKNOWN]: 30_000,
}

class ProviderError extends Error {
  constructor(kind, message, opts = {}) {
    super(message)
    this.name = 'ProviderError'
    this.kind = kind
    this.status = opts.status ?? null
    this.retryAfterMs = opts.retryAfterMs ?? null
    this.cause = opts.cause ?? null
  }

  get canFailover() {
    return FAILOVER_KINDS.has(this.kind)
  }

  get cooldownMs() {
    if (this.retryAfterMs != null) return this.retryAfterMs
    return COOLDOWN_MS[this.kind] ?? 0
  }
}

function retryAfterFrom(err) {
  const headers = err?.headers || err?.response?.headers
  if (!headers) return null
  const raw = typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after']
  if (!raw) return null
  const secs = Number(raw)
  if (Number.isFinite(secs)) return Math.max(0, secs) * 1000
  const when = Date.parse(raw) // Retry-After may be an HTTP date
  if (!Number.isNaN(when)) return Math.max(0, when - Date.now())
  return null
}

/**
 * Map an arbitrary SDK/network error onto a kind. Status code first (it is
 * the reliable signal), then message sniffing only as a fallback for
 * transports that don't surface a status.
 */
function classify(err) {
  if (err instanceof ProviderError) return err

  if (err?.name === 'AbortError' || err?.message === 'aborted') {
    return new ProviderError(KIND.ABORTED, 'Cancelled.', { cause: err })
  }

  const status = err?.status ?? err?.statusCode ?? err?.response?.status ?? null
  const retryAfterMs = retryAfterFrom(err)
  const msg = String(err?.message || err || 'Unknown error')

  if (status === 429) {
    return new ProviderError(KIND.EXHAUSTED, `Rate limited or out of quota. ${msg}`, { status, retryAfterMs, cause: err })
  }
  if (status === 402) {
    return new ProviderError(KIND.EXHAUSTED, `Billing/credit problem. ${msg}`, { status, cause: err })
  }
  if (status === 401 || status === 403) {
    return new ProviderError(KIND.AUTH, `Credentials rejected. ${msg}`, { status, cause: err })
  }
  if (status === 404) {
    // Usually a model id this account cannot see. Not worth retrying here,
    // but another provider in the chain is a perfectly good next step.
    return new ProviderError(KIND.UNKNOWN, `Model or endpoint not found. ${msg}`, { status, cause: err })
  }
  if (status === 400 || status === 413 || status === 422) {
    return new ProviderError(KIND.FATAL, `Request rejected: ${msg}`, { status, cause: err })
  }
  if (status === 529 || (typeof status === 'number' && status >= 500)) {
    return new ProviderError(KIND.OVERLOADED, `Provider unavailable (${status}). ${msg}`, { status, retryAfterMs, cause: err })
  }

  // No status: network-layer failures.
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up/i.test(msg)) {
    return new ProviderError(KIND.OVERLOADED, `Network error: ${msg}`, { cause: err })
  }
  if (/quota|insufficient[_ ]?quota|exceeded your current/i.test(msg)) {
    return new ProviderError(KIND.EXHAUSTED, msg, { cause: err })
  }

  return new ProviderError(KIND.UNKNOWN, msg, { status, cause: err })
}

module.exports = { KIND, ProviderError, classify }
