# Compatibility matrix

hackkit writes only where an agent's documented config locations are known.
**Verified** = an adapter exists in `src/adapters/` and is covered by tests
against the official docs (accessed 2026-12-09). **Roadmap-researched** = official
docs were read during research but no adapter ships yet — hackkit does not
write to these agents. **Unverified** = no claims made.

MCP transport baseline: Streamable HTTP is current; HTTP+SSE is deprecated
([MCP spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)).

Verified adapters (in registry order): Claude Code, Codex, OpenCode, Gemini CLI,
Cursor, GitHub Copilot, Command Code, T3 Code (MCP-only).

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
| Antigravity CLI (Gemini successor) | roadmap-researched | `~/.gemini/antigravity-cli/skills/` (per migration doc) | `.agents/skills/` (manual rename from `.gemini/skills/`) | `~/.gemini/config/mcp_config.json` `mcpServers` | `.agents/mcp_config.json` `mcpServers` (remote key `serverUrl`, not `url`/`httpUrl`) | JSON | per migration docs | per migration docs | per vendor docs; unverified by hackkit | [migration](https://antigravity.google/docs/cli/gcli-migration/) | 🔶 no adapter — separate future adapter, not a Gemini write |
| DeepSeek Harness (`dsh`) | roadmap-researched — developer preview, explicitly warns of compatibility-breaking changes | `~/.dsh/skills/<id>` (ranked roots incl. `.dsh/skills`, `.agents/skills`) | `<projectRoot>/.dsh/skills/<id>` (project root = nearest `.git` ancestor) | Cordis patch layers: `~/.dsh/profiles/<name>/cordis.patch.yml` or `$DSH_HOME/cordis.patch.yml` (one plugin instance per server, `config` is full-replacement — fragile to merge) | same patch-layer model (no conventional `mcpServers` map) | YAML (Cordis patches) | stdio, streamable-http (per guide) | Cordis `!!js process.env.X` tags (per guide) | per vendor docs; unverified by hackkit | [harness](https://www.deepseek.com/en/harness/) · [skills ref](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/skills) · [mcp guide](https://deepseek-harness.github.io/deepseek-harness/en/guide/mcp-memory) | 🔶 no adapter — revisit when post-preview stable |
| Cursor Terminal UI (Grok) | roadmap-researched (separate surface from Cursor IDE/Agents Window) | — | — | `~/.grok/config.toml` `[mcp_servers.*]` | `.grok/config.toml` (`grok mcp add --scope project`) | TOML | stdio, HTTP | `${VAR}` / `${VAR:-default}` (differs from Cursor IDE `${env:...}`) | per vendor docs; unverified | [terminal mcp](https://cursor.com/docs/cli/mcp.md) | 🔶 no adapter — separate future adapter |
| Cline | unverified | — | — | — | — | — | — | — | — | — | ⚪ none |
| Roo Code | unverified | — | — | — | — | — | — | — | — | — | ⚪ none |
| Windsurf | unverified | — | — | — | — | — | — | — | — | — | ⚪ none |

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
- **DeepSeek Harness is preview software.** Its README warns of breaking
  changes, and MCP mounts live in Cordis patch YAML where `config` is full
  replacement (not a mergeable map). Documented here for honesty; no adapter
  until the product stabilizes.
- Env syntax is per-agent and never unified: Claude/Command Code
  `${VAR}`/`${VAR:-default}` (Command Code: env/headers only), Codex by-name
  only, Cursor IDE `${env:NAME}`, Copilot `${NAME}`/`${NAME:-default}`,
  OpenCode `{env:NAME}`, Gemini `$VAR`/`${VAR}`. hackkit's v1 catalog needs
  no secrets, so adapters emit no env values at all.
