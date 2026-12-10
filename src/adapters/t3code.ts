import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * T3 Code adapter (MCP-only).
 *
 * Verified T3 Code facts (official docs t3.codes/docs/tools + github
 * pingdotgg/t3code, accessed 2026-12-09):
 * - T3 Code is a control plane over external agents (Claude Code, Codex,
 *   OpenCode...). It has NO skill surface of its own: skills belong to the
 *   underlying agents. The `disabledSkills` settings key only HIDES skills
 *   in those underlying agents; it installs nothing.
 * - MCP config file: `<homeDir>/.t3/userdata/settings.json` (user scope only;
 *   T3 reads it live on save). No project-scope MCP file is documented:
 *   per-project overrides exist under
 *   `projectSettingsOverrides.<projectId>.mcpServers` behind a projectId
 *   indirection, which this adapter deliberately does NOT target — project
 *   scope is unsupported (warn-only).
 * - Top-level key `mcpServers`. Stdio entry shape is
 *   `{ "command": "npx", "args": [...] }` (no `type` field documented for
 *   stdio). Remote entry shape is `{ "url": "..." }` (a `headers` object
 *   exists but is never emitted in v1). Optional `enabled`/oauth fields exist
 *   but are never emitted (no secrets, no clientSecret, ever).
 * - Server-name constraints: starts lowercase, `[a-z0-9_-]`, ≤48 chars, and
 *   the reserved names `t3-code` / `t3-code-direct` are rejected. Catalog ids
 *   satisfy this; `assertValidServerName` enforces it and throws otherwise.
 * - Env-expansion syntax `${NAME}` / `${NAME:-default}` / `${env:NAME}` is
 *   documented, but v1 emits no env/headers values, so no placeholders are
 *   ever produced.
 *
 * `skillsDir()` is a deliberate, documented placeholder: the `AgentAdapter`
 * interface requires a string, but T3 Code has no skill directory.
 * `join(homeDir, '.t3', 'skills')` is returned purely so the value is
 * deterministic (e.g. for display/diagnostics). It is NEVER used for writes:
 * `planSkillInstall` and `planRemoveSkill` always return warn-only plans
 * directing the user to install skills into the underlying agent (Claude
 * Code, Codex, ...), and `readInstalled().skills` is always `[]`.
 *
 * settings.json holds a lot of unrelated user settings, so preservation is
 * critical: merges/removals are structural and keep every other key deeply
 * untouched; invalid JSON throws (refusing to plan an overwrite).
 *
 * All plan methods are pure (sync filesystem reads only); nothing is written
 * here — the planner applies the returned actions.
 */

/** Read a UTF-8 text file, or null when it does not exist. */
function readTextIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function baseHashOf(existing: string | null): string | null {
  return existing === null ? null : sha256Text(existing);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Structural (key-order-insensitive) deep equality over JSON-shaped values. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => deepEqual(item, b[i]))
    );
  }
  if (typeof a === 'object') {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(
        (key) => Object.prototype.hasOwnProperty.call(bObj, key) && deepEqual(aObj[key], bObj[key]),
      )
    );
  }
  return false;
}

/**
 * T3 Code server-name rules (documented): starts lowercase, `[a-z0-9_-]`,
 * ≤48 chars; `t3-code` and `t3-code-direct` are reserved. Throws on any
 * violation so a bad name can never reach settings.json.
 */
const RESERVED_SERVER_NAMES = new Set(['t3-code', 't3-code-direct']);

export function assertValidServerName(name: string): void {
  if (RESERVED_SERVER_NAMES.has(name)) {
    throw new Error(`MCP server name "${name}" is reserved by T3 Code and cannot be used.`);
  }
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
    throw new Error(
      `Invalid T3 Code MCP server name "${name}": must start with a lowercase letter and contain only [a-z0-9_-].`,
    );
  }
  if (name.length > 48) {
    throw new Error(
      `Invalid T3 Code MCP server name "${name}": must be at most 48 characters (got ${name.length}).`,
    );
  }
}

