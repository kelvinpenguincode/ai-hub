'use strict'

const { KIND, ProviderError, classify } = require('./errors.cjs')

let Anthropic = null
async function sdk() {
  // Dynamic import so the main process stays CommonJS while still loading
  // packages that may ship ESM-only builds.
  if (!Anthropic) ({ default: Anthropic } = await import('@anthropic-ai/sdk'))
  return Anthropic
}

/**
 * Builds the request body with per-model capability gating.
 *
 * This is the part that cannot be shared with the other providers: on Opus 5,
 * Sonnet 5, Opus 4.8 and Fable 5, `temperature` is *rejected with a 400*, not
 * ignored. Likewise `thinking.budget_tokens` is removed on those models, and
 * `thinking:{type:'disabled'}` is only accepted at effort `high` or lower.
 */
function buildBody({ model, modelId, messages, system, params, onNote }) {
  const effort = params.effort || 'high'
  const body = {
    model: modelId,
    max_tokens: Math.min(params.maxTokens || 64_000, model.maxOut || 64_000),
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  }

  if (system) body.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]

  if (model.caps.effort) body.output_config = { effort }

  // --- thinking ---------------------------------------------------------
  if (model.caps.thinking === 'always') {
    // Fable 5: thinking is always on and any explicit config is a 400.
    // Omit the field entirely.
  } else if (model.caps.thinking === 'adaptive') {
    if (params.thinking === false) {
      if (effort === 'xhigh' || effort === 'max') {
        // Disabling thinking above `high` effort is a 400. Fall back to
        // adaptive *explicitly* rather than omitting the field: omission
        // means "on" for Opus 5 but "off" for Opus 4.8, so leaving it out
        // would make identical agent settings behave differently per model.
        body.thinking = { type: 'adaptive' }
        onNote?.(
          `${model.label} cannot disable thinking at effort "${effort}" — kept thinking on. Lower effort to "high" to turn it off.`,
        )
      } else {
        body.thinking = { type: 'disabled' }
      }
    } else {
      body.thinking = { type: 'adaptive' }
      if (params.showReasoning) body.thinking.display = 'summarized'
    }
  } else if (model.caps.thinking === 'budget' && params.thinking) {
    const budget = Math.min(params.thinkingBudget || 4096, body.max_tokens - 1024)
    if (budget >= 1024) body.thinking = { type: 'enabled', budget_tokens: budget }
  }

  // --- sampling ---------------------------------------------------------
  if (model.caps.sampling && typeof params.temperature === 'number') {
    body.temperature = params.temperature
  }

  return body
}

async function run(ctx) {
  const { model, modelId, apiKey, signal, onDelta, onReason } = ctx
  if (!apiKey) throw new ProviderError(KIND.AUTH, 'No Anthropic API key configured.')

  const SDK = await sdk()
  const client = new SDK({ apiKey, maxRetries: 0 }) // the router owns retry policy
  const body = buildBody(ctx)

  let stream
  try {
    stream = client.messages.stream(body, { signal })
    for await (const event of stream) {
      if (event.type !== 'content_block_delta') continue
      if (event.delta.type === 'text_delta') onDelta(event.delta.text)
      else if (event.delta.type === 'thinking_delta' && onReason) onReason(event.delta.thinking)
    }

    const final = await stream.finalMessage()

    // A refusal arrives as HTTP 200 with stop_reason 'refusal' and empty or
    // partial content — reading content[0].text unconditionally would throw
    // here. Route it into the failover chain instead: a different model may
    // well accept the same request.
    if (final.stop_reason === 'refusal') {
      const cat = final.stop_details?.category || 'unspecified'
      throw new ProviderError(KIND.REFUSAL, `${model.label} declined this request (${cat}).`)
    }

    return {
      usage: {
        input: final.usage.input_tokens || 0,
        output: final.usage.output_tokens || 0,
        cacheRead: final.usage.cache_read_input_tokens || 0,
        cacheWrite: final.usage.cache_creation_input_tokens || 0,
      },
      stopReason: final.stop_reason,
    }
  } catch (err) {
    try {
      stream?.abort?.()
    } catch {
      /* already closed */
    }
    throw classify(err)
  }
}

module.exports = { run, buildBody }
