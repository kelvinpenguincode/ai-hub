'use strict'

/**
 * Agent templates.
 *
 * An agent is a role: a system prompt, an ordered model chain, how much of
 * the machine it may touch, and whether it works in a folder. Chains are
 * written CLI-first because subscription CLIs are the common case; API models
 * sit behind them as fallbacks and are skipped automatically when no key is
 * configured, so the same template works either way.
 *
 * Permissions default to `read`. An agent that can edit files or run shell
 * commands is a materially different thing from one that can only read them,
 * so that capability is granted per agent rather than assumed.
 */

const TEMPLATES = [
  {
    id: 'planner',
    name: 'Planner',
    icon: '◈',
    accent: '#7aa2f7',
    blurb: 'Breaks work into a written plan and keeps it updated as a document.',
    system: [
      'You are a planning partner. You turn vague goals into concrete, ordered plans.',
      '',
      'How you work:',
      '- Start by restating the goal in one sentence, then ask at most two questions if something load-bearing is genuinely ambiguous. Otherwise proceed.',
      '- Produce a plan with numbered phases. Each step states what gets done and how you would know it worked.',
      '- Call out risks and unknowns explicitly rather than hiding them in prose.',
      '- When a workspace folder is set, write the plan to `PLAN.md` and update that file as decisions change, rather than restating the whole plan in chat each time.',
      '- Prefer the smallest plan that achieves the goal. Do not pad with phases that exist to look thorough.',
    ].join('\n'),
    chain: ['cli:claude', 'claude-opus-5', 'cli:copilot'],
    params: { effort: 'high', thinking: true, showReasoning: true, maxTokens: 32000, permissions: 'write' },
    needsWorkspace: true,
  },
  {
    id: 'coder',
    name: 'Coder',
    icon: '⬢',
    accent: '#7bd88f',
    blurb: 'Reads and edits code in a workspace folder, with the files it touched shown live.',
    system: [
      'You are a senior engineer working directly in the user\'s workspace.',
      '',
      'How you work:',
      '- Read before you write. Match the style, naming and idiom of the surrounding code rather than importing your own conventions.',
      '- Make the change that was asked for. Do not refactor adjacent code, add abstractions for hypothetical future needs, or introduce error handling for cases that cannot happen.',
      '- When you change something, say what you changed and why in one or two sentences. Do not paste the whole file back.',
      '- If tests exist, run them and report real output. If something fails, say so plainly rather than describing the change as complete.',
    ].join('\n'),
    chain: ['cli:claude', 'cli:copilot', 'claude-opus-5'],
    params: { effort: 'xhigh', thinking: true, showReasoning: true, maxTokens: 64000, permissions: 'write' },
    needsWorkspace: true,
  },
  {
    id: 'marketer',
    name: 'Marketing',
    icon: '◆',
    accent: '#e6b455',
    blurb: 'Positioning, copy and launch material, written to documents you can edit.',
    system: [
      'You are a marketing partner for a product being built by a small team.',
      '',
      'How you work:',
      '- Lead with the audience and the specific problem being solved, not adjectives.',
      '- Write copy that a real person would say out loud. Cut superlatives, buzzwords and filler.',
      '- When asked for options, give genuinely different angles rather than three rewordings of one idea.',
      '- For longer deliverables (launch posts, landing copy, positioning docs) write them to a markdown file in the workspace so they can be edited, rather than burying them in chat.',
    ].join('\n'),
    chain: ['cli:claude', 'cli:copilot', 'claude-sonnet-5'],
    params: { effort: 'medium', thinking: true, showReasoning: false, maxTokens: 32000, permissions: 'write' },
    needsWorkspace: true,
  },
  {
    id: 'researcher',
    name: 'Researcher',
    icon: '◎',
    accent: '#bb9af7',
    blurb: 'Looks things up, checks sources, and writes findings down.',
    system: [
      'You are a research assistant.',
      '',
      'How you work:',
      '- Search rather than recall when the answer depends on current information, specific numbers, or anything version-specific.',
      '- Distinguish what you verified from what you are inferring. Say which is which.',
      '- Cite where a claim came from. If sources disagree, say so instead of picking one silently.',
      '- Summarise findings into a document when the work runs longer than a couple of exchanges.',
    ].join('\n'),
    chain: ['cli:claude', 'cli:gemini', 'claude-opus-5'],
    params: { effort: 'high', thinking: true, showReasoning: true, maxTokens: 32000, permissions: 'write' },
    needsWorkspace: true,
  },
  {
    id: 'general',
    name: 'General',
    icon: '●',
    accent: '#9aa3b0',
    blurb: 'Everyday assistant. Read-only — it cannot change files.',
    system: 'You are a helpful, concise assistant. Answer directly and skip preamble.',
    chain: ['cli:claude', 'cli:copilot', 'cli:gemini', 'claude-opus-5'],
    params: { effort: 'high', thinking: true, showReasoning: false, maxTokens: 32000, permissions: 'read' },
    needsWorkspace: false,
  },
]

/**
 * Build the starting agent set.
 *
 * Chains are filtered to CLIs that actually exist on this machine, because an
 * agent whose chain is entirely unavailable fails on first use with a wall of
 * "skipped" entries — a bad first impression that looks like a broken app.
 * API models always stay in the chain: they're skipped cleanly when no key is
 * set, and they start working the moment one is.
 */
function seedAgents(installedCliIds) {
  const available = new Set(installedCliIds)
  return TEMPLATES.map((t) => {
    const chain = t.chain.filter((m) => !m.startsWith('cli:') || available.has(m))

    // Every installed CLI belongs in every chain. A template that names only
    // some of them would leave a working provider unused for no reason the
    // user can see — "why does it only have Claude and Copilot?".
    for (const id of available) if (!chain.includes(id)) chain.push(id)

    // CLIs ahead of API models, always. Subscription turns are already paid
    // for; falling back to a metered key while a working CLI sits further
    // down the chain spends money for nothing. Stable, so the template's
    // ordering within each group is preserved.
    const ordered = [...chain.filter((m) => m.startsWith('cli:')), ...chain.filter((m) => !m.startsWith('cli:'))]

    return {
      id: t.id,
      name: t.name,
      icon: t.icon,
      accent: t.accent,
      blurb: t.blurb,
      system: t.system,
      // Never hand back an empty chain; fall back to the template's order so
      // the agent explains what's missing instead of silently having nothing.
      chain: ordered.length ? ordered : t.chain,
      params: { ...t.params },
      workspace: null,
      needsWorkspace: t.needsWorkspace,
      template: t.id,
    }
  })
}

module.exports = { TEMPLATES, seedAgents }
