'use strict'

/**
 * Model catalog.
 *
 * `caps` is load-bearing, not documentation. Several current Claude models
 * REJECT `temperature` / `top_p` / `top_k` with a 400 rather than ignoring
 * them, so the drivers consult `caps.sampling` before attaching sampling
 * params. A single shared request shape across providers would 400 on Opus 5.
 *
 * `price` is USD per 1,000,000 tokens. Anthropic figures are first-party API
 * rates as of 2026-06; OpenAI/Google/Copilot are left null on purpose — this
 * app will not invent a rate and quote you a fabricated dollar figure. Set
 * them in Settings -> Rates (persisted to pricing.json) and the cost meters
 * light up. Until then those providers meter tokens only.
 */

/** @typedef {'anthropic'|'openai'|'google'|'oaicompat'|'cli'} ProviderId */

const PROVIDERS = {
  anthropic: { id: 'anthropic', label: 'Claude', keyEnv: 'ANTHROPIC_API_KEY' },
  openai: { id: 'openai', label: 'ChatGPT', keyEnv: 'OPENAI_API_KEY' },
  google: { id: 'google', label: 'Gemini', keyEnv: 'GEMINI_API_KEY' },
  oaicompat: { id: 'oaicompat', label: 'Copilot / OpenAI-compatible', keyEnv: 'OAICOMPAT_API_KEY' },
  cli: { id: 'cli', label: 'Local CLI', keyEnv: null },
}

const MODELS = [
  // ---- Anthropic -------------------------------------------------------
  // sampling:false => do NOT send temperature/top_p/top_k (400 on these).
  // thinking:'adaptive' => supports thinking:{type:'adaptive'}; budget_tokens
  // is removed on these models and also 400s.
  {
    id: 'claude-opus-5', provider: 'anthropic', label: 'Claude Opus 5',
    context: 1_000_000, maxOut: 128_000, price: { in: 5, out: 25 },
    caps: { sampling: false, thinking: 'adaptive', effort: true, thinkingOnByDefault: true },
  },
  {
    id: 'claude-fable-5', provider: 'anthropic', label: 'Claude Fable 5',
    context: 1_000_000, maxOut: 128_000, price: { in: 10, out: 50 },
    // Thinking is always on; sending any `thinking` config other than
    // adaptive is a 400, so the driver omits the field entirely.
    caps: { sampling: false, thinking: 'always', effort: true, thinkingOnByDefault: true },
  },
  {
    id: 'claude-opus-4-8', provider: 'anthropic', label: 'Claude Opus 4.8',
    context: 1_000_000, maxOut: 128_000, price: { in: 5, out: 25 },
    caps: { sampling: false, thinking: 'adaptive', effort: true, thinkingOnByDefault: false },
  },
  {
    id: 'claude-sonnet-5', provider: 'anthropic', label: 'Claude Sonnet 5',
    context: 1_000_000, maxOut: 128_000, price: { in: 3, out: 15 },
    caps: { sampling: false, thinking: 'adaptive', effort: true, thinkingOnByDefault: true },
  },
  {
    id: 'claude-sonnet-4-6', provider: 'anthropic', label: 'Claude Sonnet 4.6',
    context: 1_000_000, maxOut: 128_000, price: { in: 3, out: 15 },
    caps: { sampling: true, thinking: 'adaptive', effort: true, thinkingOnByDefault: false },
  },
  {
    id: 'claude-haiku-4-5', provider: 'anthropic', label: 'Claude Haiku 4.5',
    context: 200_000, maxOut: 64_000, price: { in: 1, out: 5 },
    caps: { sampling: true, thinking: 'budget', effort: false, thinkingOnByDefault: false },
  },

  // ---- OpenAI ----------------------------------------------------------
  // Model ids are editable in Settings; these are the defaults the app ships
  // with. Rates are null until you set them.
  {
    id: 'gpt-5.2', provider: 'openai', label: 'GPT-5.2',
    context: 400_000, maxOut: 128_000, price: null,
    caps: { sampling: true, thinking: null, effort: true },
  },
  {
    id: 'gpt-5.2-mini', provider: 'openai', label: 'GPT-5.2 mini',
    context: 400_000, maxOut: 128_000, price: null,
    caps: { sampling: true, thinking: null, effort: true },
  },
  {
    id: 'gpt-4.1', provider: 'openai', label: 'GPT-4.1',
    context: 1_000_000, maxOut: 32_768, price: null,
    caps: { sampling: true, thinking: null, effort: false },
  },

  // ---- Google ----------------------------------------------------------
  {
    id: 'gemini-3.8-pro', provider: 'google', label: 'Gemini 3.8 Pro',
    context: 1_000_000, maxOut: 65_536, price: null,
    caps: { sampling: true, thinking: 'budget', effort: false },
  },
  {
    id: 'gemini-3.8-flash', provider: 'google', label: 'Gemini 3.8 Flash',
    context: 1_000_000, maxOut: 65_536, price: null,
    caps: { sampling: true, thinking: 'budget', effort: false },
  },

  // ---- GitHub Copilot via its OpenAI-compatible endpoint ---------------
  // There is no officially documented public chat API for third-party apps.
  // Two supported routes: point this at an OpenAI-compatible base URL you
  // are entitled to use, or drive the `copilot` CLI through the cli provider.
  {
    id: 'copilot-chat', provider: 'oaicompat', label: 'Copilot (OpenAI-compatible)',
    context: 128_000, maxOut: 16_384, price: null,
    caps: { sampling: true, thinking: null, effort: false },
  },

  // ---- Local CLIs (use your existing subscription, no API key) ---------
  {
    id: 'cli:claude', provider: 'cli', label: 'claude (CLI)',
    context: null, maxOut: null, price: null,
    caps: { sampling: false, thinking: null, effort: false },
  },
  {
    id: 'cli:codex', provider: 'cli', label: 'codex (CLI)',
    context: null, maxOut: null, price: null,
    caps: { sampling: false, thinking: null, effort: false },
  },
  {
    id: 'cli:gemini', provider: 'cli', label: 'gemini (CLI)',
    context: null, maxOut: null, price: null,
    caps: { sampling: false, thinking: null, effort: false },
  },
  {
    id: 'cli:copilot', provider: 'cli', label: 'copilot (CLI)',
    context: null, maxOut: null, price: null,
    caps: { sampling: false, thinking: null, effort: false },
  },
]

const byId = new Map(MODELS.map((m) => [m.id, m]))

function getModel(id) {
  return byId.get(id) || null
}

/** Merge user-supplied rates (pricing.json) over the shipped defaults. */
function withRates(overrides) {
  return MODELS.map((m) => {
    const o = overrides && overrides[m.id]
    if (!o) return m
    const price =
      typeof o.in === 'number' && typeof o.out === 'number' ? { in: o.in, out: o.out } : m.price
    return { ...m, price }
  })
}

/**
 * Cost in USD, or null when the rate is unknown. Returning null rather than 0
 * matters: 0 renders as "free" and quietly understates spend.
 */
function costOf(model, usage) {
  if (!model || !model.price) return null
  const inTok = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0)
  const outTok = usage.output || 0
  return (inTok / 1e6) * model.price.in + (outTok / 1e6) * model.price.out
}

module.exports = { PROVIDERS, MODELS, getModel, withRates, costOf }
