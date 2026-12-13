# AI Hub

One desktop app for Claude, ChatGPT, Gemini and Copilot. Tabs and saved chats like
Claude Desktop, but every conversation runs against an **agent** that owns an ordered
chain of models — and when the first model is rate-limited, out of quota, or past a
budget you set, the next one takes the turn automatically.

```
┌───────────┬──────────────────────────────────────┬──────────────────┐
│ Chats     │  tabs ─────────────────────────────  │ Failover chain   │
│           │                                      │  1 Opus 5  ready │
│ • Refactor│  You: ...                            │  2 GPT-5.2 ready │
│ • Research│  Claude Opus 5: ...                  │  3 Gemini  ready │
│ • Scratch │     1,204 in / 318 out · $0.0142     │                  │
│           │                                      │ This month       │
│ Usage     │  [ message                    Send ] │  Claude $4.12/20 │
│ Settings  │  Agent: Coding ▾                     │  ChatGPT 61k tok │
└───────────┴──────────────────────────────────────┴──────────────────┘
```

## Just want to use it?

Grab the installer for your platform from the
[**Releases**](../../releases/latest) page — it bundles Electron, Node and the app,
so there is nothing to install first. Then open **Settings → API keys** and paste
whichever keys you have. Providers you haven't configured are skipped by the router
rather than erroring, so the app is useful with one key and better with four.

The builds are unsigned, so the OS will warn the first time: on Windows, SmartScreen →
*More info* → *Run anyway*; on macOS, right-click the app → *Open*.

## Developing

```bash
npm install
npm run dev      # Vite + Electron with hot reload
# or
npm start        # production build, then launch
npm test         # 47 behavioural tests, no network needed
```

