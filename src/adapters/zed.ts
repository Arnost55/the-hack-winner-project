import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Zed adapter.
 *
 * Verified Zed facts (official zed.dev docs, accessed 2026-12-09):
 * - Detection: one of the adapter's exact managed paths exists (its MCP
 *   settings files; the `.agents/skills` directories are shared with other
 *   agents and therefore never prove Zed by themselves).
 * - Skills: project scope `<projectRoot>/.agents/skills/<id>/SKILL.md` (the
 *   worktree; only direct children are read), user scope
 *   `<homeDir>/.agents/skills/<id>/SKILL.md`.
 * - MCP: project scope `<projectRoot>/.zed/settings.json`, user scope
 *   `<homeDir>/.config/zed/settings.json`. The top-level key is EXACTLY
 *   `context_servers` (NOT `mcpServers`).
 * - Entry shapes: stdio servers become `{ command, args }`; remote servers
 *   become `{ url }` only. There is NO `type` key, and we emit no `env`,
 *   `headers`, `enabled` or `timeout` keys. Environment-variable expansion is
 *   not documented for Zed, so no `${...}` placeholders are ever produced.
 * - `settings.json` is a large, user-owned file: merging must preserve ALL
 *   unrelated settings keys (and their nested values), and invalid JSON is
 *   never overwritten.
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

/** Top-level key Zed uses for MCP servers. */
const CONTEXT_SERVERS_KEY = 'context_servers';

/**
 * Parse a Zed `settings.json` document. Throws when the JSON is invalid or the
 * top-level/`context_servers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into.
 */
