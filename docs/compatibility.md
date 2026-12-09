# Compatibility matrix

hackkit writes only where an agent's documented config locations are known.
**Verified** = an adapter exists in `src/adapters/` and is covered by tests
against the official docs (accessed 2026-12-09). **Roadmap-researched** = official
docs were read during research but no adapter ships yet — hackkit does not
write to these agents. **Unverified** = no claims made.

MCP transport baseline: Streamable HTTP is current; HTTP+SSE is deprecated
([MCP spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)).

| Agent | Status | Skills (user) | Skills (project) | MCP (user) | MCP (project) | Format | Transports | Env syntax | Auth | Docs | Verified |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Claude Code | verified adapter | `~/.claude/skills/<id>/SKILL.md` | `.claude/skills/<id>/SKILL.md` | via CLI only — `claude mcp add-json --scope user` into Claude-managed `~/.claude.json` (never hand-written) | `<root>/.mcp.json` `{mcpServers}` | JSON | stdio, HTTP (SSE deprecated) | `${VAR}` / `${VAR:-default}` (supported; hackkit emits none in v1) | OAuth completed in-agent (`/mcp`) | [skills](https://code.claude.com/docs/en/skills) · [mcp](https://code.claude.com/docs/en/mcp) | ✅ 2026-12-09 |
| Codex | verified adapter | `$HOME/.agents/skills/<id>` | `<repo>/.agents/skills/<id>` | `~/.codex/config.toml` `[mcp_servers.<name>]` | `<repo>/.codex/config.toml` (trusted projects only) | TOML | stdio, Streamable HTTP only | by **name only** — no `${...}` expansion | OAuth (`auth = "oauth"`); bearer env var is manual | [skills](https://developers.openai.com/codex/skills) · [mcp](https://developers.openai.com/codex/mcp) | ✅ 2026-12-09 |
| OpenCode | roadmap-researched | `.opencode/skills` tree (verify exact roots at adapter time) | `.opencode/skills` | `opencode.json` `mcp.servers` | `opencode.json` `mcp.servers` | JSON | stdio, HTTP-family per docs | `{env:NAME}` | per vendor docs; unverified by hackkit | [mcp-servers](https://opencode.ai/docs/mcp-servers/) | 🔶 no adapter |
| Gemini CLI | roadmap-researched | `.gemini/skills` (verify) | `.gemini/skills` | `~/.gemini/settings.json` `mcpServers` | project settings (verify) | JSON | stdio, HTTP-family per docs | unverified | per vendor docs; unverified | [mcp-server](https://geminicli.com/docs/tools/mcp-server/) | 🔶 no adapter |
| Cursor | roadmap-researched | unverified | unverified | `.cursor/mcp.json` (scope split unverified) | `.cursor/mcp.json` | JSON | stdio, HTTP-family per docs | unverified | per vendor docs; unverified | vendor docs (mid-rebrand at research time — re-verify paths before any adapter) | 🔶 no adapter |
| Copilot — VS Code | roadmap-researched | unverified | unverified | VS Code MCP config (portable format) | workspace `.vscode/mcp.json` (verify) | JSON | stdio, HTTP-family per docs | unverified | per vendor docs; unverified | VS Code docs (legacy vs portable formats differ — pin down at adapter time) | 🔶 no adapter |
| Copilot — CLI | roadmap-researched | unverified | unverified | CLI config (distinct format from VS Code) | unverified | CLI-specific | per docs | unverified | per vendor docs; unverified | Muse docs | 🔶 no adapter |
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
- **Gemini CLI page carries an Antigravity banner.** The official MCP docs
  page (`geminicli.com/docs/tools/mcp-server/`) shows an on-page Antigravity
  banner, signalling a possible migration/rebrand. Treat Gemini paths and
  formats as unstable until re-verified at adapter time.
- **Cursor docs were mid-rebrand** during research; re-verify
  `.cursor/mcp.json` paths before writing any Cursor adapter.
- **Copilot is split**: VS Code uses a portable MCP config format that differs
  from legacy formats and from the Copilot CLI's own config. No unified
  "Copilot" row should be assumed.
- Transports marked "HTTP-family per docs" for roadmap agents were not
  verified by hackkit and must be confirmed (Streamable HTTP vs SSE) before
  an adapter is built.
