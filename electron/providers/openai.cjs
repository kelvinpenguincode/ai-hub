'use strict'

const { KIND, ProviderError, classify } = require('./errors.cjs')

let OpenAI = null
async function sdk() {
  if (!OpenAI) ({ default: OpenAI } = await import('openai'))
  return OpenAI
}

/**
 * Chat Completions driver. Also serves any OpenAI-compatible endpoint
 * (`baseURL` override) — which is how GitHub Copilot is wired up, since
 * there is no officially documented public Copilot chat API for third-party
 * apps. See README for the two supported Copilot routes.
 */

function buildBody({ model, modelId, messages, system, params }) {
  const body = {
    model: modelId,
    stream: true,
    // Without this the stream carries no token counts at all and the usage
    // meters would be permanently empty for this provider.
    stream_options: { include_usage: true },
    messages: system
      ? [{ role: 'system', content: system }, ...messages]
      : messages.map((m) => ({ role: m.role, content: m.content })),
  }
  if (params.maxTokens) body.max_completion_tokens = Math.min(params.maxTokens, model.maxOut || params.maxTokens)
  if (model.caps.sampling && typeof params.temperature === 'number') body.temperature = params.temperature
  if (model.caps.effort && params.effort) body.reasoning_effort = params.effort
  return body
}

/**
 * Reasoning-family models reject sampling and effort params that chat models
 * accept, and the exact set moves over time. Rather than hard-coding a model
 * list that silently rots, strip the parameter the API actually complained
 * about and retry once. A 400 naming a specific param is recoverable; any
 * other 400 is a real bug in our request and must surface.
 */
function stripRejectedParam(body, err) {
  const msg = String(err?.message || '')
  const param = err?.error?.param || err?.param
  const candidates = ['temperature', 'reasoning_effort', 'max_completion_tokens', 'stream_options']
  const hit = candidates.find((p) => p === param || new RegExp(`\\b${p}\\b`, 'i').test(msg))
  if (!hit || !(hit in body)) return null
  const next = { ...body }
  delete next[hit]
  return { body: next, removed: hit }
}

async function run(ctx) {
  const { apiKey, baseURL, signal, onDelta, onReason, onNote } = ctx
  if (!apiKey && !baseURL) throw new ProviderError(KIND.AUTH, 'No OpenAI API key configured.')

  const SDK = await sdk()
  const client = new SDK({
    apiKey: apiKey || 'unused',
    ...(baseURL ? { baseURL } : {}),
    maxRetries: 0,
  })

  let body = buildBody(ctx)

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const stream = await client.chat.completions.create(body, { signal })
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      let stopReason = null

      for await (const chunk of stream) {
        if (chunk.usage) {
          usage.input = chunk.usage.prompt_tokens || 0
          usage.output = chunk.usage.completion_tokens || 0
          usage.cacheRead = chunk.usage.prompt_tokens_details?.cached_tokens || 0
        }
        const choice = chunk.choices?.[0]
        if (!choice) continue
        if (choice.finish_reason) stopReason = choice.finish_reason
        const delta = choice.delta
        if (!delta) continue
        // Some compatible endpoints surface chain-of-thought separately.
        if (delta.reasoning_content && onReason) onReason(delta.reasoning_content)
        if (delta.content) onDelta(delta.content)
      }

      return { usage, stopReason }
    } catch (err) {
      const pe = classify(err)
      if (pe.kind === KIND.FATAL) {
        const retry = stripRejectedParam(body, err)
        if (retry) {
          body = retry.body
          onNote?.(`${ctx.model.label} rejected "${retry.removed}" — retrying without it.`)
          continue
        }
      }
      throw pe
    }
  }
  throw new ProviderError(KIND.FATAL, 'Request rejected after removing unsupported parameters.')
}

module.exports = { run, buildBody }
