'use strict'

const { PROVIDERS, getModel } = require('./catalog.cjs')
const { KIND, ProviderError } = require('./providers/errors.cjs')

const DEFAULT_DRIVERS = {
  anthropic: require('./providers/anthropic.cjs'),
  openai: require('./providers/openai.cjs'),
  google: require('./providers/google.cjs'),
  oaicompat: require('./providers/openai.cjs'), // same wire format, different base URL
  cli: require('./providers/cli.cjs'),
}

/**
 * Picks a model for each turn and moves down the chain when one is
 * unavailable.
 *
 * The important rule, and the one that is easy to get wrong: **we only fail
 * over before any text has been emitted.** Once tokens from model A are on
 * screen, silently continuing from model B splices two different responses
 * together mid-sentence and the user has no way to tell. After first output,
 * a failure is reported with whatever partial arrived, and the user decides
 * whether to retry.
 */
class Router {
  constructor({ keys, stores, usage, drivers }) {
    this.keys = keys
    this.stores = stores
    this.usage = usage
    // Injectable so the routing rules can be tested without live providers.
    this.drivers = drivers || DEFAULT_DRIVERS
    /** @type {Map<string, {until:number, reason:string}>} modelId -> cooldown */
    this.cooldowns = new Map()
    /** @type {Map<string, {status:string|null, resetsAt:number|null, window:string|null}>} */
    this.rateLimits = new Map()
    /**
     * Models whose credentials were rejected. Unlike a rate limit this will
     * not fix itself with time, so a cooldown is the wrong tool: without a
     * sticky flag a signed-out CLI reports "ready", gets tried on every turn,
     * and fails every time. Cleared by a successful turn.
     * @type {Map<string, string>} modelId -> reason
     */
    this.authNeeded = new Map()
  }

  /** Last known subscription-window state for a model, if it reports one. */
  rateLimitFor(modelId) {
    return this.rateLimits.get(modelId) || null
  }

  _settings() {
    return this.stores.settings.get()
  }

  cooldownFor(modelId) {
    const c = this.cooldowns.get(modelId)
    if (!c) return null
    if (c.until <= Date.now()) {
      this.cooldowns.delete(modelId)
      return null
    }
    return c
  }

  clearCooldown(modelId) {
    this.cooldowns.delete(modelId)
  }

  /** Called when the user says they've fixed the credentials. */
  clearAuthNeeded(modelId) {
    if (modelId) this.authNeeded.delete(modelId)
    else this.authNeeded.clear()
  }

  authProblem(modelId) {
    return this.authNeeded.get(modelId) || null
  }

  _apiKeyFor(providerId) {
    const p = PROVIDERS[providerId]
    if (!p) return null
    return this.keys.get(providerId, p.keyEnv)
  }

  /**
   * Is this provider over the budget the user set for it? This is what
   * "when one runs out, switch to the next" means for metered API keys:
   * providers rarely tell you that you are *about* to run out, so the app
   * enforces the ceiling you declare.
   */
  budgetState(providerId) {
    const budget = this._settings().budgets?.[providerId]
    if (!budget) return { exceeded: false }
    const mtd = this.usage.monthToDate()[providerId]
    if (!mtd) return { exceeded: false, spentUsd: 0, tokens: 0 }
    if (typeof budget.monthlyUsd === 'number' && mtd.costKnown && mtd.costUsd >= budget.monthlyUsd) {
      return { exceeded: true, reason: `monthly budget $${budget.monthlyUsd} reached`, spentUsd: mtd.costUsd }
    }
    if (typeof budget.monthlyTokens === 'number' && mtd.tokens >= budget.monthlyTokens) {
      return { exceeded: true, reason: `monthly token cap reached`, tokens: mtd.tokens }
    }
    return { exceeded: false, spentUsd: mtd.costUsd, tokens: mtd.tokens }
  }

  /** Why a chain entry would be skipped right now, or null if it is usable. */
  blockedReason(modelId) {
    const model = getModel(modelId)
    if (!model) return 'unknown model'

    if (model.provider === 'oaicompat' && !this._settings().oaicompat?.baseURL) {
      return 'no base URL configured'
    }
    if (model.provider !== 'cli' && !this._apiKeyFor(model.provider)) {
      return 'no API key'
    }
    if (this.authNeeded.has(modelId)) return 'needs sign-in'
    const cd = this.cooldownFor(modelId)
    if (cd) {
      const secs = Math.ceil((cd.until - Date.now()) / 1000)
      return `cooling down ${secs}s (${cd.reason})`
    }
    const b = this.budgetState(model.provider)
    if (b.exceeded) return b.reason
    return null
  }

