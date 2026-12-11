# hackkit

> **Package name:** `hackkit-cli` on npm (the bare name `hackkit` was already
> taken by another maintainer). Run it with `npx hackkit-cli`, or install it
> and call `hackkit-cli`.

hackkit is a small installer + catalog for AI coding agents. It installs
**skills** (reusable instruction bundles, `SKILL.md` + files), **subagents**
(canonical `AGENT.md` definitions compiled to each agent's native format where
one exists) and registers **MCP servers** into the config locations each agent
actually reads, for 26 agents today (Claude Code, Codex, OpenCode, Gemini CLI,
Cursor, GitHub Copilot, Command Code, T3 Code, Antigravity CLI, Grok Build
Terminal, Devin Local, Cline, Roo Code, DeepSeek Harness, Kiro, Pi, Muse Code,
Zed, Warp, Amp, Qwen Code, Trae, Augment Code, Kilo Code, Junie and Continue),
each with its documented limits. It records what it did in shareable per-project
files (`hackkit.json` / `hackkit.lock.json`) so a setup can be reproduced on
another machine, and machine-local state (`~/.hackkit/state.json`) so it can
tell what is drifted, modified, or safe to remove.

## What it is / is not

- **Is:** a catalog-driven installer with plan/preview/confirm, backups,
  atomic writes, and removal of only the entries it manages. In project
  scope, `init` can also bootstrap agent & repo hygiene (`git init`, a
  marker-scoped `.gitignore`, `AGENTS.md` + `CLAUDE.md`).
