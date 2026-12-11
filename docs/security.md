# Security model

hackkit installs third-party skills and MCP registrations into your agents'
config. This page describes the controls that exist, their limits, and the
risks that remain. Design references: `src/installers/skill-installer.ts`,
`src/planner/plan.ts`, `src/security/redact.ts`, `src/adapters/`.

## Supply chain

- **Pinned revisions.** Remote skills install only from an exact 40-hex
  commit SHA recorded in the catalog and copied into `hackkit.lock.json`
  (enforced by the schema regex). No branch/tag/`latest` chasing. MCP stdio
  entries pin an exact package version (e.g. `@playwright/mcp@0.0.86`);
  `tests/catalog-pins.test.ts` rejects floating tags. Bumping a pin is a
  reviewed change like any other.
- **Integrity hashes in state.** `~/.hackkit/state.json` records SHA-256
  content hashes of written files per adapter, enabling drift detection
  (`doctor` L5) and the modified-after-install warning on removal.
- **Traversal / symlink / size guards.** Fetched paths are rejected if
  absolute, drive/scheme-prefixed, backslash- or NUL-containing, or containing
  `..`/empty/`.` segments. Symlinks and submodules are refused (contents-API
  type checks and `lstat` for local skills). Limits: < 2,000,000 bytes per
  file, < 10,000,000 bytes total, ≤ 200 files.
- **No execution by the installer.** Skill scripts/hooks are never executed,
  made executable, or invoked during install — files are fetched and planned
  as writes only. (Agents may run them later; that is why skills must be
  reviewed before install.)
- **Contents-API fetch, selected dirs only.** Remote skills are fetched via
  the GitHub contents API (`GET /repos/{repo}/contents/{path}?ref={sha}`),
  walking only the pinned skill directory — never a whole-repo clone.

## Secrets

- **Never stored.** Manifest (`hackkit.json`), lockfile, machine state, plans,
  and diffs contain no credential values. Catalog entries carry env-var
  **names** only (`FIRECRAWL_API_KEY`, `STRIPE_SECRET_KEY`).
- **Never printed.** Plan descriptions use secret-free summaries, and all
  user-facing output passes through `redactSecrets` (Authorization/Bearer
  values, `apiKey`/`token`/`secret`/`password` JSON values, and secret-looking
  `KEY=value` lines are masked; key names are kept).
- **OAuth happens in-agent.** hackkit registers the server and stops;
  sign-in (Claude `/mcp`, Codex OAuth, GitHub, Supabase, …) is completed by
  the user inside the agent. hackkit never sees tokens or runs an auth flow.
- **Env refs only where the client supports them.** Claude Code expands
  `${VAR}` / `${VAR:-default}` (v1 catalog emits none); Codex expands
  nothing — env is by name only, so hackkit warns and leaves any env table
  for the user to add manually.
- **Design rule for catalog entries:** never expose admin/dev-plane MCP
  credentials to end users. Entries needing privileged keys (e.g. the
  roadmap `stripe` entry) must stay roadmap/test-mode-scoped (restricted
  keys, guidance to never commit live secrets) rather than shipping a
  ready-to-paste admin credential.

## Config safety

- **JSON: structural merge.** Claude `.mcp.json` edits merge `mcpServers`
  entries into the parsed document, preserving unrelated keys/servers.
  ⚠️ **Comments and original formatting are NOT preserved** — the file is
  re-serialized (2-space indent + trailing newline). Invalid top-level /
  `mcpServers` shapes refuse the edit instead of overwriting.
- **TOML: surgical edits.** Codex `config.toml` edits replace only the
  `[mcp_servers.<name>]` span, which is delimited by a
  `# hackkit:managed <id>` comment; everything outside the span is preserved
  byte-exactly (comments included). The file is validated with a TOML parser
  before any edit is planned. Server names must match `[A-Za-z0-9_-]+`.
- **Concurrent modification.** Every write carries the SHA-256 `baseHash` of
  the file at plan time; applying re-hashes and throws `StalePlanError` if
  the file changed meanwhile. Re-plan against current files.
- **Backups.** Before overwriting an existing file, a timestamped copy is
  written under `~/.hackkit/backups/` (e.g. `<name>.bak-<ts>-<rand>`) and
  reported. New files have nothing to back up.
- **Atomic writes.** Temp sibling file + rename; failed writes clean up the
  temp file and leave the original intact.
