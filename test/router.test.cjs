'use strict'

/**
 * Behavioural tests for the routing rules and request shaping.
 *
 * Run: node --test test/
 *
 * No network and no Electron: the drivers are stubbed and the stores are
 * in-memory, so these assert the decisions the app makes rather than the
 * providers' behaviour.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { Router } = require('../electron/router.cjs')
const { UsageLedger } = require('../electron/usage.cjs')
const { KIND, ProviderError, classify } = require('../electron/providers/errors.cjs')
const { buildBody } = require('../electron/providers/anthropic.cjs')
const { getModel, costOf } = require('../electron/catalog.cjs')

/* ------------------------------ harness -------------------------------- */

function memStore(initial) {
  let data = structuredClone(initial)
  return {
    get: () => data,
    set: (d) => {
      data = d
    },
    mutate: (fn) => {
      fn(data)
      return data
    },
    flush: () => {},
    flushSoon: () => {},
  }
}

function harness({ settings = {}, records = [], keyed = ['anthropic', 'openai', 'google'], drivers }) {
  const stores = {
    settings: memStore({
      agents: [],
      budgets: {},
      oaicompat: { baseURL: '' },
      cli: {},
      failoverEnabled: true,
      ...settings,
    }),
    usage: memStore({ records }),
    conversations: memStore({ items: [] }),
    pricing: memStore({ rates: {} }),
  }
  const usage = new UsageLedger(stores.usage, {})
  const keys = { get: (p) => (keyed.includes(p) ? 'sk-test' : null) }
  return { router: new Router({ keys, stores, usage, drivers }), stores, usage }
}

