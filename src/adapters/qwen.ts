import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Qwen Code adapter.
 *
 * Verified Qwen Code facts (official qwenlm.github.io docs, accessed
 * 2026-12-09):
 * - Skills: user scope `~/.qwen/skills/<id>/SKILL.md`, project scope
 *   `<projectRoot>/.qwen/skills/<id>/SKILL.md`. Qwen Code also reads the
 *   `.agents/skills` compatibility location, but `.qwen` wins on a clash and
 *   is what we write.
 * - MCP servers live in `settings.json`: user scope `~/.qwen/settings.json`,
 *   project scope `<projectRoot>/.qwen/settings.json`, under the top-level
 *   `mcpServers` key. Qwen Code also reads a project `.mcp.json` and keeps a
 *   separate top-level `mcp` object (`allowed`, `excluded`, `serverCommand`,
 *   `toolIdleTimeoutMs`); merges preserve that object untouched and never
 *   write it.
 * - Entry schema: stdio entries are `{ command, args }`; remote entries are
 *   Streamable HTTP as `{ httpUrl }` (never `url`, which means legacy SSE and
 *   is never emitted). There is no `type` key. Optional keys (`env`,
 *   `headers`, `trust`, `timeout`, `oauth`, ...) are never emitted in v1: no
 *   secrets are written. Qwen Code supports `$VAR`/`${VAR}` expansion in
 *   config values, but v1 emits no env values at all.
 * - Comments in settings JSON are not documented, so the standard
 *   `JSON.parse` refusal path covers them: a commented settings file is
 *   treated as invalid JSON and refused rather than overwritten.
 *
 * Server names are catalog ids, asserted against the same conservative
 * `[A-Za-z0-9][A-Za-z0-9_-]*` pattern used for other JSON-config agents.
 *
 * All plan methods are pure (sync filesystem reads only); nothing is written
 * here — the planner applies the returned actions.
 */

const MCP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Throw unless `name` is a valid Qwen Code MCP server name. */
function assertValidQwenServerName(name: string): void {
  if (!MCP_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid Qwen Code MCP server name "${name}": ` +
        `server names must match [A-Za-z0-9][A-Za-z0-9_-]*.`,
    );
  }
}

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
 * Parse a Qwen Code `settings.json` document. Throws when the JSON is invalid
 * or the top-level/`mcpServers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into. The top-level `mcp` object
 * is deliberately not validated: we never read or write it, only preserve it.
 */
function parseQwenSettingsText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing Qwen Code settings.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      'Existing Qwen Code settings.json is not a JSON object; refusing to plan an overwrite.',
    );
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing Qwen Code settings.json has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Qwen Code `settings.json` entry for a catalog MCP. Remote
 * (Streamable HTTP) entries become `{ httpUrl }` — never `url`, which Qwen
 * Code reserves for legacy SSE; stdio entries become `{ command, args }`.
 * There is no `type` key, and no optional keys (`env`, `headers`, `trust`,
 * `timeout`, `oauth`, ...) are emitted. Roadmap entries throw — callers that
 * plan installs must warn-and-skip them before reaching this helper.
 */
export function buildQwenEntry(mcp: McpEntry): Record<string, unknown> {
  assertValidQwenServerName(mcp.id);
  switch (mcp.install.kind) {
    case 'remote':
      return { httpUrl: mcp.install.url };
    case 'stdio':
      return { command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Qwen Code config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into `settings.json` text, preserving unrelated
 * top-level keys (including Qwen Code's separate top-level `mcp` object) and
 * other `mcpServers` entries. `existingText` is null when the file does not
 * exist yet. When the entry is already present and deep-equal, returns the
 * original text unchanged with `changed: false`. Throws on invalid existing
 * JSON (refusing to plan an overwrite) and on invalid names.
 */
export function mergeQwenSettings(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  assertValidQwenServerName(name);
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcpServers: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseQwenSettingsText(existingText);
  const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcpServers: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from `settings.json` text, preserving everything
 * else. Reports `removed: false` (and returns the text untouched) when the
 * entry is absent. Throws on invalid existing JSON and on invalid names.
 */
export function removeQwenEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  assertValidQwenServerName(name);
  const doc = parseQwenSettingsText(existingText);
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
    ? join(ctx.homeDir, '.qwen', 'skills')
    : join(ctx.projectRoot, '.qwen', 'skills');
}

/** Both scopes have a hackkit-editable `settings.json`. */
function mcpConfigPathFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.qwen', 'settings.json')
    : join(ctx.projectRoot, '.qwen', 'settings.json');
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers.${name} (httpUrl ${mcp.install.url})`;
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

export const qwenAdapter: AgentAdapter = {
  id: 'qwen',
  displayName: 'Qwen Code',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Qwen Code', [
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
    assertValidQwenServerName(mcp.id);
    const name = mcp.id;
    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Qwen Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildQwenEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeQwenSettings(existing, name, entry);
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
            ? `Add MCP server "${name}" to Qwen Code ${ctx.scope} settings`
            : `Update MCP server "${name}" in Qwen Code ${ctx.scope} settings`,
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
          description: `Remove skill "${skillId}" from Qwen Code skills directory`,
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
    assertValidQwenServerName(mcp.id);
    const name = mcp.id;
    const configPath = mcpConfigPathFor(ctx);
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No settings.json at ${configPath}; MCP server "${name}" is not present (${ctx.scope} scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseQwenSettingsText(existing);
    const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeQwenEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildQwenEntry(mcp);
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
      description: `Remove MCP server "${name}" from Qwen Code ${ctx.scope} settings`,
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
    // An absent file is valid: a scope without `settings.json` simply has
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
    if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
      return { valid: false, errors: ['"mcpServers" must be an object.'] };
    }
    return { valid: true, errors: [] };
  },
};

export default qwenAdapter;
