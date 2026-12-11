# Compatibility matrix

hackkit writes only where an agent's documented config locations are known.
**Verified** = an adapter exists in `src/adapters/` and is covered by tests
against the official docs (accessed 2026-12-09). **Roadmap-researched** = official
docs were read during research but no adapter ships yet — hackkit does not
write to these agents. **Unverified** = no claims made.

MCP transport baseline: Streamable HTTP is current; HTTP+SSE is deprecated
([MCP spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)).

Verified adapters (in registry order): Claude Code, Codex, OpenCode, Gemini CLI,
Cursor, GitHub Copilot, Command Code, T3 Code (MCP-only), Antigravity CLI,
Grok Build Terminal (TOML), Devin Local, Cline (MCP user-scope only), Roo Code
(MCP project-scope only), DeepSeek Harness (skills only; MCP is warn-only by design),
Kiro, Pi, Muse Code (MCP user-scope only), Zed, Warp, Amp, Qwen Code, Trae
(MCP project-scope only), Augment Code, Kilo Code, Junie, Continue (MCP only;
skills not documented; project scope writes standalone server files, user scope
is paste-instructed), Generic .agents (skills only; MCP is warn-only by design).

| Agent | Status | Skills (user) | Skills (project) | MCP (user) | MCP (project) | Format | Transports | Env syntax | Auth | Docs | Verified |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Claude Code | verified adapter | `~/.claude/skills/<id>/SKILL.md` | `.claude/skills/<id>/SKILL.md` | via CLI only — `claude mcp add-json --scope user` into Claude-managed `~/.claude.json` (never hand-written) | `<root>/.mcp.json` `{mcpServers}` | JSON | stdio, HTTP (SSE deprecated) | `${VAR}` / `${VAR:-default}` (supported; hackkit emits none in v1) | OAuth completed in-agent (`/mcp`) | [skills](https://code.claude.com/docs/en/skills) · [mcp](https://code.claude.com/docs/en/mcp) | ✅ 2026-12-09 |
| Codex | verified adapter | `$HOME/.agents/skills/<id>` | `<repo>/.agents/skills/<id>` | `~/.codex/config.toml` `[mcp_servers.<name>]` | `<repo>/.codex/config.toml` (trusted projects only) | TOML | stdio, Streamable HTTP only | by **name only** — no `${...}` expansion | OAuth (`auth = "oauth"`); bearer env var is manual | [skills](https://developers.openai.com/codex/skills) · [mcp](https://developers.openai.com/codex/mcp) | ✅ 2026-12-09 |
| OpenCode | verified adapter | `~/.config/opencode/skills/<id>` | `<root>/.opencode/skills/<id>` | `~/.config/opencode/opencode.json(c)` `mcp.servers` | `opencode.json(c)` at root or `.opencode/opencode.json(c)` (existing file wins) | JSON (JSONC with comments/trailing commas is **refused** — hackkit edits via strict JSON parse) | stdio (`type:"local"`, argv-array `command`), Streamable HTTP (`type:"remote"`) only | `{env:NAME}` / `{file:path}` (hackkit emits none in v1) | OAuth on by default; completed in-agent (`/mcps`, `opencode mcp auth`) | [skills](https://opencode.ai/docs/skills.md) · [mcp](https://opencode.ai/docs/mcp-servers.md) · [config](https://opencode.ai/docs/config.md) | ✅ 2026-12-09 |
| Gemini CLI | verified adapter ⚠️ consumer sunset 2026-06-18 — enterprise/paid-API surface only; successor Antigravity CLI is roadmap (different paths) | `~/.gemini/skills/<id>` | `<root>/.gemini/skills/<id>` | `~/.gemini/settings.json` `mcpServers` | `<root>/.gemini/settings.json` `mcpServers` | JSON | stdio (`command`), SSE (`url`), Streamable HTTP (`httpUrl` — hackkit emits `httpUrl` for remote) | `$VAR` / `${VAR}` in `env` block, `%VAR%` on Windows (hackkit emits none in v1) | OAuth object supported; completed in-agent (`/mcp auth`) | [skills](https://geminicli.com/docs/cli/skills.md) · [mcp](https://geminicli.com/docs/tools/mcp-server.md) · [config](https://geminicli.com/docs/reference/configuration.md) | ✅ 2026-12-09 |
| Cursor | verified adapter ⚠️ remote-entry `type` undocumented — hackkit emits `{url}` only (top live-verification risk); docs rebranded to Grok Build, on-disk `.cursor` names unchanged | `~/.cursor/skills/<id>` | `<root>/.cursor/skills/<id>` | `~/.cursor/mcp.json` `mcpServers` | `<root>/.cursor/mcp.json` `mcpServers` | JSON | stdio (`type:"stdio"` required), SSE, Streamable HTTP | `${env:NAME}` family (hackkit emits none in v1) | OAuth in-client; static `auth` block never written (needs secrets) | [mcp](https://cursor.com/docs/mcp) · [skills](https://cursor.com/help/customization/skills) | ✅ 2026-12-09 |
| GitHub Copilot (VS Code portable + Copilot CLI, one adapter) | verified adapter — legacy `.vscode/mcp.json` `servers` format **explicitly excluded** (deprecated, removal Feb 2027); shared `.mcp.json` is also read by Claude Code / Command Code adapters independently | `~/.copilot/skills/<id>` | `<root>/.github/skills/<id>` | `~/.copilot/mcp-config.json` `mcpServers` | `<root>/.mcp.json` `{mcpServers}` (trusted folders only for CLI) | JSON | stdio (`type:"stdio"`), HTTP (`type:"http"`); both always with `"tools": ["*"]` | `${NAME}` / `${NAME:-default}` (hackkit emits none in v1) | Browser OAuth in-client; `oauthClientId` supported by clients, never written by hackkit | [VS Code MCP](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) · [CLI MCP](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) | ✅ 2026-12-09 |
| Command Code (`cmd`) | verified adapter — `local` scope (`~/.commandcode/projects/<slug>/mcp.json`) deliberately **not** targeted (slug algorithm undocumented); shared `.mcp.json` file | `~/.commandcode/skills/<id>` | `<root>/.commandcode/skills/<id>` | `~/.commandcode/mcp.json` `mcpServers` | `<root>/.mcp.json` `mcpServers` (folder-trust gated) | JSON | stdio + HTTP via canonical `"transport"` key only — **no SSE ever emitted** | `${VAR}` / `${VAR:-default}` in `env`/`headers` only (hackkit emits none in v1) | OAuth/PKCE in-agent (`cmd mcp auth`, `/mcp`); tokens in `~/.commandcode/mcp-tokens.json` | [skills](https://commandcode.ai/docs/skills) · [mcp](https://commandcode.ai/docs/mcp) | ✅ 2026-12-09 |
| T3 Code | verified adapter — **MCP-only** (no T3 skill surface; skills belong to the underlying Claude/Codex/OpenCode install); skills plans are warn-only | — (no skill surface) | — (no skill surface) | `~/.t3/userdata/settings.json` `mcpServers` | none documented (per-project `projectSettingsOverrides` uses a projectId indirection — deliberately not targeted; project plans are warn-only) | JSON | stdio (`{command,args}`), remote (`{url,headers}`) | `${NAME}` / `${NAME:-default}` / `${env:NAME}` (hackkit emits none in v1) | OAuth in underlying agents; `oauth.clientSecret` never written | [tools](https://t3.codes/docs/tools) · [repo](https://github.com/pingdotgg/t3code) | ✅ 2026-12-09 |
| Antigravity CLI (Gemini successor) | verified adapter | `~/.gemini/config/skills/<id>` (also read: `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`; never writes `settings.json`) | `<root>/.agents/skills/<id>` | `~/.gemini/config/mcp_config.json` `mcpServers` | `<root>/.agents/mcp_config.json` `mcpServers` | JSON | stdio (`command`), Streamable HTTP (`serverUrl`; `url` alias, `httpUrl` NOT supported; transport inferred, no type key) | generic `${VAR}` expansion not documented for these files — hackkit emits none | OAuth 2.0 + PKCE auto-discovery in-product (`agy mcp add` writes global file only; workspace = file writes) | [migration](https://antigravity.google/docs/cli/gcli-migration/) · [mcp](https://antigravity.google/docs/mcp?tab=cli) · [skills](https://antigravity.google/docs/skills) | ✅ 2026-12-09 |
| Grok Build (Terminal UI) | verified adapter — separate TOML surface from Cursor IDE JSON; TOML outranks compat JSON per docs | `~/.grok/skills/<id>` | `<root>/.grok/skills/<id>` | `~/.grok/config.toml` `[mcp_servers.<name>]` | `<root>/.grok/config.toml` (project contributes only `[mcp_servers]`/`[plugins]`/`[permission]`; walked cwd→git root) | TOML (surgical, comments preserved) | stdio (`command`), HTTP (`url`) | `${VAR}` / `${VAR:-default}` (hackkit emits none in v1) | OAuth automatic in-product; `bearer_token_env_var`/headers never written | [terminal mcp](https://docs.grok.com/build/features/mcp-servers) · [settings](https://docs.grok.com/build/settings/reference) | ✅ 2026-12-09 |
| Devin Local (Devin CLI harness; Windsurf docs redirect) | verified adapter — `.local.json` override deliberately not targeted; legacy `~/.codeium` import sources never written | `~/.config/devin/skills/<id>` (Windows product path `%APPDATA%\devin\skills` documented as caveat) | `<root>/.devin/skills/<id>` | `~/.config/devin/mcp_config.json` `mcpServers` | `<root>/.devin/mcp_config.json` `mcpServers` | JSON | stdio (`command`/`args`), remote (`url` + `transport:"http"`; SSE legacy never emitted) | `${env:VAR}` documented for OAuth fields only (hackkit emits none in v1) | Browser OAuth in-product (`devin mcp login`); `oauth*` fields never written | [customizations](https://docs.devin.ai/desktop/devin-local/customizations) · [mcp config](https://docs.devin.ai/cli/extensibility/mcp/configuration) | ✅ 2026-12-09 |
| Cline | verified adapter — MCP is user-scope only (single shared settings file; no project MCP file documented) | `~/.cline/skills/<id>` | `<root>/.cline/skills/<id>` | `~/.cline/data/settings/cline_mcp_settings.json` `mcpServers` (nested `transport` entry shape; env path overrides `CLINE_MCP_SETTINGS_PATH`/`CLINE_DATA_DIR`/`CLINE_DIR` NOT honored by hackkit) | none documented — project MCP plans are warn-only | JSON | stdio (`transport.type:"stdio"`), Streamable HTTP (`"streamableHttp"` exact; never omit remote type, never emit `sse`) | `${env:VAR}` (extension repo-code only; hackkit emits none in v1) | Static headers or browser OAuth in-product; hackkit writes neither | [mcp](https://docs.cline.bot/mcp/mcp-overview) · [skills](https://docs.cline.bot/customization/skills) | ✅ 2026-12-09 |
| Roo Code | verified adapter — MCP project-scope only (global file lives in VS Code storage, no literal OS path derivable; user MCP plans are warn-only) | `~/.roo/skills/<id>` | `<root>/.roo/skills/<id>` | warn-only (VS Code globalStorageUri) | `<root>/.roo/mcp.json` `mcpServers` | JSON | stdio (`command`/`args`, no type), Streamable HTTP (`type:"streamable-http"` exact, required for remote), SSE legacy never emitted | `${env:NAME}` (hackkit emits none in v1) | Static headers only in config; hackkit writes none | [mcp](https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/) · [skills](https://roocodeinc.github.io/Roo-Code/features/skills/) | ✅ 2026-12-09 |
| DeepSeek Harness (`dsh`) | verified adapter (skills only) — MCP is warn-only by design: hackkit never edits `cordis.patch.yml` (insert is append-not-upsert, duplicate id/serverName crashes the loader, config full-replacement, home layer outranks profile). Plans print a ready-to-paste patch snippet instead. Developer preview (`dsh-v0.2.3-alpha.4` at research time; upstream warns of breaking changes). | `~/.dsh/skills/<id>` (rank-400 root; also read: `~/.agents/skills`) | `<root>/.dsh/skills/<id>` (rank-100; project root = nearest `.git` ancestor) | warn-only (Cordis patch layers: `~/.dsh/profiles/<name>/cordis.patch.yml` or `$DSH_HOME/cordis.patch.yml`) | warn-only (same patch-layer model) | SKILL.md (MCP: YAML patch, user-managed) | stdio, streamable-http (snippet only) | `!!js process.env.X` in patch YAML (snippet uses it for secrets guidance) | per vendor docs; OAuth/keys handled by user and dsh | [skills ref](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/skills) · [mcp guide](https://deepseek-harness.github.io/deepseek-harness/en/guide/mcp-memory) | ✅ 2026-12-09 (skills) / MCP manual |
| Generic .agents | verified adapter (skills only) — MCP is warn-only by design: no generic `.agents` MCP config file is verified (Antigravity's `.agents/mcp_config.json` is Antigravity-specific, not a shared convention) | `$HOME/.agents/skills/<id>` | `<repo>/.agents/skills/<id>` | warn-only (no generic `.agents` MCP file) | warn-only (no generic `.agents` MCP file) | SKILL.md | n/a (MCP never written) | n/a (no config written) | n/a (no MCP config; user configures the agent's own file) | [skills spec](https://agentskills.io/specification) | ✅ 2026-12-10 |

## Subagent support

Subagents are a first-class catalog kind (`agent`) whose canonical definition
is `agents/<id>/AGENT.md`. Only two adapters have a documented native subagent
file format (verified against official docs 2026-12-11):

| Agent | Subagent support | Project file | User file | Frontmatter written |
|---|---|---|---|---|
| Claude Code | ✅ native | `.claude/agents/<id>.md` | `~/.claude/agents/<id>.md` | `name`, `description`, `model: haiku` for fast profiles, `maxTurns`, `tools`, `disallowedTools` |
| OpenCode | ✅ native | `.opencode/agents/<id>.md` | `~/.config/opencode/agents/<id>.md` | V2: `description`, `mode: subagent`, `steps`, optional `model`, `permissions` deny rules |
| Every other adapter | ⚪ none | — | — | no native subagent format: the plan warns at plan time and writes nothing |

`--subagents <csv>` selects subagents; it is distinct from `--agents`, which
selects the target coding agents. `doctor` reports a subagent entry as `n/a`
for adapters without native subagent files, and checks L1 file exists, L2
frontmatter valid, L3 runtime binary (`claude`/`opencode`) on `PATH`, L4
`not-required`, L5 drift for the native ones.

## Workspace bootstrap

`init` in project scope can bootstrap `.gitignore`, `AGENTS.md` and
`CLAUDE.md` (and run `git init` when `.git/` is missing and git is on `PATH`).
Bootstrap edits are **marker-scoped** (`# >>> hackkit` / `# <<< hackkit` in
`.gitignore`, `<!-- hackkit:start -->` / `<!-- hackkit:end -->` in Markdown),
**idempotent** (re-running is a no-op, and rules already present outside the
block are not duplicated) and **plan-previewed** like every other change.
`--dry-run` never executes `git init` and writes no files. `remove --workspace`
strips only the managed blocks (never `.git/`).

## Notes that matter

- **Claude Code user scope is CLI-mediated, not a file edit.** Claude manages
  `~/.claude.json` itself and its user-scope nesting is unverified, so the
  Claude adapter plans `claude mcp add-json … --scope user` (and
  `claude mcp remove …` for removal) instead of ever writing that file.
  Project scope is a hackkit-editable `<root>/.mcp.json`.
- **Codex project config is trusted-only.** Codex reads
  `<repo>/.codex/config.toml` only in trusted projects — a project-scope
  install into an untrusted folder will silently not load until the user
  trusts it (hackkit warns at plan time). Codex also performs **no
  `${...}` expansion**, so hackkit never emits placeholders or secret values;
  keyed stdio servers need a manual env table.
- **Shared project `.mcp.json`.** Claude Code, Copilot (portable/CLI), and
  Command Code adapters all merge into the same workspace-root `.mcp.json`
  (top-level `mcpServers`). Entries differ per agent: Claude/Copilot emit
  `type`, Command Code emits the canonical `transport` key (a `type` alias is
  documented for Command Code, but hackkit uses `transport`). Each adapter
  preserves the others' entries; removing one agent's entry leaves the rest.
- **Copilot legacy format excluded.** `.vscode/mcp.json` (`servers` +
  `inputs`/`envFile`/`sandbox`) is the deprecated editor format, scheduled
  for removal in Feb 2027. hackkit never reads or writes it — only the
  portable `mcpServers` surfaces above.
- **Gemini CLI is past its consumer sunset** (18 Jun 2026; enterprise/paid-API
  access continues). The Gemini adapter targets the documented Gemini CLI
  surface only. Its successor Antigravity CLI uses different paths
  (`mcp_config.json`, `serverUrl`) and is a separate roadmap adapter — hackkit
  never writes Antigravity files through the Gemini adapter.
- **Cursor remote `type` is undocumented.** Retrieved Cursor tables show
  remote entries as `url`/`headers` with no `type` field and no documented
  remote type enum. The Cursor adapter therefore emits `{url}`-only remote
  entries and flags live-client verification as an open item. Cursor docs have
  rebranded (Grok Build) while on-disk `.cursor/` names are unchanged; the
  adapter targets filenames, not current product naming.
- **OpenCode JSONC boundary.** OpenCode config files may legally contain
  comments and trailing commas. hackkit edits them through a strict JSON
  parse, so a commented/trailing-comma file is **refused with an error**
  rather than rewritten (comments would otherwise be destroyed). Remove the
  JSONC syntax or edit manually, then re-run.
- **T3 Code is MCP-only by design.** It layers servers onto underlying agents
  it never edits; there is no T3-owned skill directory. Skill plans for T3
  Code are warn-only and direct users to install into the underlying agent.
- **`.agents/skills` is shared, `.agents` MCP is not.** `<root>/.agents/skills`
  and `$HOME/.agents/skills` are documented compatibility read locations for
  several agents (Codex, Zed, Warp, Amp, Muse, Antigravity; Kiro, Pi, Qwen Code
  and Roo Code also read it but write their own directories), so the Generic
  .agents adapter installs skills there. No generic `.agents` MCP config file is
  verified — Antigravity's `.agents/mcp_config.json` is Antigravity-specific —
  so its MCP plans are warn-only and never write a guessed config; configure MCP
  in the agent's own file. `doctor` reports its MCP surface as not applicable at
  both scopes. Docs: [Agent Skills specification](https://agentskills.io/specification).
- **DeepSeek Harness is preview software.** Its README warns of breaking
  changes, and MCP mounts live in Cordis patch YAML where `config` is full
  replacement (not a mergeable map). Documented here for honesty; no adapter
  until the product stabilizes.
- Env syntax is per-agent and never unified: Claude/Command Code
  `${VAR}`/`${VAR:-default}` (Command Code: env/headers only), Codex by-name
  only, Cursor IDE `${env:NAME}`, Copilot `${NAME}`/`${NAME:-default}`,
  OpenCode `{env:NAME}`, Gemini `$VAR`/`${VAR}`. hackkit's v1 catalog needs
  no secrets, so adapters emit no env values at all.
