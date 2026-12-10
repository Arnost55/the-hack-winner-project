import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Trae adapter (ByteDance).
 *
 * Verified Trae facts (official docs.trae.ai / docs.trae.cn, accessed
 * 2026-12-09):
 * - Skills work at BOTH scopes: project scope
 *   `<projectRoot>/.trae/skills/<id>/SKILL.md`, user scope
 *   `<homeDir>/.trae/skills/<id>/SKILL.md`. On Windows the product path is
 *   `%userprofile%/.trae/skills`, which is exactly the homeDir-relative path,
 *   so no platform branch is needed.
 * - MCP is PROJECT ONLY: `<projectRoot>/.trae/mcp.json` with shape
 *   `{ "mcpServers": { "<name>": { ... } } }`. NOTE: writing that file is not
 *   enough on its own — project MCP also requires enabling Trae's
 *   project-level MCP toggle in the app. Global MCP is configured through
 *   Trae's Settings UI and no literal OS path is documented for it, so
 *   `mcpConfigPath` returns null for user scope and user-scope MCP plans are
 *   warn-only with zero writes.
 * - Entry shapes: no `type` key is documented. stdio entries are
 *   `{ command, args }`; remote entries are `{ url }` only. No
 *   env/headers/timeout keys are emitted. `${workspaceFolder}` is the only
 *   documented expansion, and since the v1 catalog needs no expanded value we
 *   emit no `${...}` placeholders at all.
 * - Merge discipline matches Claude Code's project file: structural merge
 *   that preserves unrelated top-level keys and other servers, throws on
 *   invalid existing JSON, warns (no write) when already up to date, is
 *   overlay-aware for chained plans, and copies the on-disk baseHash.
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
 * Parse a Trae `mcp.json` document. Throws when the JSON is invalid or the
 * top-level/`mcpServers` shape is not an object — refusing to plan an edit
 * over a config we cannot safely merge into.
 */
function parseTraeMcpJsonText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing Trae mcp.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Existing Trae mcp.json is not a JSON object; refusing to plan an overwrite.');
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing Trae mcp.json has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Trae `mcp.json` entry for a catalog MCP. Remote entries become
 * `{ url }` (no `type` key is documented for Trae); stdio entries become
 * `{ command, args }`. No env/headers/timeout keys are emitted and no
 * `${...}` expansion placeholders are produced. Roadmap entries throw —
 * callers that plan installs must warn-and-skip them before reaching this
 * helper.
 */
export function buildTraeEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { url: mcp.install.url };
    case 'stdio':
      return { command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Trae config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into Trae `mcp.json` text, preserving unrelated
 * top-level keys and other `mcpServers` entries. `existingText` is null when
 * the file does not exist yet. When the entry is already present and
 * deep-equal, returns the original text unchanged with `changed: false`.
 * Throws on invalid existing JSON (refusing to plan an overwrite).
 */
export function mergeTraeMcpJson(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcpServers: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseTraeMcpJsonText(existingText);
  const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcpServers: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from Trae `mcp.json` text, preserving everything
 * else. Reports `removed: false` (and returns the text untouched) when the
 * entry is absent. Throws on invalid existing JSON.
 */
export function removeTraeMcpEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseTraeMcpJsonText(existingText);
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
    ? join(ctx.homeDir, '.trae', 'skills')
    : join(ctx.projectRoot, '.trae', 'skills');
}

/**
 * Project scope has a hackkit-editable `.trae/mcp.json`. User scope
 * deliberately returns null: global MCP lives behind Trae's Settings UI and
 * no literal OS path is documented, so hackkit never targets it.
 */
function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user' ? null : join(ctx.projectRoot, '.trae', 'mcp.json');
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers.${name} (url ${mcp.install.url})`;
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

const NO_USER_MCP_MESSAGE =
  "global MCP is configured through Trae's Settings UI; hackkit cannot safely target it";

export const traeAdapter: AgentAdapter = {
  id: 'trae',
  displayName: 'Trae',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Trae', [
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

    if (ctx.scope === 'user') {
      return [
        {
          type: 'warn',
          message:
            `MCP server "${name}" was not installed (user scope): ${NO_USER_MCP_MESSAGE} ` +
            `(${mcp.name}).`,
        },
      ];
    }

    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Trae (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx)!;
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildTraeEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeTraeMcpJson(existing, name, entry);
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
            ? `Add MCP server "${name}" to Trae project config (enable Trae's project-level MCP toggle to activate it)`
            : `Update MCP server "${name}" in Trae project config`,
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
          description: `Remove skill "${skillId}" from Trae skills directory`,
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

    if (ctx.scope === 'user') {
      return [
        {
          type: 'warn',
          message:
            `MCP server "${name}" was not removed (user scope): ${NO_USER_MCP_MESSAGE} ` +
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
          message: `No Trae mcp.json at ${configPath}; MCP server "${name}" is not present (project scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseTraeMcpJsonText(existing);
    const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (project scope).`,
        },
      ];
    }

    const { content } = removeTraeMcpEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildTraeEntry(mcp);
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
      description: `Remove MCP server "${name}" from Trae project config`,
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

    // mcpServers keys are only readable at project scope: user scope has no
    // hackkit-targetable MCP file, so it always reports none.
    const mcpServerSet = new Set<string>();
    if (ctx.scope === 'project') {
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
    // An absent file is valid: a project without `mcp.json` simply has no
    // project-scope MCP servers, and installs create the file on demand.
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

export default traeAdapter;