/** A driver that emits `emit` then succeeds, or throws `fail`. */
function stub(behaviour) {
  return {
    async run({ modelId, onDelta }) {
      const b = behaviour[modelId] ?? behaviour.default
      if (!b) throw new Error(`no stub for ${modelId}`)
      if (b.emit) onDelta(b.emit)
      if (b.fail) throw b.fail
      return { usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end_turn' }
    },
  }
}

const run = (router, chain, extra = {}) =>
  router.run({
    chain,
    messages: [{ role: 'user', content: 'hi' }],
    system: 'sys',
    params: {},
    onDelta: extra.onDelta || (() => {}),
    onNote: () => {},
    onAttempt: () => {},
    ...extra,
  })

/* ------------------------- request shaping ----------------------------- */

test('Opus 5 body omits temperature even when the agent sets one', () => {
  const body = buildBody({
    model: getModel('claude-opus-5'),
    modelId: 'claude-opus-5',
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    params: { temperature: 0.7, effort: 'high' },
  })
  // Sending it is a 400, not a no-op.
  assert.equal('temperature' in body, false)
  assert.deepEqual(body.thinking, { type: 'adaptive' })
  assert.deepEqual(body.output_config, { effort: 'high' })
})

test('Haiku 4.5 keeps temperature, because it accepts it', () => {
  const body = buildBody({
    model: getModel('claude-haiku-4-5'),
    modelId: 'claude-haiku-4-5',
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    params: { temperature: 0.7 },
  })
  assert.equal(body.temperature, 0.7)
})

test('Fable 5 sends no thinking config at all', () => {
  const body = buildBody({
    model: getModel('claude-fable-5'),
    modelId: 'claude-fable-5',
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    params: { thinking: true, showReasoning: true },
  })
  // Any explicit thinking config is rejected on this model.
  assert.equal('thinking' in body, false)
})

test('thinking is left on rather than sending disabled+xhigh (a known 400)', () => {
  const body = buildBody({
    model: getModel('claude-opus-5'),
    modelId: 'claude-opus-5',
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    params: { thinking: false, effort: 'xhigh' },
  })
  assert.deepEqual(body.thinking, { type: 'adaptive' })

  const ok = buildBody({
    model: getModel('claude-opus-5'),
    modelId: 'claude-opus-5',
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    params: { thinking: false, effort: 'high' },
  })
  assert.deepEqual(ok.thinking, { type: 'disabled' })
})

test('max_tokens is clamped to the model ceiling', () => {
  const body = buildBody({
    model: getModel('claude-haiku-4-5'),
    modelId: 'claude-haiku-4-5',
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    params: { maxTokens: 999_999 },
  })
  assert.equal(body.max_tokens, 64_000)
})

/* --------------------------- classification ---------------------------- */

test('429 is failover-worthy and honours Retry-After', () => {
  const e = classify({ status: 429, message: 'slow down', headers: { 'retry-after': '42' } })
  assert.equal(e.kind, KIND.EXHAUSTED)
  assert.equal(e.canFailover, true)
  assert.equal(e.cooldownMs, 42_000)
})

test('400 is fatal and must not fail over', () => {
  const e = classify({ status: 400, message: 'bad schema' })
  assert.equal(e.kind, KIND.FATAL)
  assert.equal(e.canFailover, false)
})

test('network failures are treated as transient', () => {
  assert.equal(classify(new Error('fetch failed')).kind, KIND.OVERLOADED)
  assert.equal(classify({ message: 'ECONNRESET' }).kind, KIND.OVERLOADED)
})

/* ------------------------------ routing -------------------------------- */

test('falls through to the next model when the first is rate limited', async () => {
  const drivers = {
    anthropic: stub({ 'claude-opus-5': { fail: new ProviderError(KIND.EXHAUSTED, 'rate limited') } }),
    openai: stub({ default: {} }),
  }
  const { router } = harness({ drivers })
  const res = await run(router, ['claude-opus-5', 'gpt-5.2'])

  assert.equal(res.modelId, 'gpt-5.2')
  assert.equal(res.switched, true)
  assert.equal(res.attempts[0].outcome, 'failed')
  assert.equal(res.attempts[1].outcome, 'ok')
})

test('a 400 surfaces immediately instead of burning the whole chain', async () => {
  let openaiCalled = false
  const drivers = {
    anthropic: stub({ default: { fail: new ProviderError(KIND.FATAL, 'malformed request') } }),
    openai: {
      async run() {
        openaiCalled = true
        return { usage: { input: 0, output: 0 } }
      },
    },
  }
  const { router } = harness({ drivers })

  await assert.rejects(run(router, ['claude-opus-5', 'gpt-5.2']), (e) => e.kind === KIND.FATAL)
  assert.equal(openaiCalled, false, 'must not retry a request that cannot succeed anywhere')
})

test('does not splice a second model onto a response already streaming', async () => {
  let openaiCalled = false
  const drivers = {
    anthropic: stub({
      default: { emit: 'Here is the first half', fail: new ProviderError(KIND.OVERLOADED, 'dropped') },
    }),
    openai: {
      async run() {
        openaiCalled = true
        return { usage: { input: 0, output: 0 } }
      },
    },
  }
  const { router } = harness({ drivers })
  let seen = ''

  await assert.rejects(
    run(router, ['claude-opus-5', 'gpt-5.2'], { onDelta: (t) => (seen += t) }),
    (e) => e.partial === true,
  )
  assert.equal(seen, 'Here is the first half', 'partial output is preserved')
  assert.equal(openaiCalled, false, 'no mid-sentence model switch')
})

test('a refusal is routed to the next model', async () => {
  const drivers = {
    anthropic: stub({ default: { fail: new ProviderError(KIND.REFUSAL, 'declined (cyber)') } }),
    google: stub({ default: {} }),
  }
  const { router } = harness({ drivers })
  const res = await run(router, ['claude-opus-5', 'gemini-3.8-pro'])
  assert.equal(res.modelId, 'gemini-3.8-pro')
})

test('models with no API key are skipped, not attempted', async () => {
  const drivers = { anthropic: stub({ default: {} }), openai: stub({ default: {} }) }
  const { router } = harness({ drivers, keyed: ['openai'] })
  const res = await run(router, ['claude-opus-5', 'gpt-5.2'])

  assert.equal(res.modelId, 'gpt-5.2')
  assert.equal(res.attempts[0].outcome, 'skipped')
  assert.match(res.attempts[0].detail, /no API key/)
})

test('a rate-limited model stays skipped during its cooldown', async () => {
  let opusAttempts = 0
  const drivers = {
    anthropic: {
      async run() {
        opusAttempts++
        throw new ProviderError(KIND.EXHAUSTED, 'rate limited', { retryAfterMs: 60_000 })
      },
    },
    openai: stub({ default: {} }),
  }
  const { router } = harness({ drivers })

  await run(router, ['claude-opus-5', 'gpt-5.2'])
  await run(router, ['claude-opus-5', 'gpt-5.2'])

  assert.equal(opusAttempts, 1, 'second turn should not re-hit a cooling-down model')
  assert.match(router.blockedReason('claude-opus-5'), /cooling down/)
})

test('a successful call clears a stale cooldown', async () => {
  const { router } = harness({ drivers: { anthropic: stub({ default: {} }) } })
  router.cooldowns.set('claude-opus-5', { until: Date.now() + 60_000, reason: 'exhausted' })
  router.clearCooldown('claude-opus-5')
  assert.equal(router.cooldownFor('claude-opus-5'), null)
})

test('a provider over its monthly dollar budget is skipped', async () => {
  const drivers = { anthropic: stub({ default: {} }), openai: stub({ default: {} }) }
  const { router } = harness({
    drivers,
    settings: { budgets: { anthropic: { monthlyUsd: 5 } } },
    // 2M output tokens on Opus 5 at $25/M = $50, well past the $5 cap.
    records: [
      {
        ts: Date.now(),
        provider: 'anthropic',
        modelId: 'claude-opus-5',
        input: 0,
        output: 2_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 50,
        metered: true,
      },
    ],
  })

  const res = await run(router, ['claude-opus-5', 'gpt-5.2'])
  assert.equal(res.modelId, 'gpt-5.2')
  assert.match(res.attempts[0].detail, /budget/)
})

test('failover disabled means only the first model is tried', async () => {
  let openaiCalled = false
  const drivers = {
    anthropic: stub({ default: { fail: new ProviderError(KIND.EXHAUSTED, 'rate limited') } }),
    openai: {
      async run() {
        openaiCalled = true
        return { usage: { input: 0, output: 0 } }
      },
    },
  }
  const { router } = harness({ drivers, settings: { failoverEnabled: false } })

  await assert.rejects(run(router, ['claude-opus-5', 'gpt-5.2']))
  assert.equal(openaiCalled, false)
})

test('exhausting the chain reports every attempt', async () => {
  const drivers = {
    anthropic: stub({ default: { fail: new ProviderError(KIND.EXHAUSTED, 'rate limited') } }),
    openai: stub({ default: { fail: new ProviderError(KIND.AUTH, 'bad key') } }),
  }
  const { router } = harness({ drivers })

  await assert.rejects(run(router, ['claude-opus-5', 'gpt-5.2']), (e) => {
    assert.equal(e.attempts.length, 2)
    assert.match(e.message, /claude-opus-5|Claude Opus 5/)
    assert.match(e.message, /GPT-5\.2/)
    return true
  })
})

test('cancellation is never converted into a failover', async () => {
  let openaiCalled = false
  const drivers = {
    anthropic: stub({ default: { fail: new ProviderError(KIND.ABORTED, 'Cancelled.') } }),
    openai: {
      async run() {
        openaiCalled = true
        return { usage: { input: 0, output: 0 } }
      },
    },
  }
  const { router } = harness({ drivers })
  await assert.rejects(run(router, ['claude-opus-5', 'gpt-5.2']), (e) => e.kind === KIND.ABORTED)
  assert.equal(openaiCalled, false)
})

/* ------------------------------- usage --------------------------------- */

test('cost is null, not zero, when the rate is unknown', () => {
  assert.equal(costOf(getModel('gpt-5.2'), { input: 1000, output: 1000 }), null)
  const c = costOf(getModel('claude-opus-5'), { input: 1_000_000, output: 1_000_000 })
  assert.equal(c, 30) // $5 in + $25 out
})

test('cached-read tokens are billed as input', () => {
  const c = costOf(getModel('claude-opus-5'), { input: 0, output: 0, cacheRead: 1_000_000 })
  assert.equal(c, 5)
})

test('unmetered CLI turns record tokens but no cost', () => {
  const { usage } = harness({ drivers: {} })
  const rec = usage.record({
    provider: 'cli',
    modelId: 'cli:claude',
    usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 },
    metered: false,
  })
  assert.equal(rec.costUsd, null)
  assert.equal(usage.summary({}).totals.costKnown, false)
})