- **Is not:** an agent framework, an app scaffolder (the workspace bootstrap
  writes repo/agent hygiene files, never app boilerplate), a prompt
  library UI, or a replacement for the agents themselves. It does not run
  your code, complete OAuth for you, or guarantee anything works in your
  environment — a correctly placed config file is not a working integration
  (see [doctor honesty](#doctor-what-the-levels-mean)).
- **Verified adapters:** Claude Code, Codex, OpenCode, Gemini CLI, Cursor,
  GitHub Copilot, Command Code, T3 Code, Antigravity CLI, Grok Build Terminal,
  Devin Local, Cline, Roo Code, DeepSeek Harness, Kiro, Pi, Muse Code, Zed,
  Warp, Amp, Qwen Code, Trae, Augment Code, Kilo Code, Junie and Continue —
  each with documented limits (some are deliberately partial: MCP-only,
  skills-only, or one-scope-only).
  **Roadmap / unsupported** (documented with evidence, no adapter): Aider
  (no MCP/skills), Void (archived), Firebase Studio (sunsetting).
  See [docs/compatibility.md](docs/compatibility.md).

## Quickstart

```sh
npx hackkit-cli        # interactive init
node dist/cli/index.js # same thing from a local build
```

Interactive `init` asks for scope (project/user), agents, presets (multi-select;
Hackathon Core is preselected), skills, subagents and MCP servers, then shows a
plan and asks before applying anything. A preset is only a suggestion: every item it
seeds can be unchecked. Combine presets with `--preset hackathon-core,full-stack-web`
or seed a whole council with `--preset idea-council`.

**Before installing any skill, read it.** Skills are instructions an agent
will follow and may direct it to run code/scripts. Review `SKILL.md` and any
bundled scripts first — hackkit installs files; it does not vet their advice.

## Commands

Running with no subcommand defaults to `init`.

| Command      | Purpose                                                        | Notable flags |
|--------------|----------------------------------------------------------------|---------------|
| `init` (default) | Interactive setup; writes `hackkit.json`/`hackkit.lock.json` | `--scope`, `--agents`, `--preset`, `--skills`, `--subagents`, `--mcp`, `--bootstrap`/`--no-bootstrap`, `--council-model`, `--dry-run`, `--yes` |
| `add`        | Add skills/subagents/MCP servers to an existing setup          | `--skills`, `--subagents`, `--mcp`, `--agents`, `--scope`, `--dry-run`, `--yes` |
| `install`    | Hydrate this machine from an existing `hackkit.json`/`hackkit.lock.json` (clone/new container) | `--bootstrap`/`--no-bootstrap`, `--council-model`, `--scope`, `--agents`, `--dry-run`, `--yes` |
| `list`       | Show catalog entries and what is installed/managed             | `--agents`, `--scope` |
| `doctor`     | Report health levels L1–L6 for installed skills/subagents/MCP  | `--live`, `--record`, `--token-budget`, `--timeout`, `--agents`, `--scope` |
| `update`     | Re-apply the manifest/lockfile (reproducible reinstall)        | `--scope`, `--dry-run`, `--yes` |
| `remove`     | Remove hackkit-managed skills/subagents/MCP entries only       | `--skills`, `--subagents`, `--mcp`, `--agents`, `--workspace`, `--scope`, `--dry-run`, `--yes` |

Global flags: `--dry-run` (show the plan, change nothing), `--yes` (skip the
confirmation prompt — still previews the plan), `--home <dir>` and
`--project-root <dir>` (override roots; used heavily by tests), `--no-color`.
`NO_COLOR` is honored: output is plain whenever `NO_COLOR` is set (any value)
or `--no-color` is passed.

**Exit codes:** `0` = success (including a completed `--dry-run` preview);
non-zero (`1`) = failure — invalid arguments, a refused unsafe edit (e.g.
unparseable existing config), a stale plan (files changed since planning),
cancellation, or `doctor` finding failing checks.

## Workspace bootstrap

`init` in **project scope** can bootstrap the workspace itself: `git init`
(only when `.git/` is missing and git is on `PATH`), a marker-scoped
`.gitignore`, and `AGENTS.md` + `CLAUDE.md`. It writes agent & repo hygiene,
never app boilerplate.

- **Flags:** `--bootstrap` / `--no-bootstrap` on `init`. Interactive init asks
  one toggle — "Bootstrap workspace (git init, .gitignore, AGENTS.md +
  CLAUDE.md)?" — default ON when `.git/` is missing, OFF in an existing repo.
  With `--yes` it defaults ON.
- **Marker-scoped edits.** `.gitignore` uses `# >>> hackkit` / `# <<< hackkit`;
  Markdown uses `<!-- hackkit:start -->` / `<!-- hackkit:end -->`. Only lines
  inside the markers are managed: user lines outside are preserved
  byte-for-byte, and rules already present outside the block are not
  duplicated.
- **`AGENTS.md` is the single source of truth.** `CLAUDE.md` holds
  `@AGENTS.md` inside the markers (Claude Code's native import syntax). An
  existing `CLAUDE.md` without `@AGENTS.md` gets the block appended; one that
  already references `@AGENTS.md` is a no-op.
- **Stack detection** is a fast filename probe: node (`package.json`,
  `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`, `yarn.lock`), python
  (`pyproject.toml`, `requirements.txt`, `uv.lock`), rust (`Cargo.toml`), go
  (`go.mod`), dotnet (`*.csproj`/`*.sln`). Only the detected stacks' ignore
  rules are composed (plus OS/secrets/editor/agent-local base rules); an empty
  folder gets a compact general + Node/Python web-hackathon baseline, never a
  mega-file.
- **`git init` is a planned action.** `--dry-run` previews it and never
  executes it or writes files.
- **`hackkit remove --workspace`** strips only the managed blocks (never
  `.git/`) and deletes a file that becomes empty.

## Subagents

Alongside skills and MCP servers, the catalog has a first-class **subagent**
kind (`agent`). Canonical definitions live in `agents/<id>/AGENT.md` with
vendor-neutral frontmatter (`id`, `name`, `description`, `role`, `tools`,
`disallowedTools`, `maxTurns`, optional `wordLimit`, `modelProfile`).

- `--subagents <csv>` selects subagents — distinct from `--agents`, which
  selects the target coding agents.
- **Native file support** (verified against official docs 2026-12-11): Claude
  Code writes `.claude/agents/<id>.md` (project) / `~/.claude/agents/<id>.md`
  (user) with `name`, `description`, `model: haiku` for fast profiles,
  `maxTurns`, `tools`, `disallowedTools`; OpenCode writes
  `.opencode/agents/<id>.md` (project) / `~/.config/opencode/agents/<id>.md`
  (user) with V2 frontmatter (`description`, `mode: subagent`, `steps`,
  optional `model`, `permissions` deny rules). Every other adapter has no
  native subagent format: its plan warns at plan time and writes nothing.
- `hackkit.json` gains `subagents: string[]` (separate from `agents`; old
  manifests still parse). `hackkit.lock.json` records `kind: "agent"` with
  `local: true` for bundled agents, and `~/.hackkit/state.json` records
  per-file SHA-256 hashes for drift/removal.
- `doctor` checks subagents at L1 file exists, L2 frontmatter valid (council
  agents must be `maxTurns` 1 and deny web/shell/edit tools), L3 runtime binary
  (`claude`/`opencode`) on `PATH`, L4 not-required, L5 drift vs `state.json`.
  It never invokes agents or models.

## Idea Council

The `idea-council` preset (and skill) runs a fast two-wave council:
`skills/idea-council/SKILL.md` plus 4 subagents — `council-niche-hunter`,
`council-sponsor-analyst`, `council-scope-killer` (Wave 1 scouts, run
concurrently in ONE turn) and `council-critic` (single Wave 2 pass). All are
single-shot (`maxTurns` 1), 120-word cap, with no web/shell/edit tools.

When council subagents are selected, hackkit recommends OpenCode with free
models ("brainstorming stays instant and $0; Claude Code falls back to Haiku
with maxTurns: 1"). Interactive prompt: "Set up OpenCode for the free-model
Idea Council?" (default yes). If OpenCode is not installed hackkit still writes
the agent files and prints the official install/docs pointer
(https://opencode.ai/docs/) in Next steps; it **never** runs a global installer.
With `--yes` it is deterministic: OpenCode if detected, else Claude Code. No
API keys are ever stored. `--council-model <slug>` pins the OpenCode model slug
for the council agents (never a credential).

## Safety model

- **Plan → preview → confirm.** Every change is a pure plan first; nothing is
  written until you confirm (or pass `--yes`). `--dry-run` never touches disk.
- **Backups.** Files hackkit overwrites are first copied to a timestamped
  backup under `~/.hackkit/backups/`; backup paths are reported after apply.
- **Atomic writes.** Content goes to a temp sibling file, then renames over
  the target — readers never see a half-written config.
- **Idempotent.** Re-running with the same intent is a no-op ("already up to
  date") rather than a duplicate entry.
- **Preserves unrelated config.** JSON merges are structural; Codex TOML
  edits are surgical and marker-scoped (details and caveats in
  [docs/security.md](docs/security.md)). Invalid existing configs are refused,
  never overwritten.
- **Pinned revisions.** Remote skills install from an exact 40-hex commit SHA
  recorded in `hackkit.lock.json` — never a moving branch. See
  [docs/catalog.md](docs/catalog.md) for the current pins.
- **No secrets stored or printed.** Manifests, state, plans, and output carry
  no credential values (output is run through a secret redactor). OAuth is
  completed **inside the agent** (e.g. Claude Code `/mcp`), never by hackkit.
- **Removal is scoped.** `remove` deletes only hackkit-managed entries and
  warns when an entry was modified after install.

## Reproducible files vs. machine-local state

| File                     | Where                              | Shareable? | Contents |
|--------------------------|------------------------------------|------------|----------|
| `hackkit.json`           | project root                       | ✅ commit it | scope, agents, skill/MCP ids, presets, timestamps ([schema](src/manifest/schema.ts)) |
| `hackkit.lock.json`      | project root                       | ✅ commit it | per-entry kind + pinned revision/local flag |
| `~/.hackkit/state.json`  | user home (machine-local)          | ❌ never share | what *this machine* installed: timestamps, revisions, written-file SHA-256 hashes |

The manifest/lockfile contain **no secrets** and are the reproducibility
contract: clone, run `update`, get the same skill revisions on every machine.
State stays local because it records machine-specific install times and drift.

## Migration: cloning onto a new machine

When you clone a repo (or start a new container/machine) that already has
`hackkit.json` and/or `hackkit.lock.json` committed, run `hackkit install` to
rehydrate local agent configs and the machine-local `~/.hackkit/state.json`:

```sh
npx hackkit-cli install   # reads hackkit.json + hackkit.lock.json in the project
npx hackkit-cli doctor    # verify each entry is present and drift-free
```

- It reads the project's `hackkit.json` first, falling back to a user-scope
  `~/.hackkit/hackkit.json` when no project manifest exists.
- Remote skills are fetched at the **pinned commit SHA from
  `hackkit.lock.json`** — never silently re-resolved to an unpinned/latest
  version — and the resulting content hashes + pinned revision are recorded
  into `~/.hackkit/state.json` so `doctor` L5 drift and `remove` work
  immediately on the new machine.
- Writes go through the same **plan → preview → confirm** engine as `init`:
  `--dry-run` previews nothing-to-write, backups land in
  `~/.hackkit/backups/`, writes are atomic, and stale-plan checks still apply.
- It never runs background global installs and never stores/prints secrets.
- The shareable `hackkit.json`/`hackkit.lock.json` are left untouched — their
  pinned revisions and `installedAt` stay authoritative. `--bootstrap` will
  also write `git init`/`.gitignore`/`AGENTS.md`/`CLAUDE.md` for the workspace.
- If neither manifest nor lockfile exists, `install` fails with a clear
  `CliError` pointing you to run `init`/`add` first.
- The same hint is written into the managed `AGENTS.md` block after `init`.

## `doctor`: what the levels mean

`doctor` reports graduated confidence — and says exactly how far it got.
One numbering, applied to skills, subagents and MCP servers:

- **L1 config present** — the entry is in the agent's config (a skill's
  `SKILL.md` exists under the adapter's skills dir; a subagent's native agent
  file exists in the adapter's agents dir; an MCP server is declared in
  the agent's MCP file).
- **L2 valid** — the MCP config parses/validates for that agent, the skill's
  `SKILL.md` frontmatter is valid, or the subagent file's frontmatter is valid
  (council agents must be `maxTurns` 1 and deny web/shell/edit tools).
- **L3 runtime** — the required binary is on `PATH` (stdio MCP, skill
  `requiresBinaries`, subagent runtime `claude`/`opencode`) or the remote URL is
  `https`.
- **L4 auth** — **MCP only.** `not-required`, `action-required`, `complete` or
  `unknown`. Skills and subagents report `not-required`: they have no auth
  step, so they reach L3 and stop climbing.
- **L5 drift** — on-disk content matches the machine-local baseline from
  `~/.hackkit/state.json`: `match`, `drift`, `no-baseline` (never installed by
  hackkit here, or an MCP entry, whose `tools/list` drift is not recorded yet)
  or `n/a`.
- **L6 live handshake** — the MCP server answered `initialize` + `tools/list`.
  Only with `--live`; otherwise it prints `not run (requires --live)`.
  **n/a for subagents** (they are not MCP servers).

Honesty rules: **a file existing is not a working integration** — L1–L5 are
static checks only. A passing `tools/list` handshake proves the server responded
and listed its tools; it does **not** prove any specific tool works against a
real account, and it does not complete authentication. Auth completion happens
in the agent, not in hackkit. L6 is performed **only** with `--live` (opt-in;
15s default timeout; read-only protocol messages, never mutating calls), and
**level 6 is never claimed unless the handshake actually happened**. Servers
that need OAuth may legitimately fail L6 until you sign in inside the agent.

A **safe probe** (calling a tool read-only to see whether it works) is **never
performed**: `doctor` is read-only and never invokes tools, and it prints
`safe probe: not performed` to say so.

Five statuses stay distinct in the output, so they are not read as one another:

| status | what it means | how it is shown |
| --- | --- | --- |
| config generated | hackkit wrote the entry (it is in `hackkit.lock.json`) | `config generated by hackkit: yes` |
| discovered in a named client | the entry is present in that agent's own config | `L1 config exists: yes` under `[agent-id] Name` |
| auth action required | the server needs a sign-in/key you must do in the agent | `L4 auth: action-required` |
| list succeeded | the server answered `tools/list` | `L6 handshake: passed` (with `--live`) |
| safe probe passed | a tool was actually invoked and worked | **not performed today** — `doctor` never invokes tools |

`no-baseline` and `n/a` are not failures: `no-baseline` means there is nothing to
compare against, `n/a` means the level does not apply to that entry. The exit
code is driven by L1–L3 only; drift and handshake results are shown but never
fail `doctor` on their own.

## Local development

Requires **Node ≥ 22** (`engines` in `package.json`).

```sh
npm install
npm run build      # tsc → dist/
npm run typecheck  # tsc --noEmit
npm test           # vitest run
node dist/cli/index.js
```

Tests are isolated: temporary home/project dirs under the OS temp dir,
mocked `fetch` for GitHub contents requests, **no live network**. Contributions
to the catalog follow [docs/catalog.md](docs/catalog.md); security model in
[docs/security.md](docs/security.md).

## Agents at a glance

| Agent | Status |
|---|---|
| Claude Code | ✅ verified adapter (skills + MCP, user & project scope) |
| Codex | ✅ verified adapter (skills + MCP, user & project scope) |
| OpenCode | ✅ verified adapter (skills + MCP; commented JSONC configs are refused, not rewritten) |
| Gemini CLI | ✅ verified adapter (consumer-sunset surface; enterprise/paid-API only — Antigravity is roadmap) |
| Cursor | ✅ verified adapter (remote entries emit `{url}` only — remote `type` undocumented, live verification pending) |
| GitHub Copilot | ✅ verified adapter (VS Code portable + CLI shared files; legacy `.vscode/mcp.json` excluded) |
| Command Code | ✅ verified adapter (skills + MCP; `local` scope not targeted — slug undocumented) |
| T3 Code | ✅ verified adapter (MCP-only, user scope; no skill surface) |
| Antigravity CLI | ✅ verified adapter (successor to Gemini CLI paths) |
| Grok Build (Terminal) | ✅ verified adapter (TOML, separate from Cursor IDE JSON) |
| Devin Local (Windsurf successor) | ✅ verified adapter (legacy Windsurf paths import-only, never written) |
| Cline | ✅ verified adapter (MCP user-scope only; project MCP plans warn) |
| Roo Code | ✅ verified adapter (MCP project-scope only; global file is VS Code-managed) |
| DeepSeek Harness | ✅ verified adapter (skills only; MCP is manual patch by design — preview software) |
| Kiro, Pi, Muse Code, Zed, Warp, Amp | ✅ verified adapters (Muse: MCP user-scope only) |
| Qwen Code, Trae, Augment Code, Kilo Code, Junie | ✅ verified adapters (Trae: MCP project-scope only) |
| Continue | ✅ verified adapter (MCP only; skills not documented) |
| Generic .agents | ✅ verified adapter (skills only; shared `.agents/skills` dir — MCP warn-only, no generic `.agents` MCP file is verified) |
| Aider, Void, Firebase Studio | ⚪ no adapter — documented roadmap/unsupported (Aider has no MCP/skills; Void archived; Firebase Studio sunsetting) |

Full matrix: [docs/compatibility.md](docs/compatibility.md). Verified against
official docs accessed 2026-12-09; MCP uses Streamable HTTP as the current
transport (HTTP+SSE is deprecated):
[Claude Code skills](https://code.claude.com/docs/en/skills) ·
[Claude Code MCP](https://code.claude.com/docs/en/mcp) ·
[Codex skills](https://developers.openai.com/codex/skills) ·
[Codex MCP](https://developers.openai.com/codex/mcp) ·
[MCP transports](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

## Limitations

- All 26 verified adapters above install something; several are deliberately
  partial and say so at plan time: Cline (MCP user-scope only), Roo Code
  (MCP project-scope only), T3 Code (MCP-only), DeepSeek Harness (skills
  only), Muse Code (MCP user-scope only), Trae (MCP project-scope only),
  Continue (MCP only). Unsupported products (Aider, Void, Firebase Studio)
  get no writes at all.
- JSON config merges re-serialize the file: **JSON comments/formatting are
  not preserved** (see security docs). Codex TOML is preserved surgically.
- Claude Code **user-scope** MCP is registered via `claude mcp add-json`
  (Claude owns `~/.claude.json`); hackkit never hand-writes that file.
- Codex project config is only read in **trusted** projects; env vars are by
  name only (Codex does no `${...}` expansion), so keyed servers may need a
  manual `env` table after install.
- Most catalog entries have `licenseVerified: false` — see
  [docs/catalog.md](docs/catalog.md) appendix before redistributing anything.
- The `stripe` catalog entry is roadmap-only and not installable.
- The npm package and binary are both `hackkit-cli` (the bare name
  `hackkit` on npm belongs to another maintainer).

## License

MIT — see [LICENSE](LICENSE). (Catalog content keeps each upstream's own
license status; hackkit's MIT license does not relicense third-party skills.)

ECC-derived catalog entries come from [affaan-m/ECC](https://github.com/affaan-m/ECC)
by Affaan Mustafa (MIT, © 2026 Affaan Mustafa), pinned to commit
`4adeee6732a12d1540f49a4d50a38ce8c97f9a53`. Their upstream MIT license text
applies, and each installed `SKILL.md` keeps its `metadata.origin: ECC` marker.
