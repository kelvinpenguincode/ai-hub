'use strict'

/**
 * Exercises the local-CLI driver against real subprocesses, using `node -e`
 * as a stand-in CLI. These cover the parts most likely to break in the wild:
 * stdin delivery, NDJSON parsing, graceful degradation when flags drift, and
 * exit-code classification.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const cli = require('../electron/providers/cli.cjs')
const { KIND } = require('../electron/providers/errors.cjs')
const { getModel } = require('../electron/catalog.cjs')

const MODEL = getModel('cli:claude')

function ctx({ script, format, messages, onDelta, onNote }) {
  return {
    model: MODEL,
    modelId: 'cli:claude',
    messages: messages || [{ role: 'user', content: 'hello' }],
    system: 'be brief',
    params: {},
    settings: { cli: { 'cli:claude': { command: process.execPath, args: ['-e', script], format } } },
    signal: undefined,
    onDelta: onDelta || (() => {}),
    onNote,
  }
}

const READ_STDIN = `
let d='';
process.stdin.on('data', c => d += c);
process.stdin.on('end', () => { process.stdout.write(JSON.stringify({len: d.length, hasUser: d.includes('[User]')})) });
`

test('the prompt reaches the CLI over stdin, not argv', async () => {
  let text = ''
  const res = await cli.run(ctx({ script: READ_STDIN, format: 'text', onDelta: (t) => (text += t) }))
  const parsed = JSON.parse(text)
  assert.ok(parsed.len > 0, 'CLI received a prompt on stdin')
  assert.equal(parsed.hasUser, true, 'conversation was flattened into the prompt')
  assert.equal(res.stopReason, 'end_turn')
})

test('a prompt full of shell metacharacters cannot alter the command', async () => {
  // If this text were interpolated into a shell command line, it would try to
  // run `whoami`. Via stdin it is inert.
  const nasty = '"; whoami & echo `id` && rm -rf / #'
  let text = ''
  await cli.run(
    ctx({
      script: READ_STDIN,
      format: 'text',
      messages: [{ role: 'user', content: nasty }],
      onDelta: (t) => (text += t),
    }),
  )
  const parsed = JSON.parse(text)
  assert.ok(parsed.len > nasty.length, 'the metacharacters arrived as plain prompt text')
})

const NDJSON = `
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({type:'assistant', message:{content:[{type:'text', text:'Hello '}]}}) + '\\n');
  process.stdout.write(JSON.stringify({type:'assistant', message:{content:[{type:'text', text:'world'}]}}) + '\\n');
  process.stdout.write(JSON.stringify({type:'result', usage:{input_tokens:11, output_tokens:4, cache_read_input_tokens:7}}) + '\\n');
});
`

test('NDJSON output is assembled and token counts are captured', async () => {
  let text = ''
  const res = await cli.run(ctx({ script: NDJSON, format: 'ndjson', onDelta: (t) => (text += t) }))
  assert.equal(text, 'Hello world')
  assert.deepEqual(res.usage, { input: 11, output: 4, cacheRead: 7, cacheWrite: 0 })
  assert.equal(res.metered, true)
})

test('a final NDJSON line without a trailing newline is not dropped', async () => {
  const script = `
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({message:{content:[{type:'text', text:'tail'}]}, usage:{input_tokens:3, output_tokens:1}}));
    });
  `
  let text = ''
  const res = await cli.run(ctx({ script, format: 'ndjson', onDelta: (t) => (text += t) }))
  assert.equal(text, 'tail')
  assert.equal(res.usage.input, 3)
})

test('plain text from a CLI expected to emit NDJSON still reaches the user', async () => {
  // This is the flag-drift case: rather than losing the response, emit it and
  // say why the token counts are empty.
  const script = `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('just prose'));`
  let text = ''
  const notes = []
  const res = await cli.run(
    ctx({ script, format: 'ndjson', onDelta: (t) => (text += t), onNote: (n) => notes.push(n) }),
  )
  assert.match(text, /just prose/)
  assert.equal(res.metered, false, 'unparsed output must not be reported as metered')
  assert.match(notes.join(' '), /stream-json/)
})

test('a usage-limit message on stderr is classified as exhausted so the chain moves on', async () => {
  const script = `process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('Error: usage limit reached, resets at 4pm'); process.exit(1) });`
  await assert.rejects(cli.run(ctx({ script, format: 'text' })), (e) => {
    assert.equal(e.kind, KIND.EXHAUSTED)
    return true
  })
})

test('a sign-in message on stderr is classified as an auth failure', async () => {
  const script = `process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('You are not logged in. Run login.'); process.exit(1) });`
  await assert.rejects(cli.run(ctx({ script, format: 'text' })), (e) => e.kind === KIND.AUTH)
})

test('a missing binary is fatal, with an actionable message', async () => {
  const bad = {
    ...ctx({ script: '', format: 'text' }),
    settings: { cli: { 'cli:claude': { command: 'definitely-not-a-real-binary-xyz', args: [], format: 'text' } } },
  }
  await assert.rejects(cli.run(bad), (e) => {
    assert.equal(e.kind, KIND.FATAL)
    assert.match(e.message, /not on your PATH/)
    return true
  })
})

test('an unconfigured CLI model fails fast rather than spawning nothing', async () => {
  const bare = {
    ...ctx({ script: '', format: 'text' }),
    modelId: 'cli:custom',
    model: { ...MODEL, label: 'custom' },
    settings: { cli: {} },
  }
  await assert.rejects(cli.run(bare), (e) => /No command configured/.test(e.message))
})

test('the shipped claude preset passes the prompt on stdin, not as an argv value', () => {
  const preset = cli.PRESETS['cli:claude']
  assert.equal(preset.format, 'ndjson')
  assert.ok(!preset.args.some((a) => a.includes('{prompt}')), 'no argv templating of user text')
})

/* --------------------- tool attribution & permissions ------------------- */