function parseZedSettingsText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing Zed settings.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      'Existing Zed settings.json is not a JSON object; refusing to plan an overwrite.',
    );
  }
  if (parsed[CONTEXT_SERVERS_KEY] !== undefined && !isPlainObject(parsed[CONTEXT_SERVERS_KEY])) {
    throw new Error(
      'Existing Zed settings.json has a non-object "context_servers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Zed `context_servers` entry for a catalog MCP. Remote entries
 * become `{ url }`; stdio entries become `{ command, args }`. No `type`,
 * `env`, `headers`, `enabled` or `timeout` keys are ever emitted. Roadmap
 * entries throw — callers that plan installs must warn-and-skip them before
 * reaching this helper.
 */
export function buildZedEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { url: mcp.install.url };
    case 'stdio':
      return { command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Zed config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into Zed `settings.json` text under
 * `context_servers`, preserving ALL unrelated settings keys (and other
 * `context_servers` entries). `existingText` is null when the file does not
 * exist yet. When the entry is already present and deep-equal, returns the
 * original text unchanged with `changed: false`. Throws on invalid existing
 * JSON (refusing to plan an overwrite).
 */
export function mergeZedSettings(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { [CONTEXT_SERVERS_KEY]: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseZedSettingsText(existingText);
  const servers = isPlainObject(doc[CONTEXT_SERVERS_KEY]) ? doc[CONTEXT_SERVERS_KEY] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, [CONTEXT_SERVERS_KEY]: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from Zed `settings.json` text, preserving
 * everything else. Reports `removed: false` (and returns the text untouched)
 * when the entry is absent. Throws on invalid existing JSON.
 */
export function removeZedEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseZedSettingsText(existingText);
  const servers = doc[CONTEXT_SERVERS_KEY];
  if (!isPlainObject(servers) || !Object.prototype.hasOwnProperty.call(servers, name)) {
    return { content: existingText, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers[name];
  const next = { ...doc, [CONTEXT_SERVERS_KEY]: nextServers };
  return { content: `${JSON.stringify(next, null, 2)}\n`, removed: true };
}

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.agents', 'skills')
    : join(ctx.projectRoot, '.agents', 'skills');
}

/** Both scopes are plain, hackkit-editable Zed settings files. */
function mcpConfigPathFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'zed', 'settings.json')
    : join(ctx.projectRoot, '.zed', 'settings.json');
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ context_servers.${name} (remote ${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ context_servers.${name} (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ context_servers.${name}`;
}

function collectServerKeys(value: unknown, into: Set<string>): void {
  if (!isPlainObject(value)) return;
  const servers = value[CONTEXT_SERVERS_KEY];
  if (isPlainObject(servers)) {
    for (const key of Object.keys(servers)) into.add(key);
  }
}

export const zedAdapter: AgentAdapter = {
  id: 'zed',
  displayName: 'Zed',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Zed', [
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

  planSkillInstall(ctx, skill, files) {
    const baseDir = join(skillsDirFor(ctx), skill.id);
    return files.map((file) => {
      const path = join(baseDir, file.relativePath);
      return {
        type: 'write-file',
        path,
        content: file.content,
        baseHash: baseHashOf(readTextIfExists(path)),
        description: `Install skill "${skill.id}": ${file.relativePath}`,
      } satisfies PlanAction;
    });
  },

  planMcpInstall(ctx, mcp, overlay) {
    const name = mcp.id;
    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Zed (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath)
      ? overlay.get(configPath)!
      : readTextIfExists(configPath);
    const entry = buildZedEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeZedSettings(existing, name, entry);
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
            ? `Add MCP server "${name}" to Zed ${ctx.scope} settings`
            : `Update MCP server "${name}" in Zed ${ctx.scope} settings`,
        redactedDiff: mcpDiffSummary(mcp, name),
      },
    ];
  },

  planRemoveSkill(ctx, skillId) {
    const dir = join(skillsDirFor(ctx), skillId);
    if (existsSync(join(dir, 'SKILL.md'))) {
      return [
        {
          type: 'delete-dir',
          path: dir,
          description: `Remove skill "${skillId}" from Zed skills directory`,
        },
      ];
    }
    return [
      {
        type: 'warn',
        message: `Skill "${skillId}" not found at ${dir} (no SKILL.md); nothing to remove.`,
      },
    ];
  },

  planRemoveMcp(ctx, mcp, overlay) {
    const name = mcp.id;
    const configPath = mcpConfigPathFor(ctx);
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath)
      ? overlay.get(configPath)!
      : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No Zed settings.json at ${configPath}; MCP server "${name}" is not present (${ctx.scope} scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseZedSettingsText(existing);
    const servers = isPlainObject(doc[CONTEXT_SERVERS_KEY]) ? doc[CONTEXT_SERVERS_KEY] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeZedEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildZedEntry(mcp);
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
      description: `Remove MCP server "${name}" from Zed ${ctx.scope} settings`,
      redactedDiff: `- context_servers.${name}`,
    });
    return actions;
  },

  async readInstalled(ctx) {
    const skills: string[] = [];
    const baseDir = skillsDirFor(ctx);
    try {
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        let isDir = entry.isDirectory();
        if (!isDir) {
          try {
            isDir = statSync(join(baseDir, entry.name)).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (isDir && existsSync(join(baseDir, entry.name, 'SKILL.md'))) {
          skills.push(entry.name);
        }
      }
    } catch {
      // skillsDir absent/unreadable: report no skills.
    }
    skills.sort();

    const mcpServerSet = new Set<string>();
    try {
      const text = readTextIfExists(mcpConfigPathFor(ctx));
      if (text !== null) {
        collectServerKeys(JSON.parse(text) as unknown, mcpServerSet);
      }
    } catch {
      mcpServerSet.clear();
    }
    return { skills, mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // An absent file is valid: a scope without a Zed settings.json simply has
    // no MCP servers configured there, and installs create it on demand.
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
    if (parsed[CONTEXT_SERVERS_KEY] !== undefined && !isPlainObject(parsed[CONTEXT_SERVERS_KEY])) {
      return { valid: false, errors: ['"context_servers" must be an object.'] };
    }
    return { valid: true, errors: [] };
  },
};

export default zedAdapter;