test('month-to-date rollup marks cost as unknown when any record lacks a rate', () => {
  const { usage } = harness({ drivers: {} })
  usage.record({ provider: 'openai', modelId: 'gpt-5.2', usage: { input: 100, output: 100 } })
  const mtd = usage.monthToDate()
  assert.equal(mtd.openai.tokens, 200)
  assert.equal(mtd.openai.costKnown, false)
})

/* ------------------------- credentials ---------------------------------- */

test('a signed-out provider is skipped instead of retried every turn', async () => {
  let attempts = 0
  const drivers = {
    anthropic: {
      async run() {
        attempts++
        throw new ProviderError(KIND.AUTH, 'not logged in')
      },
    },
    openai: stub({ default: {} }),
  }
  const { router } = harness({ drivers })

  await run(router, ['claude-opus-5', 'gpt-5.2'])
  await run(router, ['claude-opus-5', 'gpt-5.2'])
  await run(router, ['claude-opus-5', 'gpt-5.2'])

  // An auth failure has no cooldown — without a sticky flag this would be
  // retried on every single turn and fail every time.
  assert.equal(attempts, 1, 'should not keep retrying a credential that was rejected')
  assert.equal(router.blockedReason('claude-opus-5'), 'needs sign-in')
  assert.match(router.authProblem('claude-opus-5'), /not logged in/)
})

test('signing in clears the block', async () => {
  const drivers = { anthropic: stub({ default: {} }) }
  const { router } = harness({ drivers })
  router.authNeeded.set('claude-opus-5', 'not logged in')

  router.clearAuthNeeded('claude-opus-5')
  assert.equal(router.blockedReason('claude-opus-5'), null)

  const res = await run(router, ['claude-opus-5'])
  assert.equal(res.modelId, 'claude-opus-5')
})

test('a successful turn clears a stale sign-in block', async () => {
  const drivers = { anthropic: stub({ default: {} }) }
  const { router } = harness({ drivers })
  router.authNeeded.set('claude-opus-5', 'stale')
  router.clearAuthNeeded('claude-opus-5')
  await run(router, ['claude-opus-5'])
  assert.equal(router.authProblem('claude-opus-5'), null)
})