test('MCP tools are attributed to the integration that provides them', () => {
  const d = cli.describeTool('mcp__Roblox_Studio__insert_model', { name: 'Tree' })
  assert.equal(d.kind, 'mcp')
  assert.equal(d.server, 'Roblox Studio')
  assert.equal(d.tool, 'insert_model')
})

test('built-in tools are classified so the activity rail can group them', () => {
  assert.equal(cli.describeTool('Read', { file_path: 'C:/p/a.ts' }).kind, 'read')
  assert.equal(cli.describeTool('Write', { file_path: 'C:/p/a.ts' }).kind, 'write')
  assert.equal(cli.describeTool('Bash', { command: 'npm test' }).kind, 'shell')
  assert.equal(cli.describeTool('WebSearch', { query: 'x' }).kind, 'web')
  assert.equal(cli.describeTool('Read', { file_path: 'C:/p/a.ts' }).target, 'C:/p/a.ts')
  // No server for a non-MCP tool, so the rail doesn't invent an integration.
  assert.equal(cli.describeTool('Read', {}).server, null)
})

test('a tool with no recognisable target does not fabricate one', () => {
  const d = cli.describeTool('Glob', { somethingElse: { nested: true } })
  assert.equal(d.target, null)
})

test('agents are read-only unless the permission says otherwise', () => {
  const cfg = { permissionFlags: true }
  const read = cli.permissionArgs('read', cfg).join(' ')
  assert.match(read, /--allowedTools/)
  assert.ok(!/\bWrite\b|\bEdit\b|\bBash\b/.test(read), 'read mode must not grant write or shell')

  const write = cli.permissionArgs('write', cfg).join(' ')
  assert.match(write, /Edit/)
  assert.match(write, /Write/)
  assert.ok(!/\bBash\b/.test(write), 'write mode must not grant shell')

  // An unknown value must fall back to the safe end, not the permissive one.
  assert.deepEqual(cli.permissionArgs('nonsense', cfg), cli.permissionArgs('read', cfg))
})

test('permission flags are not sent to CLIs that do not understand them', () => {
  assert.deepEqual(cli.permissionArgs('write', {}), [])
})