Node 20+ required. `npm install` handles the Electron binary itself (see
[Install notes](#install-notes) for why that is not automatic).

### Building installers

```bash
npm run dist          # current platform
npm run dist:win      # or :mac / :linux
```

Output lands in `release/`. Cross-platform builds are easier to get from CI — push a
tag and the [Release workflow](.github/workflows/release.yml) builds Windows, macOS
and Linux in parallel and attaches them to a GitHub Release:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

You can also run it from the Actions tab without tagging, which produces the same
installers as downloadable run artifacts.

> **Building on Windows locally** needs symlink permission, because electron-builder's
> code-signing bundle contains macOS symlinks. Without it you'll see *"Cannot create
> symbolic link: A required privilege is not held by the client"*. Turn on
> Settings → System → For developers → **Developer Mode**, or just let CI build it.

## How failover actually works

Each agent has a chain. Before a turn, every entry is checked and a model is skipped
when it has no key, is inside a cooldown, or is over its monthly budget. The first
usable model takes the turn. If it fails, the router moves down the chain.

Two rules matter more than the rest, and both are enforced in code (and tested):

**A bad request is never failed over.** A `400` means the request itself is wrong, so
retrying it on three more providers just burns all of them and buries the real error
behind "all providers failed". Only conditions that are about *this provider right
now* — `429`, `402`, `401/403`, `5xx`, network errors, content refusals — advance the
chain.

**No model switch after output has started.** Once tokens from model A are on screen,
continuing from model B would splice two different responses together mid-sentence
with nothing to indicate it happened. After first output a failure is reported with
the partial response kept, and you decide whether to retry.

Rate-limit responses put the model in a cooldown (honouring `Retry-After` when the
provider sends one), so a 429 at 10:00 doesn't mean re-hitting the same wall on every
message until 10:05. The right-hand rail shows the live countdown.

## Usage and cost

Token counts come from the providers themselves — Anthropic's `usage` block, OpenAI's
`stream_options: {include_usage: true}` final chunk, Gemini's `usageMetadata`.

Cost is shown **only where a rate is configured**. Anthropic rates ship pre-filled
from published API pricing; OpenAI, Gemini and Copilot are intentionally blank,
because inventing a rate and rendering it as a dollar figure is worse than showing
nothing. An unpriced model reads `—`, never `$0.00` — those are very different claims.
Fill in your own under **Settings → Rates & budgets** and the cost meters light up.

Budgets are how "when one runs out, switch to the next" works for metered API keys.
Providers rarely warn you before you hit a wall, so you declare a monthly ceiling in
dollars or tokens and the router skips that provider once it's reached.

## Model capabilities are not uniform, and that's handled

The drivers don't share one request shape, because they can't. On Claude Opus 5,
Sonnet 5, Opus 4.8 and Fable 5, `temperature` is **rejected with a 400**, not ignored —
so an agent with a temperature set has it dropped for those models and applied to the
others in the same chain. Likewise `thinking.budget_tokens` is removed on those models,
Fable 5 rejects any explicit thinking config at all, and disabling thinking is only
legal at effort `high` or below. Each model carries a `caps` record in
`electron/catalog.cjs` and the body is built against it.

If a provider rejects a parameter anyway (OpenAI's reasoning models move faster than
any hard-coded list), the OpenAI driver strips the specific parameter named in the
error and retries once, then tells you what it dropped.

## Using your subscriptions instead of API keys

The **Local CLI** provider shells out to `claude`, `codex`, `gemini` or `copilot`, so
those turns bill against your existing subscription rather than a metered key. The
"Subscription only (CLI)" agent is set up this way out of the box.

Three things worth knowing:

- **The prompt goes in on stdin, never on the command line.** A prompt containing
  quotes, backticks or `&&` therefore cannot alter the command that runs. There is no
  shell involved either: the binary is resolved against `PATH` explicitly (including
  Windows `PATHEXT`, with `.cmd`/`.bat`/`.ps1` launched through a named interpreter).
- **Argv templates are editable**, not baked in, because CLI flags drift between
  releases. If a CLI stops returning `stream-json`, the app emits the raw output rather
  than losing your response and tells you to check the template.
- **Only the `claude` preset reports token counts.** The others are unmetered and show
  `—`. That's a limitation of those CLIs, not a bug here.

## GitHub Copilot

There's no officially documented public Copilot chat API for third-party desktop apps,
so there's no way for this app to ship a working Copilot driver out of the box. Two
routes are supported, both opt-in:

1. **The `copilot` CLI**, via the Local CLIs tab — uses your existing subscription.
2. **An OpenAI-compatible endpoint** you're entitled to use, set under Settings →
   Copilot endpoint.

Check that whichever route you pick is permitted by your Copilot plan's terms.

## Where your data lives

Everything is local, under Electron's `userData` directory:

| File                 | Contents                                     |
| -------------------- | -------------------------------------------- |
| `conversations.json` | Chat history                                 |
| `usage.json`         | Per-turn token and cost records              |
| `settings.json`      | Agents, budgets, CLI config                  |
| `pricing.json`       | Your per-model rates                         |
| `keys.enc`           | API keys, encrypted via the OS keychain      |

Keys are encrypted with Electron `safeStorage` (DPAPI on Windows, scoped to your user
account) and are **write-only across the IPC boundary** — the UI can set and clear a
key and ask whether one exists, but there is no code path that returns a key value to
the renderer. If the OS keychain is unavailable the app refuses to store keys rather
than silently writing plaintext secrets to disk; use the provider env vars instead
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`), which are also read as a
fallback so an existing shell setup works with no configuration.

Writes go through a temp file and a rename, so a crash mid-write can't leave a
truncated JSON file that fails to parse on next launch.

## Architecture

```
electron/
  main.cjs              window, IPC, turn orchestration
  preload.cjs           the renderer's entire API surface
  router.cjs            chain selection, cooldowns, budget gates   ← the core
  catalog.cjs           models, pricing, per-model capability flags
  usage.cjs             usage ledger and rollups
  keys.cjs              safeStorage-encrypted key vault
  store.cjs             atomic JSON persistence
  providers/
    errors.cjs          error -> failover decision
    anthropic.cjs  openai.cjs  google.cjs  cli.cjs
src/                    React renderer (Vite)
scripts/
  ensure-electron.cjs   works around Electron's broken installer on Node 24+
  make-icon.cjs         generates build/icon.png from code
test/                   47 tests: node --test test/
.github/workflows/      CI, and cross-platform installer builds
```

The main process is plain CommonJS and is **not bundled** — only the renderer goes
through Vite. That's deliberate: it removes a build step that can break, and it keeps
the provider drivers directly readable and runnable under `node --test`. The SDKs are
loaded with dynamic `import()` so CommonJS main can consume ESM-only packages.

`Router` takes an injectable `drivers` map, which is how the failover rules are tested
without touching a network.

## Tests

`npm test` runs 47 tests covering the parts where being wrong is expensive, with no network and no
Electron (the `electron` module is stubbed, so the real main process boots and a full
turn runs end to end against a local subprocess):

- Request shaping per model — temperature dropped where it 400s, kept where it's
  accepted; Fable 5 sending no thinking config; `max_tokens` clamped
- Error classification — 429 with `Retry-After`, 400 as fatal, network as transient
- Routing — fall-through, cooldown skipping, budget skipping, key-missing skipping,
  no-splice-after-output, cancellation never becoming a failover
- The CLI driver against real subprocesses — stdin delivery, shell metacharacters
  staying inert, NDJSON parsing, graceful degradation on flag drift, exit-code
  classification, missing binaries
- Cost accounting — `null` rather than `0` for unknown rates, cached reads billed as
  input
- Main process — IPC registration, a full streamed turn with persistence and metering,
  and the guarantee that no key material crosses to the renderer

## Install notes

**Electron's own installer is broken on Node 24+.** It extracts its binary with
`extract-zip@2`, which returns a promise that never settles on recent Node: the event
loop empties, the process exits `0`, and nothing is written. The install therefore
*reports success while doing nothing*, and the first launch fails with:

```
Error: Electron failed to install correctly, please delete node_modules/electron
and try installing again
```

That advice doesn't help — reinstalling hits the same bug.

`scripts/ensure-electron.cjs` works around it. Downloading is fine; only extraction
is broken, so it reuses `@electron/get` for the download and its cache, then extracts
with the platform's own zip tool (`bsdtar`/`Expand-Archive` on Windows, `ditto` on
macOS, `unzip` on Linux). It verifies the binary actually landed rather than trusting
an exit code, and it's a ~80ms no-op once installed.

It runs from `postinstall`, and again from `npm run dev` / `npm start` — belt and
braces, because some npm configurations block dependency install scripts. If you ever
need it directly:

```bash
npm run setup
```

The typecheck, test suite and renderer build all run without the Electron binary (the
tests stub the `electron` module), so CI skips the download via
`AIHUB_SKIP_ELECTRON_SETUP=1`.
