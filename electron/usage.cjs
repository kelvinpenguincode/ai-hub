'use strict'

const { getModel, costOf } = require('./catalog.cjs')

/** Local month key, so "this month" matches the user's calendar. */
function monthKey(ts = Date.now()) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function dayKey(ts = Date.now()) {
  const d = new Date(ts)
  return `${monthKey(ts)}-${String(d.getDate()).padStart(2, '0')}`
}

class UsageLedger {
  constructor(store, rates) {
    this.store = store
    this.rates = rates // modelId -> {in,out}
  }

  setRates(rates) {
    this.rates = rates || {}
  }

  _priced(modelId) {
    const base = getModel(modelId)
    if (!base) return null
    const o = this.rates[modelId]
    if (o && typeof o.in === 'number' && typeof o.out === 'number') {
      return { ...base, price: { in: o.in, out: o.out } }
    }
    return base
  }

  /**
   * `reportedCostUsd` wins over the rate table when a provider prices the
   * turn itself (the Claude CLI does, against the real account). That is
   * strictly better than multiplying tokens by a rate we would have to guess.
   */
  record({ provider, modelId, usage, conversationId, metered = true, reportedCostUsd = null }) {
    const model = this._priced(modelId)
    const cost =
      typeof reportedCostUsd === 'number' ? reportedCostUsd : metered ? costOf(model, usage) : null
    const rec = {
      ts: Date.now(),
      provider,
      modelId,
      conversationId: conversationId || null,
      input: usage.input || 0,
      output: usage.output || 0,
      cacheRead: usage.cacheRead || 0,
      cacheWrite: usage.cacheWrite || 0,
      // null means "we do not know the rate", which the UI renders as "—"
      // rather than "$0.00". Those are very different claims.
      costUsd: cost,
      metered,
    }
    this.store.mutate((d) => {
      d.records.push(rec)
      // Keep the file bounded; 20k records is months of normal use.
      if (d.records.length > 20_000) d.records.splice(0, d.records.length - 20_000)
    })
    return rec
  }

  /** Month-to-date totals per provider — what the budget gate reads. */
  monthToDate(month = monthKey()) {
    const out = {}
    for (const r of this.store.get().records) {
      if (monthKey(r.ts) !== month) continue
      const slot = (out[r.provider] ||= { tokens: 0, costUsd: 0, costKnown: true, calls: 0 })
      slot.tokens += r.input + r.output + r.cacheRead + r.cacheWrite
      slot.calls += 1
      if (r.costUsd == null) slot.costKnown = false
      else slot.costUsd += r.costUsd
    }
    return out
  }

  /** Per-model rollup for the usage panel. */
  summary({ since } = {}) {
    const cutoff = since ?? 0
    const perModel = new Map()
    const perDay = new Map()
    let tokens = 0
    let costUsd = 0
    let costKnown = true

    for (const r of this.store.get().records) {
      if (r.ts < cutoff) continue
      const t = r.input + r.output + r.cacheRead + r.cacheWrite
      tokens += t
      if (r.costUsd == null) costKnown = false
      else costUsd += r.costUsd

      const m = perModel.get(r.modelId) || {
        modelId: r.modelId,
        provider: r.provider,
        label: getModel(r.modelId)?.label || r.modelId,
        input: 0,
        output: 0,
        cacheRead: 0,
        calls: 0,
        costUsd: 0,
        costKnown: true,
      }
      m.input += r.input
      m.output += r.output
      m.cacheRead += r.cacheRead
      m.calls += 1
      if (r.costUsd == null) m.costKnown = false
      else m.costUsd += r.costUsd
      perModel.set(r.modelId, m)

      const dk = dayKey(r.ts)
      perDay.set(dk, (perDay.get(dk) || 0) + t)
    }

    return {
      totals: { tokens, costUsd, costKnown },
      models: [...perModel.values()].sort((a, b) => b.input + b.output - (a.input + a.output)),
      daily: [...perDay.entries()].sort().map(([day, t]) => ({ day, tokens: t })),
    }
  }
}

module.exports = { UsageLedger, monthKey, dayKey }