  /** Snapshot for the UI's status rail. */
  availability(chain) {
    return (chain || []).map((modelId) => {
      const model = getModel(modelId)
      return {
        modelId,
        label: model?.label || modelId,
        provider: model?.provider || null,
        blocked: this.blockedReason(modelId),
        rateLimit: this.rateLimitFor(modelId),
        authProblem: this.authProblem(modelId),
      }
    })
  }

  /**
   * Run one turn against `chain`, in order.
   * Callbacks: onDelta(text), onReason(text), onNote(str), onAttempt(info).
   */
  async run({
    chain,
    messages,
    system,
    params = {},
    workspace,
    conversationId,
    signal,
    onDelta,
    onReason,
    onNote,
    onAttempt,
    onTool,
  }) {
    const settings = this._settings()
    const order = settings.failoverEnabled ? chain : chain.slice(0, 1)
    if (!order?.length) throw new ProviderError(KIND.FATAL, 'No model selected for this agent.')

    const attempts = []
    let emittedAny = false

    for (let i = 0; i < order.length; i++) {
      const modelId = order[i]
      const model = getModel(modelId)

      const blocked = this.blockedReason(modelId)
      if (blocked) {
        attempts.push({ modelId, label: model?.label || modelId, outcome: 'skipped', detail: blocked })
        onAttempt?.({ modelId, label: model?.label || modelId, status: 'skipped', detail: blocked })
        continue
      }

      const driver = this.drivers[model.provider]
      if (!driver) {
        attempts.push({ modelId, label: model.label, outcome: 'skipped', detail: 'no driver' })
        continue
      }

      onAttempt?.({ modelId, label: model.label, provider: model.provider, status: 'start', isFallback: i > 0 })

      // Track emission per attempt so the no-splice rule above can be enforced.
      let emittedThisAttempt = false
      const wrappedDelta = (text) => {
        if (!text) return
        emittedThisAttempt = true
        emittedAny = true
        onDelta(text)
      }

      try {
        const res = await driver.run({
          model,
          modelId,
          messages,
          system,
          params,
          settings,
          workspace,
          apiKey: this._apiKeyFor(model.provider),
          baseURL: model.provider === 'oaicompat' ? settings.oaicompat.baseURL : undefined,
          signal,
          onDelta: wrappedDelta,
          onReason,
          onNote,
          onTool,
        })

        // A clean run means whatever cooldown or sign-in problem we recorded
        // was stale.
        this.clearCooldown(modelId)
        this.authNeeded.delete(modelId)

        const rec = this.usage.record({
          provider: model.provider,
          modelId,
          usage: res.usage,
          conversationId,
          metered: res.metered !== false,
          reportedCostUsd: typeof res.costUsd === 'number' ? res.costUsd : null,
        })

        // Some CLIs report how much of the subscription window is left even
        // on a successful turn; surface it so the rail can show a countdown
        // before the limit is actually hit.
        if (res.rateLimit) this.rateLimits.set(modelId, res.rateLimit)

        attempts.push({ modelId, label: model.label, outcome: 'ok' })
        onAttempt?.({ modelId, label: model.label, status: 'ok' })

        return {
          modelId,
          label: model.label,
          provider: model.provider,
          usage: res.usage,
          costUsd: rec.costUsd,
          stopReason: res.stopReason,
          attempts,
          switched: i > 0,
        }
      } catch (err) {
        const pe = err instanceof ProviderError ? err : new ProviderError(KIND.UNKNOWN, String(err?.message || err))

        if (pe.kind === KIND.ABORTED) throw pe

        if (pe.kind === KIND.AUTH) this.authNeeded.set(modelId, pe.message)
        if (pe.cooldownMs > 0) {
          this.cooldowns.set(modelId, { until: Date.now() + pe.cooldownMs, reason: pe.kind })
        }

        attempts.push({ modelId, label: model.label, outcome: 'failed', kind: pe.kind, detail: pe.message })
        onAttempt?.({ modelId, label: model.label, status: 'failed', kind: pe.kind, detail: pe.message })

        // Do not splice a second model onto a response already in progress.
        if (emittedThisAttempt) {
          pe.partial = true
          pe.attempts = attempts
          throw pe
        }

        if (!pe.canFailover) {
          pe.attempts = attempts
          throw pe
        }

        const next = order[i + 1]
        if (next) {
          onNote?.(`${model.label} unavailable (${pe.kind}) → trying ${getModel(next)?.label || next}`)
        }
        // else: loop ends and we report the aggregate below.
      }
    }

    const err = new ProviderError(
      KIND.EXHAUSTED,
      emittedAny
        ? 'Every model in the chain failed after partial output.'
        : `No model in this chain could handle the request.\n${attempts
            .map((a) => `  • ${a.label}: ${a.outcome}${a.detail ? ` — ${a.detail}` : ''}`)
            .join('\n')}`,
    )
    err.attempts = attempts
    throw err
  }
}

module.exports = { Router }
