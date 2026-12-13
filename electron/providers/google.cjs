'use strict'

const { KIND, ProviderError, classify } = require('./errors.cjs')

let GoogleGenAI = null
async function sdk() {
  if (!GoogleGenAI) ({ GoogleGenAI } = await import('@google/genai'))
  return GoogleGenAI
}

/**
 * Gemini driver.
 *
 * Two shape differences from the other providers worth noting, because they
 * are easy to get wrong:
 *  - The system prompt is config.systemInstruction, not a message turn.
 *  - Roles are 'user' and 'model' (not 'assistant'), and content is parts[].
 */
function toContents(messages) {
  return messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }))
}

async function run(ctx) {
  const { model, modelId, messages, system, params, apiKey, signal, onDelta } = ctx
  if (!apiKey) throw new ProviderError(KIND.AUTH, 'No Gemini API key configured.')

  const SDK = await sdk()
  const ai = new SDK({ apiKey })

  const config = {}
  if (system) config.systemInstruction = system
  if (params.maxTokens) config.maxOutputTokens = Math.min(params.maxTokens, model.maxOut || params.maxTokens)
  if (model.caps.sampling && typeof params.temperature === 'number') config.temperature = params.temperature
  if (signal) config.abortSignal = signal

  try {
    const stream = await ai.models.generateContentStream({
      model: modelId,
      contents: toContents(messages),
      config,
    })

    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    let stopReason = null

    for await (const chunk of stream) {
      if (signal?.aborted) throw new ProviderError(KIND.ABORTED, 'Cancelled.')
      const text = chunk.text
      if (text) onDelta(text)
      const finish = chunk.candidates?.[0]?.finishReason
      if (finish) stopReason = finish
      // usageMetadata is cumulative and present on later chunks; keep the
      // most recent non-empty reading rather than summing.
      const u = chunk.usageMetadata
      if (u) {
        usage.input = u.promptTokenCount || 0
        usage.output = (u.responseTokenCount || 0) + (u.thoughtsTokenCount || 0)
        usage.cacheRead = u.cachedContentTokenCount || 0
      }
    }

    if (stopReason && !['STOP', 'MAX_TOKENS'].includes(stopReason)) {
      // SAFETY / RECITATION / PROHIBITED_CONTENT — another model may accept.
      throw new ProviderError(KIND.REFUSAL, `${model.label} stopped early (${stopReason}).`)
    }

    return { usage, stopReason }
  } catch (err) {
    throw classify(err)
  }
}

module.exports = { run }
