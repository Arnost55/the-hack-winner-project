import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Muse Code adapter (Meta `muse`).
 *
 * Verified Muse Code facts (official dev.meta.ai docs, accessed 2026-12-09):
 * - Detection: one of the adapter's exact managed paths exists (user
 *   `<homeDir>/.config/muse/skills` or `<homeDir>/.config/muse/settings.json`;
 *   project `<projectRoot>/.agents/skills`, which is shared and therefore
 *   never proves Muse Code by itself).
 * - Skills: project scope `<projectRoot>/.agents/skills/<id>/SKILL.md`,
 *   user scope `<homeDir>/.config/muse/skills/<id>/SKILL.md`. Muse also
 *   discovers other roots (e.g. `~/.claude/skills`), but we write only the
 *   documented primary roots.
 * - MCP: user-only file `<homeDir>/.config/muse/settings.json`, top-level key
 *   `mcp_servers` (SNAKE CASE), and the file REQUIRES a top-level
 *   `"schema_version": 1`. No project-scope MCP file is documented, so
 *   project plans are warn-only with zero writes and `mcpConfigPath(project)`
 *   is null.
 * - Entry shapes: stdio `{ "transport": "stdio", command, args }`; remote
 *   `{ "transport": "streamable_http", url }`. `transport` is a REQUIRED key.
 *   We never emit `env`, `headers`, `enabled`, `mode` or `framing`, and never
 *   the string `"sse"` (the docs document streamable HTTP only).
 *
 * schema_version handling: when settings.json is created from nothing it is
 * written as `{ "schema_version": 1, "mcp_servers": { ... } }`. When an
 * existing file parses but lacks `schema_version`, we do NOT silently add it
 * (the user's file stays authoritative) but the plan carries a warn action
 * telling the user the file is missing the required `schema_version: 1`.
 * Invalid JSON throws (refusing to plan an overwrite).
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
 * Parse a Muse settings.json document. Throws when the JSON is invalid or the
 * top-level / `mcp_servers` shape is not an object — refusing to plan an edit
 * over a settings file that holds unrelated user settings we cannot safely
 * merge into.
 */
function parseMuseSettingsText(text: string): Record<string, unknown> {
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
  if (parsed['mcp_servers'] !== undefined && !isPlainObject(parsed['mcp_servers'])) {
    throw new Error(
      'Existing settings.json has a non-object "mcp_servers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/** True when an existing document is missing the required `schema_version`. */
function lacksSchemaVersion(doc: Record<string, unknown>): boolean {
  return doc['schema_version'] === undefined;
}

/**
 * Build the Muse Code settings.json entry for a catalog MCP. Remote entries
 * become `{ transport: "streamable_http", url }`; stdio entries become
 * `{ transport: "stdio", command, args }`. No env/headers/enabled/mode/
 * framing keys are ever emitted and the transport is never `"sse"`.
 * Roadmap entries throw — callers that plan installs must warn-and-skip them
 * before reaching this helper.
 */
export function buildMuseEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { transport: 'streamable_http', url: mcp.install.url };
    case 'stdio':
      return { transport: 'stdio', command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Muse Code settings.json: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into settings.json text, preserving ALL unrelated
 * settings keys. `existingText` is null when the file does not exist yet: the
 * created document includes the required `schema_version: 1`. An existing
 * document that lacks `schema_version` is merged WITHOUT adding it (the
 * user's file stays authoritative; the adapter warns instead). When the entry
 * is already present and deep-equal, returns the original text unchanged with
 * `changed: false`. Throws on invalid existing JSON (refusing to plan an
 * overwrite).
 */
export function mergeMuseSettings(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { schema_version: 1, mcp_servers: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseMuseSettingsText(existingText);
  const servers = isPlainObject(doc['mcp_servers']) ? doc['mcp_servers'] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcp_servers: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from settings.json text, preserving everything else
 * (including `schema_version` when present; it is never added here). Reports
 * `removed: false` (and returns the text untouched) when the entry is absent.
 * Throws on invalid existing JSON.
 */
export function removeMuseEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseMuseSettingsText(existingText);
  const servers = doc['mcp_servers'];
  if (!isPlainObject(servers) || !Object.prototype.hasOwnProperty.call(servers, name)) {
    return { content: existingText, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers[name];
  const next = { ...doc, mcp_servers: nextServers };
  return { content: `${JSON.stringify(next, null, 2)}\n`, removed: true };
}

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'muse', 'skills')
    : join(ctx.projectRoot, '.agents', 'skills');
}

/**
 * MCP is user-scope only: `<homeDir>/.config/muse/settings.json`. Project
 * scope returns null — no project-scope MCP file is documented; project plans
 * are warn-only.
 */
function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user' ? join(ctx.homeDir, '.config', 'muse', 'settings.json') : null;
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcp_servers.${name} (streamable_http ${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ mcp_servers.${name} (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ mcp_servers.${name}`;
}

/**
 * Warn action when an existing settings.json is missing the documented
 * required `schema_version: 1`. Returns an empty array when the file is
 * absent (a fresh file gets schema_version written) or already declares it.
 * Never mutates the user's file.
 */
function schemaVersionWarnings(existingText: string | null, configPath: string): PlanAction[] {
  if (existingText === null || existingText.trim() === '') return [];
  const doc = parseMuseSettingsText(existingText);
  if (!lacksSchemaVersion(doc)) return [];
  return [
    {
      type: 'warn',
      message: `settings.json at ${configPath} is missing required schema_version: 1 (Muse Code requires it); leaving the file's existing content untouched — add it manually.`,
    },
  ];
}

function collectServerKeys(text: string | null, into: Set<string>): void {
  if (text === null) return;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isPlainObject(parsed) && isPlainObject(parsed['mcp_servers'])) {
      for (const key of Object.keys(parsed['mcp_servers'])) into.add(key);
    }
  } catch {
    // Invalid settings.json: report no servers rather than throwing.
  }
}

export const museAdapter: AgentAdapter = {
  id: 'muse',
  displayName: 'Muse Code',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Muse Code', [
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Muse Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    if (ctx.scope === 'project') {
      return [
        {
          type: 'warn',
          message:
            `Muse Code has no project-scope MCP file; use user scope to install MCP server "${name}" ` +
            `(~/.config/muse/settings.json).`,
        },
      ];
    }

    const configPath = join(ctx.homeDir, '.config', 'muse', 'settings.json');
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildMuseEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeMuseSettings(existing, name, entry);
    const schemaWarnings = schemaVersionWarnings(existing, configPath);
    if (!changed) {
      return [
        ...schemaWarnings,
        {
          type: 'warn',
          message: `MCP server "${name}" in ${configPath} is already up to date.`,
        },
      ];
    }
    return [
      ...schemaWarnings,
      {
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description:
          existing === null
            ? `Add MCP server "${name}" to Muse Code user settings`
            : `Update MCP server "${name}" in Muse Code user settings`,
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
          description: `Remove skill "${skillId}" from Muse Code skills directory`,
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

    if (ctx.scope === 'project') {
      return [
        {
          type: 'warn',
          message:
            `Muse Code has no project-scope MCP file; MCP server "${name}" cannot be removed at project scope. ` +
            `Use user scope to remove it from ~/.config/muse/settings.json.`,
        },
      ];
    }

    const configPath = join(ctx.homeDir, '.config', 'muse', 'settings.json');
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
    const doc = parseMuseSettingsText(existing);
    const servers = isPlainObject(doc['mcp_servers']) ? doc['mcp_servers'] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (user scope).`,
        },
      ];
    }

    const { content } = removeMuseEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildMuseEntry(mcp);
    const actions: PlanAction[] = schemaVersionWarnings(existing, configPath);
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
      description: `Remove MCP server "${name}" from Muse Code user settings`,
      redactedDiff: `- mcp_servers.${name}`,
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

    // MCP is user-scope only: project scope reports no servers.
    const mcpServerSet = new Set<string>();
    if (ctx.scope === 'user') {
      collectServerKeys(
        readTextIfExists(join(ctx.homeDir, '.config', 'muse', 'settings.json')),
        mcpServerSet,
      );
    }
    return { skills, mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // An absent file is valid: Muse Code simply has no user MCP servers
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
    if (parsed['mcp_servers'] !== undefined && !isPlainObject(parsed['mcp_servers'])) {
      return { valid: false, errors: ['"mcp_servers" must be an object.'] };
    }
    return { valid: true, errors: [] };
  },
};

export default museAdapter;
