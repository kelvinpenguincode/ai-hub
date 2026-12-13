# AI Hub

A desktop app for running **AI agents** across Claude, ChatGPT, Gemini and Copilot —
with tabs and saved threads like Claude Desktop, plus the things a chat window
can't do: agents with roles and permissions, a workspace folder they actually read
and write, your local integrations (Roblox Studio, Figma, Notion, Drive…), and
automatic failover when a model runs out.

It works on **CLI subscriptions** — no API keys required. If you already use
`claude`, `copilot` or `gemini` from a terminal, the app drives those and your turns
bill against the subscription you already pay for.

```
┌──────────┬──────────────────────────────────────────┬──────────────────┐
│ AGENTS   │  Planner  ·  can edit files  ·  ~/game   │ Models  Files    │
│ ◈ Planner│                                          │ Docs    Apps     │
│ ⬢ Coder  │  You: plan the combat system             │                  │
│ ◆ Market.│  ◂ Read    design/combat.md              │ 1 claude   ready │
│ ◎ Resrch.│  ▸ Write   PLAN.md                       │ 2 Opus 5   no key│
│ ● General│  ◇ Roblox Studio  insert_model           │ 3 copilot  ready │
│          │  Planner: Written to PLAN.md — three …   │                  │
│ THREADS  │     1,204 in / 318 out · $0.0142         │ Claude  $4.12/20 │
│ • Combat │  [ message                       Send ]  │ 5h window → 4:00 │
└──────────┴──────────────────────────────────────────┴──────────────────┘
```

## Quick start

Grab the installer from [**Releases**](../../releases/latest) — it bundles
everything, so there's nothing to install first.

On first launch the app detects which AI CLIs you have and builds its agents around
them. If you also want API models, add keys under **Settings → API keys**; providers
you don't configure are skipped automatically rather than erroring.

## Agents

An agent is a **role**: its own instructions, an ordered model chain, a permission
level, and optionally a folder it works in. Five ship by default:

| | Role | What it's for |
|---|---|---|
| ◈ | **Planner** | Turns a goal into a numbered plan and keeps `PLAN.md` updated |
| ⬢ | **Coder** | Reads and edits code in your workspace |
| ◆ | **Marketing** | Positioning and copy, written to documents you can edit |
| ◎ | **Researcher** | Looks things up, separates verified from inferred |
| ● | **General** | Everyday assistant — read-only |

Add more from **New agent**, and edit anything (prompt, chain, permissions, effort)
in Settings → Agents.

### Permissions are per agent, and default to read-only

An assistant that can silently edit files or run shell commands is a materially
different thing from one that can read them, so that capability is granted
deliberately rather than inherited:

- **Read only** — can look at files, cannot change them. The default.
- **Can edit files** — confined to the workspace folder.
- **Full access** — can also run shell commands. Opt-in, behind a warning.

The current level is always visible in the bar above the conversation, so an agent
that can change your files never looks like one that can't.

## Workspace

Point a thread at a folder and that becomes the agent's working directory. This is
what makes "read my project" and "write the plan to a file" act on real files rather
than producing text about them.

The right-hand rail then shows:

- **Files** — browse the folder; click a text file to read or edit it
- **Docs** — every `.md` / `.txt` in the project, newest first, so plans and notes
  collect somewhere you can find them
- **Models** — the failover chain with live status, and your spend this month
- **Apps** — your MCP integrations and whether they're connected

Everything the agent touches appears in the transcript as it happens — files read,
files written, commands run, integrations called.

## Integrations

Your MCP integrations show up automatically. When an agent calls one, the activity
line names it (`◇ Roblox Studio  insert_model`) rather than showing an opaque
`mcp__…` identifier.

Integrations are configured in the CLI (`claude mcp add …`), not here, and that's
deliberate: those tools already implement MCP transport, OAuth refresh and tool
dispatch. A second copy inside this app would be a worse one that drifts out of
sync. The app reads that configuration and surfaces it.

## Failover

Each agent has an ordered chain. Before a turn, every entry is checked — a model is
skipped if it has no key, is in a cooldown, or is over a budget you set. The first
usable one takes the turn; if it fails, the chain advances.

Two rules matter more than the rest, and both are enforced in code and covered by
tests:

**A bad request is never failed over.** A `400` means the request itself is wrong,
so retrying it across three more providers burns all of them and buries the real
error. Only conditions about *this provider right now* — rate limits, quota, auth,
`5xx`, network errors, content refusals — advance the chain.

**No model switch once output has started.** Continuing from model B mid-sentence
would splice two different responses together with nothing to indicate it. After
first output a failure is reported with the partial kept, and you decide.

### Subscription limits are a real signal

The Claude CLI reports its own subscription window. When a five-hour limit is
reached the app fails over and stays cooled down **until the window actually
resets** — and the rail shows the reset time. That's the genuine "this one ran out,
switch" signal for subscription users, rather than guessing from error text.

## Usage and cost

Token counts come from the providers themselves. Cost is shown **only where it's
known**:

- The **Claude CLI prices each turn against your real account**, so that figure is
  used directly rather than multiplying tokens by a rate table.
- **Copilot** reports AI Credits and tokens, which are read from its output.
- API models use rates you configure. Anthropic rates ship pre-filled; OpenAI,
  Gemini and Copilot are intentionally blank, because inventing a rate and showing
  it as a dollar figure is worse than showing nothing.

An unpriced model reads `—`, never `$0.00`. Those are very different claims.

Budgets are how "when one runs out, switch" works for metered keys: declare a
monthly ceiling in dollars or tokens and the router skips that provider once it's
reached.

## Using CLI subscriptions

The app shells out to `claude`, `codex`, `gemini` or `copilot`. Presets were derived
from each CLI's actual `--help` and verified by running them:

| CLI | How it's driven |
|---|---|
| `claude` | `-p --output-format stream-json --verbose`, prompt on stdin, system prompt via `--append-system-prompt`. Reports tool calls, real cost and subscription limits. |
| `gemini` | `-o stream-json -p <prompt>` |
| `copilot` | `-p <prompt>` — its stdin is *context*, not the prompt |
| `codex` | `exec <prompt>` |

**No shell is ever involved.** The binary is resolved against `PATH` directly, and
npm's Windows `.cmd` shims are unwrapped to the JavaScript entry point they point
at so they run via `node`. That matters for correctness as much as safety: going
through `cmd.exe` would make it re-parse our arguments, and a prompt containing `&`,
`|`, `^` or `>` would be mangled. Where a prompt *can't* be passed without an
interpreter re-parsing it, the driver refuses rather than hoping the quoting holds.

Argv templates stay editable in Settings → Local CLIs, because CLI flags drift
between releases. If a CLI stops emitting `stream-json`, the app shows the raw
output rather than losing your response, and says why the token counts are empty.

## Developing

```bash
npm install
npm run dev      # Vite + Electron with hot reload
npm test         # 70 tests, no network needed
npm run dist     # installer for the current platform
```

Node 20+. `npm install` handles the Electron binary itself — see
[Install notes](#install-notes).

Push a tag and CI builds Windows, macOS and Linux installers and attaches them to a
release:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

> **Building on Windows locally** needs symlink permission (electron-builder's
> code-signing bundle contains macOS symlinks). Turn on Settings → System → For
> developers → **Developer Mode**, or let CI build it.

## Where your data lives

All local, under Electron's `userData` directory: `conversations.json`,
`usage.json`, `settings.json`, `pricing.json`, and `keys.enc`.

API keys are encrypted with the OS keychain (DPAPI on Windows, scoped to your
account) and are **write-only across the IPC boundary** — the UI can set or clear a
key and ask whether one exists, but no code path returns a key to the renderer. If
the keychain is unavailable the app refuses to store keys rather than writing
plaintext secrets to disk; set the provider env vars instead, which are read as a
fallback.

Workspace file access is confined to the chosen folder: every path from the renderer
is resolved and checked against the root before any read or write, so `..` or an
absolute path can't walk out.

## Architecture

```
electron/
  main.cjs            window, IPC, turn orchestration
  preload.cjs         the renderer's entire API surface
  router.cjs          chain selection, cooldowns, budgets    ← the core
  agents.cjs          role templates
  catalog.cjs         models, pricing, per-model capabilities
  workspace.cjs       sandboxed file access for the workspace
  integrations.cjs    CLI + MCP discovery
  usage.cjs           usage ledger
  keys.cjs            encrypted key vault
  providers/
    errors.cjs        error -> failover decision
    cli.cjs           local CLIs: launch, stream, tools, limits
    anthropic.cjs  openai.cjs  google.cjs
src/                  React renderer (Vite)
scripts/              Electron bootstrap, icon generation
test/                 70 tests: node --test test/
```

The main process is plain CommonJS and **not bundled** — only the renderer goes
through Vite. That removes a build step that can break and keeps the drivers
directly runnable under `node --test`. SDKs load via dynamic `import()` so CommonJS
main can consume ESM-only packages.

### Model capabilities are not uniform

The drivers don't share one request shape, because they can't. On Claude Opus 5,
Sonnet 5, Opus 4.8 and Fable 5, `temperature` is **rejected with a 400**, not
ignored — so an agent with a temperature set has it dropped for those models and
applied to the others in the same chain. Fable 5 rejects any explicit thinking
config; disabling thinking is only legal at effort `high` or below. Each model
carries a capability record in `catalog.cjs` and the request is built against it.

## Tests

`npm test` covers the parts where being wrong is expensive, with no network and no
Electron (the `electron` module is stubbed, so the real main process boots and full
turns run end to end against local subprocesses):

- **Routing** — fall-through, cooldowns, budgets, missing keys, no-splice-after-output,
  cancellation never becoming a failover
- **Request shaping** — temperature dropped where it 400s and kept where it isn't
- **CLI driver** — stdin delivery, shell metacharacters staying inert, NDJSON
  parsing, flag-drift degradation, exit-code classification, missing binaries
- **Tool attribution** — MCP calls resolved to the integration that provides them
- **Permissions** — read-only by default; write mode grants no shell; an unknown
  value falls back to the safe end
- **Workspace safety** — `..`, absolute paths and same-prefix siblings all refused
- **Cost** — `null` rather than `0` for unknown rates; CLI-reported cost preferred
- **Main process** — IPC surface, a full streamed turn with tool events persisted,
  and the guarantee that no key material crosses to the renderer

## Install notes

**Electron's own installer is broken on Node 24+.** It extracts its binary with
`extract-zip@2`, which returns a promise that never settles on recent Node: the
event loop empties, the process exits `0`, and nothing is written — so the install
reports success while doing nothing, and the first launch fails with *"Electron
failed to install correctly"*. Reinstalling hits the same bug.

`scripts/ensure-electron.cjs` works around it. Downloading is fine; only extraction
is broken, so it reuses `@electron/get` for the download and extracts with the
platform's own zip tool (`bsdtar`/`Expand-Archive`, `ditto`, `unzip`). It verifies
the binary landed rather than trusting an exit code, and is a ~80ms no-op once
installed. It runs from `postinstall` and again from `dev`/`start`. Manually:

```bash
npm run setup
```

The typecheck, tests and renderer build all run without the Electron binary, so CI
skips the download via `AIHUB_SKIP_ELECTRON_SETUP=1`.