- **Removal touches managed entries only.** Skill dirs are removed only when
  they are the hackkit-installed skill; Codex sections without the managed
  marker warn "may be user-defined"; Claude entries differing from what
  hackkit wrote warn that removal deletes the current (modified) version.
  Claude user-scope removal goes through `claude mcp remove` (see residual
  risks) — hackkit never edits `~/.claude.json`.
- **Workspace bootstrap.** Marker-scoped edits to `.gitignore`, `AGENTS.md`
  and `CLAUDE.md`: only lines between the markers
  (`# >>> hackkit` / `# <<< hackkit` in `.gitignore`,
  `<!-- hackkit:start -->` / `<!-- hackkit:end -->` in Markdown) are managed,
  so user content outside the block is preserved byte-for-byte and rules
  already present outside it are not duplicated. Bootstrap writes go through
  the same plan engine, so they reuse **backups**, **atomic writes** and the
  **stale-plan** `baseHash` check above. `git init` is an explicit planned
  `run-command` action, executed only on apply (in the project root, and only
  when `.git/` is missing and git is on `PATH`) — never run in `--dry-run`,
  which writes no files either. The generated `.gitignore` ignores `.env`,
  `.env.*` (with `!.env.example`), `*.pem` and `*.key`; `AGENTS.md` /
  `CLAUDE.md` contain a workspace guide, not credentials.
- **Subagents.** Subagent files are planned through the same engine as skills
  and MCP configs (pure planners, plan → preview → confirm, backups, atomic
  writes, stale-plan checks), and `~/.hackkit/state.json` records per-file
  SHA-256 hashes so `doctor` can report drift and removal can warn about
  modified files. Only Claude Code and OpenCode have native subagent formats;
  every other adapter gets a warn-only plan and writes nothing. Subagent
  definitions carry no credentials: `modelProfile` is a semantic tier, and an
  OpenCode model slug (never a key) is the only model-related value hackkit can
  write.

## `doctor` live checks

Offline `doctor` (L1–L5) is static: presence, parseability, runtime availability,
auth requirements, hash drift against `state.json`. Live checks are **opt-in**
via `--live` and are L6:

- **15s default timeout** per server handshake.
- Only `initialize` + `tools/list` — read-only protocol messages. **Never**
  calls tools or mutates anything on the server. A safe probe (invoking a tool)
  is **not performed today**: `doctor` prints `safe probe: not performed`.
- Level 6 is reported **only** when a handshake actually completes. A successful
  `tools/list` proves the server responded and listed tools; it does **not**
  prove any particular tool works against a real account. Authentication is
  completed in the agent, never by hackkit.
- A server awaiting in-agent OAuth may fail L6; that is a sign-in pending state,
  not a hackkit misconfiguration.

The levels are the same for skills and MCP servers: L1 config present, L2 valid,
L3 runtime, L4 auth (MCP only; skills report `not-required`), L5 drift
(`match` / `drift` / `no-baseline` / `n/a`), L6 live handshake. Exit status is
driven by L1–L3 only; drift and handshake are reported, not fatal.

## Residual risks

- **Upstream compromise at the pinned revision.** Pinning freezes a reviewed
  revision; if that revision was already compromised (or the review missed
  something), hackkit will faithfully install it. Pins reduce drift risk,
  they do not certify upstream safety — review skills before installing.
- **Agent CLI flag drift.** Claude user-scope removal uses
  `claude mcp remove <name>`; whether a scope flag is accepted there is
  **unverified** (hackkit warns at plan time — check `claude mcp remove
  --help`). Agent CLIs evolve; re-verify on upgrade.
- **Licence-unverified entries.** Most catalog entries are
  `licenseVerified: false` (several carry repo-level MIT strings that were
  **not** verified per-skill). Do not redistribute catalog content assuming
  permission — check each upstream. See `docs/catalog.md`.
- **Textual TOML span matching** can be fooled by a header-looking line
  inside a multiline string in another section (accepted limitation;
  mitigated by validating the file parses before editing).
- **Stdio MCP servers run code** (`npx` packages) when the agent starts
  them. Installing a registration is trusting that package; hackkit does
  not sandbox agent-launched servers.

## Reporting vulnerabilities

Report suspected vulnerabilities **privately via this repository's GitHub
Issues** (open an issue marked for maintainer attention; include reproduction
steps, affected version/commit, and impact — omit any live secrets/tokens).
No dedicated security email exists yet; do not send reports to invented
addresses. Maintainers: please acknowledge, assess, and fix before public
technical detail is added.