/**
 * Parse a T3 settings.json document. Throws when the JSON is invalid or the
 * top-level/`mcpServers` shape is not an object — refusing to plan an edit
 * over a settings file that holds unrelated user settings we cannot safely
 * merge into.
 */
function parseSettingsText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing settings.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Existing settings.json is not a JSON object; refusing to plan an overwrite.');
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing settings.json has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the T3 Code `settings.json` entry for a catalog MCP. Remote entries
 * become `{ url }` (url only — never headers); stdio entries become
 * `{ command, args }` (no `type` field). Neither `enabled` nor oauth is ever
 * emitted. Roadmap entries throw — callers that plan installs must
 * warn-and-skip them before reaching this helper.
 */
export function buildT3Entry(mcp: McpEntry): Record<string, unknown> {
  assertValidServerName(mcp.id);
  switch (mcp.install.kind) {
    case 'remote':
      return { url: mcp.install.url };
    case 'stdio':
      return { command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a T3 Code settings.json: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into settings.json text, preserving ALL unrelated
 * settings keys (this file holds lots of user settings — preservation is
 * critical). `existingText` is null when the file does not exist yet. When
 * the entry is already present and deep-equal, returns the original text
 * unchanged with `changed: false`. Throws on invalid existing JSON
 * (refusing to plan an overwrite).
 */
export function mergeT3Settings(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  assertValidServerName(name);
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcpServers: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseSettingsText(existingText);
  const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcpServers: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from settings.json text, preserving everything
 * else deeply. Reports `removed: false` (and returns the text untouched)
 * when the entry is absent. Throws on invalid existing JSON.
 */
export function removeT3Entry(
  text: string,
  name: string,
): { content: string; removed: boolean } {
  assertValidServerName(name);
  const doc = parseSettingsText(text);
  const servers = doc['mcpServers'];
  if (!isPlainObject(servers) || !Object.prototype.hasOwnProperty.call(servers, name)) {
    return { content: text, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers[name];
  const next = { ...doc, mcpServers: nextServers };
  return { content: `${JSON.stringify(next, null, 2)}\n`, removed: true };
}

/**
 * skillsDir is a placeholder (see module header): T3 Code has no skill
 * directory, so nothing is ever written here. The value is returned only to
 * satisfy the interface deterministically.
 */
function skillsDirFor(ctx: InstallContext): string {
  return join(ctx.homeDir, '.t3', 'skills');
}

/**
 * MCP config is user-scope only: `<homeDir>/.t3/userdata/settings.json`.
 * Project scope returns null — no project-scope MCP file is documented
 * (per-project overrides sit behind a projectId indirection we do not
 * target); project plans are warn-only.
 */
function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user' ? join(ctx.homeDir, '.t3', 'userdata', 'settings.json') : null;
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers.${name} (${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ mcpServers.${name} (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ mcpServers.${name}`;
}

function collectServerKeys(text: string | null, into: Set<string>): void {
  if (text === null) return;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isPlainObject(parsed) && isPlainObject(parsed['mcpServers'])) {
      for (const key of Object.keys(parsed['mcpServers'])) into.add(key);
    }
  } catch {
    // Invalid settings.json: report no servers rather than throwing.
  }
}

export const t3codeAdapter: AgentAdapter = {
  id: 't3code',
  displayName: 'T3 Code',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'T3 Code', [
      skillsDirFor(user),
      skillsDirFor(project),
      mcpConfigPathFor(user),
      mcpConfigPathFor(project),
    ]);
  },

  skillsDir(ctx) {
    return skillsDirFor(ctx);
  },

  mcpConfigPath(ctx) {
    return mcpConfigPathFor(ctx);
  },

  planSkillInstall(ctx, skill, _files) {
    // T3 Code has no skill surface of its own (skills belong to the underlying
    // agents); nothing is ever written under the placeholder skillsDir.
    void ctx;
    return [
      {
        type: 'warn',
        message:
          `T3 Code has no skill surface of its own, so skill "${skill.id}" cannot be installed into T3 Code. ` +
          `Install it into the underlying agent instead (e.g. Claude Code or Codex) — T3 Code does not manage skills.`,
      },
    ];
  },

  planMcpInstall(ctx, mcp, overlay) {
    const name = mcp.id;
    assertValidServerName(name);
    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for T3 Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    if (ctx.scope === 'project') {
      return [
        {
          type: 'warn',
          message:
            `T3 Code has no project-scope MCP file; use user scope to install MCP server "${name}" ` +
            `(per-project overrides require a projectId indirection and are not targeted).`,
        },
      ];
    }

    const configPath = join(ctx.homeDir, '.t3', 'userdata', 'settings.json');
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildT3Entry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeT3Settings(existing, name, entry);
    if (!changed) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" in ${configPath} is already up to date.`,
        },
      ];
    }
    return [
      {
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description:
          existing === null
            ? `Add MCP server "${name}" to T3 Code user settings`
            : `Update MCP server "${name}" in T3 Code user settings`,
        redactedDiff: mcpDiffSummary(mcp, name),
      },
    ];
  },

  planRemoveSkill(ctx, skillId) {
    // Mirror of planSkillInstall: T3 never owned this skill, so there is
    // nothing to remove here — direct the user to the underlying agent.
    void ctx;
    return [
      {
        type: 'warn',
        message:
          `T3 Code has no skill surface of its own, so skill "${skillId}" cannot be removed via T3 Code. ` +
          `Remove it from the underlying agent instead (e.g. Claude Code or Codex).`,
      },
    ];
  },

  planRemoveMcp(ctx, mcp, overlay) {
    const name = mcp.id;
    assertValidServerName(name);

    if (ctx.scope === 'project') {
      return [
        {
          type: 'warn',
          message:
            `T3 Code has no project-scope MCP file; MCP server "${name}" cannot be removed at project scope. ` +
            `Use user scope to remove it from ~/.t3/userdata/settings.json.`,
        },
      ];
    }

    const configPath = join(ctx.homeDir, '.t3', 'userdata', 'settings.json');
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No settings.json at ${configPath}; MCP server "${name}" is not present (user scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseSettingsText(existing);
    const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (user scope).`,
        },
      ];
    }

    const { content } = removeT3Entry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildT3Entry(mcp);
    const actions: PlanAction[] = [];
    if (expected !== null && !deepEqual(servers[name], expected)) {
      actions.push({
        type: 'warn',
        message: `Entry ${name} was modified after installation; removal will delete the current version`,
      });
    }
    actions.push({
      type: 'write-file',
      path: configPath,
      content,
      baseHash: baseHashOf(existing),
      description: `Remove MCP server "${name}" from T3 Code user settings`,
      redactedDiff: `- mcpServers.${name}`,
    });
    return actions;
  },

  async readInstalled(ctx) {
    // T3 Code has no skill surface: skills are always reported empty, even
    // though skillsDir() returns a deterministic placeholder path.
    const mcpServerSet = new Set<string>();
    // MCP is user-scope only, so readInstalled is scope-independent here:
    // servers come from the top-level `mcpServers` of user settings.json.
    collectServerKeys(readTextIfExists(join(ctx.homeDir, '.t3', 'userdata', 'settings.json')), mcpServerSet);
    return { skills: [], mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // An absent file is valid: T3 Code simply has no user MCP servers
    // configured yet, and installs create the file on demand.
    const text = readTextIfExists(path);
    if (text === null) {
      return { valid: true, errors: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (err) {
      return {
        valid: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
    if (!isPlainObject(parsed)) {
      return { valid: false, errors: ['Top-level JSON value must be an object.'] };
    }
    if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
      return { valid: false, errors: ['"mcpServers" must be an object.'] };
    }
    return { valid: true, errors: [] };
  },
};

export default t3codeAdapter;
