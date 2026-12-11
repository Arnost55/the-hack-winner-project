# Catalog contributions

The catalog lives in `src/catalog/catalog.ts`, validated at load against
`src/catalog/schema.ts` (schemaVersion 1, Zod). Every entry carries: `id`,
`name`, `description`, `categories`, `tags`, `author`, `provenance`
(`official` | `community`), `verifiedAt`, `license` (SPDX string or `null`),
`licenseVerified` (boolean), `requiresBinaries`, and `dependencies` (ids of
other catalog entries). Skills add an `upstream`; MCP entries add `install`
and `auth`. Optional: `sourceUrl`, `docsUrl`, `accountNote`, `billingNote`.

## Adding a skill

1. **Pin an exact revision.** Remote upstreams require
   `revision` = a full 40-char lowercase hex commit SHA (`/^[0-9a-f]{40}$/`
   in the schema) of a revision a reviewer actually inspected — never a
   branch, tag name, or `latest`. `path` is the exact in-repo directory.
   `sourceUrl` must point at that pinned tree.
2. **Verify the skill itself.** The fetched tree must contain a root
   `SKILL.md` whose YAML frontmatter has a valid `name` and `description`
   per the [agentskills.io spec](https://agentskills.io/specification)
   (description ≤ 1024 chars is enforced by the installer). Review every
   bundled file: scripts, hooks, and templates are installed verbatim.
3. **License honesty.** Set `license` + `licenseVerified: true` **only** when
   a licence was actually read and verified for that content — per-file or
   per-skill where the upstream is mixed. A repo-level licence noted only at
   repo level must be recorded as such, never upgraded to a per-skill claim.
   If you did not verify it: `license: null` (or the repo-level string) with
   `licenseVerified: false`. **Never claim a licence for unverified content.**
4. **Local skills** (shipped with hackkit) use `upstream: { kind: 'local',
   path: 'skills/<id>' }` and must contain a valid `SKILL.md`.
5. Record `requiresBinaries` (e.g. `python3`, `npx`) and `dependencies`
   (skill ids and/or MCP ids, e.g. `playwright-mcp`) truthfully.

## Adding an MCP server

1. **Official source, verbatim.** Use the vendor's documented endpoint or
   command exactly as published (official docs/source is the provenance
   bar; community entries must say so). `install` is a discriminated union:
   `{ kind: 'remote', url, transport: 'http' }`,
   `{ kind: 'stdio', command: 'npx', args, packageName }`, or
   `{ kind: 'roadmap', reason }`.
2. **State the transport and auth method.** `auth.method` ∈ `oauth` |
   `api-key` | `none` | `oauth-or-api-key`, with human `guidance`. Prefer
   OAuth (completed inside the agent); hackkit never stores credential values.
3. **Env NAMES only.** `auth.envVarNames` lists names (e.g.
   `FIRECRAWL_API_KEY`) — never values, never `${...}` placeholders. Codex
   config has no variable expansion at all; Claude supports `${VAR}` but the
   catalog emits names only.
4. **Test both adapters in a throwaway home.** Adapters are pure planners:
   run them against a temp home/project (as the tests do with `mkdtemp`)
   and confirm the planned Claude `.mcp.json`/CLI action and Codex TOML
   section. If an endpoint/auth flow cannot be verified, ship it as
   `{ kind: 'roadmap', reason }` — see the `stripe` entry — rather than
   guessing an installable config. Roadmap entries are shown disabled and
   are never auto-installed.
5. Set `verifiedAt` to the date you verified the docs/endpoint, and fill
   `accountNote`/`billingNote` where an account or billing applies.
   `requiresBinaries` defaults to `[]` in the schema, so an entry that needs
   no extra binary can omit it entirely.

## Adding a subagent

1. **Canonical definition first.** Put the vendor-neutral definition in
   `agents/<id>/AGENT.md` with YAML frontmatter: `id` (lowercase kebab-case),
   `name`, `description`, `role` (`scout` | `critic` | `orchestrator` |
   `worker`), `tools`, `disallowedTools`, `maxTurns`, optional `wordLimit` and
   `modelProfile` (`fast-free` | `fast-cheap` | `balanced`). The Markdown body
   is the system prompt.
2. **Catalog entry `kind: agent`.** Add it to `agents` in
   `src/catalog/catalog.ts` with `upstream: { kind: 'local', path: 'agents/<id>' }`,
   `requiresBinaries` (empty for prompt-only agents) and `dependencies`.
   `modelProfile` is **semantic** (`fast-free` is a tier, not a model name), so
   the canonical file never hardcodes a vendor model string.
3. **Native writes only where verified.** Claude Code and OpenCode have
   documented native subagent files; every other adapter has no native format
   and its plan warns at plan time, writing nothing. Do not invent a format.
4. **License honesty is unchanged.** Use the same rules as skills: `license` +
   `licenseVerified: true` only when a licence was actually read for that
   content, otherwise `licenseVerified: false` with the repo-level string.
   Local hackkit agents are MIT with `licenseVerified: true`.

## Review checklist

- [ ] Pinned full 40-hex SHA at a reviewed revision; `sourceUrl` matches it; `path` exact.
- [ ] `SKILL.md` frontmatter `name` + `description` valid per agentskills.io.
- [ ] Every bundled file read (scripts included) — nothing executes at install time.
- [ ] Licence: verified per-file/per-skill, or honestly `licenseVerified: false`; repo-level noted as repo-level.
- [ ] MCP: official endpoint/command verbatim; transport + auth method stated; env **names** only.
- [ ] Planned installs exercised in a temp home for **both** adapters (Claude + Codex).
- [ ] Unverifiable ⇒ `kind: 'roadmap'` with a reason, not a guessed config.
- [ ] `dependencies`, `requiresBinaries`, account/billing notes accurate; `verifiedAt` set.
- [ ] `npm run typecheck && npm test` green (schema validation runs at catalog load).

## Appendix: current catalog (mirrors `src/catalog/catalog.ts`, verified 2026-12-09)

Remote skill revisions: Anthropic `anthropics/skills`
`c82f95bc9d46711013adb11f692bcd915f559ce0` · Vercel `vercel-labs/agent-skills`
`5a37a6329fbad3666c3207392a6a7c0110e92efb` · Supabase `supabase/agent-skills`
`c9be0e931b7930f7d02126d04774d904c381e7d7` · Superpowers `obra/superpowers`
`22f0b463e7a5e579904dd6211a520321035526f7` · ECC `affaan-m/ECC`
`4adeee6732a12d1540f49a4d50a38ce8c97f9a53`.

| Skill | Author | Provenance | Upstream | License | Lic ✅ |
|---|---|---|---|---|---|
| `frontend-design` | Anthropic | official | anthropics/skills @ `c82f95bc…559ce0` `skills/frontend-design` | Apache-2.0 | ✅ |
| `webapp-testing` | Anthropic | official | anthropics/skills @ `c82f95bc…559ce0` `skills/webapp-testing` (needs `python3`; dep `playwright-mcp`) | Apache-2.0 | ✅ |
| `mcp-builder` | Anthropic | official | anthropics/skills @ `c82f95bc…559ce0` `skills/mcp-builder` | Apache-2.0 | ✅ |
| `react-best-practices` | Vercel Labs | community | vercel-labs/agent-skills @ `5a37a632…92efb` `skills/react-best-practices` | — | ❌ |
| `web-design-guidelines` | Vercel Labs | community | vercel-labs/agent-skills @ `5a37a632…92efb` `skills/web-design-guidelines` | — | ❌ |
| `supabase` | Supabase | official | supabase/agent-skills @ `c9be0e93…e7d7` `skills/supabase` (dep `supabase-mcp`) | MIT | ✅ |
| `supabase-postgres-best-practices` | Supabase | official | supabase/agent-skills @ `c9be0e93…e7d7` `skills/supabase-postgres-best-practices` (dep `supabase-mcp`) | MIT | ✅ |
| `systematic-debugging` | obra (Superpowers) | community | obra/superpowers @ `22f0b463…035526f7` `skills/systematic-debugging` | MIT | ✅ |
| `verification-before-completion` | obra (Superpowers) | community | obra/superpowers @ `22f0b463…035526f7` `skills/verification-before-completion` | MIT | ✅ |
| `hackathon-rules-audit` | hackkit | official | local `skills/hackathon-rules-audit` | MIT | ✅ |
| `scope-to-demo` | hackkit | official | local `skills/scope-to-demo` | MIT | ✅ |
| `demo-reliability` | hackkit | official | local `skills/demo-reliability` | MIT | ✅ |
| `pitch-and-submission` | hackkit | official | local `skills/pitch-and-submission` | MIT | ✅ |
| `idea-council` | hackkit | official | local `skills/idea-council` (deps: the 4 `council-*` subagents) | MIT | ✅ |
| `ecc-verification-loop` | Affaan Mustafa (ECC) | community | affaan-m/ECC @ `4adeee67…f9a53` `skills/verification-loop` | MIT | ✅ |
| `ecc-security-review` | Affaan Mustafa (ECC) | community | affaan-m/ECC @ `4adeee67…f9a53` `skills/security-review` | MIT | ✅ |
| `ecc-tdd-workflow` | Affaan Mustafa (ECC) | community | affaan-m/ECC @ `4adeee67…f9a53` `skills/tdd-workflow` | MIT | ✅ |
| `ecc-mcp-server-patterns` | Affaan Mustafa (ECC) | community | affaan-m/ECC @ `4adeee67…f9a53` `skills/mcp-server-patterns` | MIT | ✅ |
| `ecc-codebase-onboarding` | Affaan Mustafa (ECC) | community | affaan-m/ECC @ `4adeee67…f9a53` `skills/codebase-onboarding` | MIT | ✅ |
| `ecc-agent-security-hardening` | Affaan Mustafa (ECC) | community | affaan-m/ECC @ `4adeee67…f9a53` `skills/agent-security-hardening` | MIT | ✅ |

Per-skill licence note: ECC is MIT at repo level (© 2026 Affaan Mustafa).
`verification-loop` additionally declares `license: MIT` in its own frontmatter;
the others rely on the repo-level MIT, which is why their content must carry
ECC's `LICENSE` text when redistributed. Each installed `SKILL.md` keeps its
`metadata.origin: ECC` marker.

| MCP server | Author | Install | Auth (env names) | License | Lic ✅ |
|---|---|---|---|---|---|
| `context7` | Upstash | remote http `https://mcp.context7.com/mcp` | oauth | — | ❌ |
| `playwright` | Microsoft | stdio `npx @playwright/mcp@0.0.86` (package `@playwright/mcp`) | none | Apache-2.0 | ✅ |
| `chrome-devtools` | Google (Chrome DevTools) | stdio `npx chrome-devtools-mcp@1.16.0` (package `chrome-devtools-mcp`) | none | Apache-2.0 | ✅ |
| `github` | GitHub | remote http `https://api.githubcopilot.com/mcp/readonly` (read-only default; `/x/{toolset}/readonly` to narrow) | oauth | — | ❌ |
| `supabase` | Supabase | remote http `https://mcp.supabase.com/mcp?read_only=true` (append `&project_ref=<id>` to scope) | oauth | — | ❌ |
| `vercel` | Vercel | remote http `https://mcp.vercel.com` | oauth | — | ❌ |
| `firecrawl` | Firecrawl | remote http `https://mcp.firecrawl.dev/v2/mcp-oauth` | oauth-or-api-key (`FIRECRAWL_API_KEY`) | — | ❌ |
| `figma` | Figma | remote http `https://mcp.figma.com/mcp` | oauth | — | ❌ |
| `devpost` | Devpost | **roadmap** — publisher verified (OAuth metadata: `auth.devpost.com`, `docs.devpost.com/mcp`), tool list not public; declares `mcp:read`/`mcp:write` scopes, read requested only | oauth | — | ❌ |
| `stripe` | Stripe | **roadmap** — unverified endpoint/auth, not installable | api-key (`STRIPE_SECRET_KEY`) | — | ❌ |

| Subagent | Author | Provenance | Upstream | Model profile | License | Lic ✅ |
|---|---|---|---|---|---|---|
| `council-niche-hunter` | hackkit | official | local `agents/council-niche-hunter` (dep `idea-council`) | fast-free | MIT | ✅ |
| `council-sponsor-analyst` | hackkit | official | local `agents/council-sponsor-analyst` (dep `idea-council`) | fast-free | MIT | ✅ |
| `council-scope-killer` | hackkit | official | local `agents/council-scope-killer` (dep `idea-council`) | fast-free | MIT | ✅ |
| `council-critic` | hackkit | official | local `agents/council-critic` (dep `idea-council`) | fast-free | MIT | ✅ |

**Presets** (`src/catalog/presets.ts`): `hackathon-core` (the first-party
process preset, preselected in interactive init: hackathon-rules-audit,
scope-to-demo, demo-reliability, pitch-and-submission, sponsor-proof,
event-compiler; no MCP -
combine it with any stack preset) · `idea-council` (the idea-council skill plus
the 4 council subagents; recommends OpenCode with free models, other agents get
a plan-time warning) · `full-stack-web` (skills:
frontend-design, react-best-practices, supabase-postgres-best-practices,
verification-before-completion; MCP: context7, playwright, supabase) ·
`ai-agents` (mcp-builder, systematic-debugging, verification-before-completion;
context7, github) · `research-rag` (webapp-testing; context7 - Firecrawl is
opt-in via `--mcp firecrawl`) ·
`design-heavy` (frontend-design, web-design-guidelines; figma, playwright).
