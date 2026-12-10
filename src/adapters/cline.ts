import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Cline adapter.
 *
 * Verified Cline facts (official docs.cline.bot + repo-code corroboration,
 * accessed 2026-12-09):
 * - Skills work at BOTH scopes: user scope
 *   `~/.cline/skills/<id>/SKILL.md`, project scope
 *   `<projectRoot>/.cline/skills/<id>/SKILL.md`.
 * - MCP has a SINGLE user-scope settings file only:
 *   `~/.cline/data/settings/cline_mcp_settings.json` with shape
 *   `{ "mcpServers": { "<name>": { ... } } }`. No project-scoped MCP file is
 *   documented, so project-scope MCP installs/removals are warn-only.
 * - Environment overrides are NOT honored here (honest limitation): the
 *   product itself resolves `CLINE_MCP_SETTINGS_PATH`, then
 *   `CLINE_DATA_DIR/settings/cline_mcp_settings.json`, then
 *   `CLINE_DIR/data/settings/cline_mcp_settings.json`. This adapter writes
 *   the DEFAULT path only and deliberately never reads `process.env` — its
 *   path resolution sees only the injected `homeDir`. Users relying on those
 *   overrides must adjust their setup outside hackkit.
 * - Entry shape is the nested transport form (the CLI-written canonical
 *   form; flat-form acceptance by the CLI reader is unverified — the
 *   extension accepts both, so we always emit nested):
 *   stdio `{ "transport": { "type": "stdio", "command": "npx", "args": [...] } }`,
 *   remote `{ "transport": { "type": "streamableHttp", "url": "..." } }`.
 *   Transport type strings are exact: `"stdio" | "streamableHttp" | "sse"`
 *   (camelCase, no hyphen). We NEVER emit `"sse"` and NEVER omit the remote
 *   type (omission defaults to legacy sse). We emit no
 *   disabled/autoApprove/env/headers/oauth keys, and therefore no
 *   `${...}` expansion placeholders.
 * - The settings file also stores per-server OAuth state. Merges are
 *   structural on `mcpServers`: unrelated top-level keys and every other
 *   server's entry (including any oauth state) are preserved untouched;
 *   our own entries never contain oauth.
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
 * Parse a `cline_mcp_settings.json` document. Throws when the JSON is invalid
 * or the top-level/`mcpServers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into.
 */
function parseMcpJsonText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing cline_mcp_settings.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      'Existing cline_mcp_settings.json is not a JSON object; refusing to plan an overwrite.',
    );
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing cline_mcp_settings.json has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Cline nested-transport entry for a catalog MCP. Remote entries
 * become `{ transport: { type: "streamableHttp", url } }`; stdio entries
 * become `{ transport: { type: "stdio", command, args } }`. The remote type
 * is always explicit (omission would default to legacy sse, which we never
 * emit). Roadmap entries throw — callers that plan installs must
 * warn-and-skip them before reaching this helper.
 */
export function buildClineEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { transport: { type: 'streamableHttp', url: mcp.install.url } };
    case 'stdio':
      return {
        transport: { type: 'stdio', command: mcp.install.command, args: [...mcp.install.args] },
      };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Cline config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into `cline_mcp_settings.json` text, preserving
 * unrelated top-level keys and other `mcpServers` entries (including their
 * OAuth state) untouched. `existingText` is null when the file does not
 * exist yet. When the entry is already present and deep-equal, returns the
 * original text unchanged with `changed: false`. Throws on invalid existing
 * JSON (refusing to plan an overwrite).
 */
export function mergeClineMcpJson(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcpServers: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseMcpJsonText(existingText);
  const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcpServers: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from `cline_mcp_settings.json` text, preserving
 * everything else (including other servers' OAuth state). Reports
 * `removed: false` (and returns the text untouched) when the entry is
 * absent. Throws on invalid existing JSON.
 */
export function removeClineMcpEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseMcpJsonText(existingText);
  const servers = doc['mcpServers'];
  if (!isPlainObject(servers) || !Object.prototype.hasOwnProperty.call(servers, name)) {
    return { content: existingText, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers[name];
  const next = { ...doc, mcpServers: nextServers };
  return { content: `${JSON.stringify(next, null, 2)}\n`, removed: true };
}

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.cline', 'skills')
    : join(ctx.projectRoot, '.cline', 'skills');
}

/**
 * The single user-scope MCP settings file. Project scope deliberately
 * returns null: Cline documents no project-scoped MCP file.
 */
function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.cline', 'data', 'settings', 'cline_mcp_settings.json')
    : null;
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers.${name} (streamableHttp ${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ mcpServers.${name} (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ mcpServers.${name}`;
}

function collectServerKeys(value: unknown, into: Set<string>): void {
  if (!isPlainObject(value)) return;
  const servers = value['mcpServers'];
  if (isPlainObject(servers)) {
    for (const key of Object.keys(servers)) into.add(key);
  }
}

const NO_PROJECT_MCP_MESSAGE =
  'Cline has no project-scoped MCP file; use user scope';

export const clineAdapter: AgentAdapter = {
  id: 'cline',
  displayName: 'Cline',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Cline', [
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

    if (ctx.scope === 'project') {
      return [
        {
          type: 'warn',
          message:
            `MCP server "${name}" was not installed (project scope): ${NO_PROJECT_MCP_MESSAGE} ` +
            `(${mcp.name}).`,
        },
      ];
    }

    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Cline (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx)!;
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildClineEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeClineMcpJson(existing, name, entry);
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
            ? `Add MCP server "${name}" to Cline user config`
            : `Update MCP server "${name}" in Cline user config`,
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
          description: `Remove skill "${skillId}" from Cline skills directory`,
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
            `MCP server "${name}" was not removed (project scope): ${NO_PROJECT_MCP_MESSAGE} ` +
            `(${mcp.name}).`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx)!;
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No cline_mcp_settings.json at ${configPath}; MCP server "${name}" is not present (user scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseMcpJsonText(existing);
    const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (user scope).`,
        },
      ];
    }

    const { content } = removeClineMcpEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildClineEntry(mcp);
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
      description: `Remove MCP server "${name}" from Cline user config`,
      redactedDiff: `- mcpServers.${name}`,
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

    // mcpServers keys are only meaningful at user scope: there is no
    // project-scoped MCP file, so project scope always reports none.
    const mcpServerSet = new Set<string>();
    if (ctx.scope === 'user') {
      try {
        const text = readTextIfExists(mcpConfigPathFor(ctx)!);
        if (text !== null) {
          collectServerKeys(JSON.parse(text) as unknown, mcpServerSet);
        }
      } catch {
        mcpServerSet.clear();
      }
    }
    return { skills, mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // An absent file is valid: installs create the file on demand.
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

export default clineAdapter;
