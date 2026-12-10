import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Amp (ampcode) adapter.
 *
 * Verified Amp facts (official ampcode.com docs, accessed 2026-12-09):
 * - Skills: project scope `<projectRoot>/.agents/skills/<id>/SKILL.md`, user
 *   scope `<homeDir>/.config/agents/skills/<id>/SKILL.md`. Amp searches
 *   `~/.config/agents/skills` first; that directory is the documented
 *   `--global` install target.
 * - MCP settings: project `<projectRoot>/.amp/settings.json`, user
 *   `<homeDir>/.config/amp/settings.json`; an existing `.jsonc` sibling is
 *   preferred over `.json` (same target-resolution style as OpenCode).
 * - Top-level key is the literal dotted property `amp.mcpServers` (i.e.
 *   `{ "amp.mcpServers": { "<name>": { ... } } }`). Entry shapes: stdio
 *   `{ command, args }`; remote `{ url }` only. There is no `type` key, and
 *   no env/headers/includeTools keys are emitted (the v1 catalog is
 *   OAuth/no-key). Amp supports `${VAR_NAME}` expansion, but v1 emits none.
 * - Workspace (project-scope) MCP servers must be approved by the user with
 *   `amp mcp approve`, so project install plans carry a warn action saying so.
 * - Detect: `<homeDir>/.config/amp` exists.
 *
 * All plan methods are pure (sync filesystem reads only); nothing is written
 * here — the planner applies the returned actions.
 */

/** Exact top-level settings key Amp reads for MCP servers (a literal dotted key). */
const MCP_SERVERS_KEY = 'amp.mcpServers';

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
 * Parse an Amp settings document. Throws when the JSON is invalid or the
 * top-level / `amp.mcpServers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into.
 *
 * JSONC safety: Amp also reads `.jsonc`, but hackkit edits with a plain
 * `JSON.parse` + `JSON.stringify` round-trip, which cannot preserve comments.
 * A `.jsonc` file with comments or trailing commas therefore fails parse and
 * is refused (never overwritten) until a comment-preserving editor exists.
 */
function parseAmpSettingsText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing Amp settings is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Existing Amp settings is not a JSON object; refusing to plan an overwrite.');
  }
  if (parsed[MCP_SERVERS_KEY] !== undefined && !isPlainObject(parsed[MCP_SERVERS_KEY])) {
    throw new Error(
      `Existing Amp settings has a non-object "${MCP_SERVERS_KEY}" value; refusing to plan an overwrite.`,
    );
  }
  return parsed;
}

function serversOf(doc: Record<string, unknown>): Record<string, unknown> {
  const servers = doc[MCP_SERVERS_KEY];
  return isPlainObject(servers) ? servers : {};
}

/**
 * Build the Amp `amp.mcpServers` entry for a catalog MCP. Remote entries
 * become `{ url }` (no type key, no headers); stdio entries become
 * `{ command, args }` (no env). Roadmap entries throw — callers that plan
 * installs must warn-and-skip them before reaching this helper.
 */
export function buildAmpEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { url: mcp.install.url };
    case 'stdio':
      return { command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into an Amp settings file: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into Amp settings text under the literal
 * `amp.mcpServers` key, preserving unrelated top-level settings and other
 * server entries. `existingText` is null when the file does not exist yet.
 * When the entry is already present and deep-equal, returns the original
 * text unchanged with `changed: false`. Throws on invalid existing JSON
 * (refusing to plan an overwrite).
 */
export function mergeAmpSettings(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { [MCP_SERVERS_KEY]: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseAmpSettingsText(existingText);
  const servers = serversOf(doc);
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, [MCP_SERVERS_KEY]: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from Amp settings text, preserving everything
 * else. Reports `removed: false` (and returns the text untouched) when the
 * entry is absent. Throws on invalid existing JSON.
 */
export function removeAmpEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseAmpSettingsText(existingText);
  const servers = doc[MCP_SERVERS_KEY];
  if (!isPlainObject(servers) || !Object.prototype.hasOwnProperty.call(servers, name)) {
    return { content: existingText, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers[name];
  const next = { ...doc, [MCP_SERVERS_KEY]: nextServers };
  return { content: `${JSON.stringify(next, null, 2)}\n`, removed: true };
}

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'agents', 'skills')
    : join(ctx.projectRoot, '.agents', 'skills');
}

/** Base settings file for the scope (`settings.json` is the creation default). */
function settingsJsonPathFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'amp', 'settings.json')
    : join(ctx.projectRoot, '.amp', 'settings.json');
}

/**
 * Resolve the MCP settings file for the scope: an existing (or pending in the
 * planner `overlay`) `.jsonc` sibling wins, otherwise `settings.json`.
 */
function mcpConfigPathFor(
  ctx: InstallContext,
  overlay?: ReadonlyMap<string, string>,
): string {
  const jsonPath = settingsJsonPathFor(ctx);
  const jsoncPath = jsonPath.replace(/\.json$/, '.jsonc');
  if (overlay?.has(jsoncPath) || existsSync(jsoncPath)) return jsoncPath;
  return jsonPath;
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ ${MCP_SERVERS_KEY}.${name} (remote ${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ ${MCP_SERVERS_KEY}.${name} (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ ${MCP_SERVERS_KEY}.${name}`;
}

function collectServerKeys(value: unknown, into: Set<string>): void {
  if (!isPlainObject(value)) return;
  const servers = value[MCP_SERVERS_KEY];
  if (isPlainObject(servers)) {
    for (const key of Object.keys(servers)) into.add(key);
  }
}

/** Warn action telling the user to approve newly written workspace servers. */
function approveWarnAction(name: string): PlanAction {
  return {
    type: 'warn',
    message:
      `Amp requires approving workspace MCP servers: run \`amp mcp approve\` to approve "${name}" ` +
      `after it is written to the project settings file.`,
  };
}

export const ampAdapter: AgentAdapter = {
  id: 'amp',
  displayName: 'Amp',

  async detect(ctx) {
    // Project skills live in the shared `.agents` tree (ignored by the
    // helper); Amp's own skills/MCP paths prove that Amp is installed.
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Amp', [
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Amp (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx, overlay);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildAmpEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeAmpSettings(existing, name, entry);
    if (!changed) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" in ${configPath} is already up to date.`,
        },
      ];
    }
    const actions: PlanAction[] = [
      {
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description:
          existing === null
            ? `Add MCP server "${name}" to Amp ${ctx.scope} settings`
            : `Update MCP server "${name}" in Amp ${ctx.scope} settings`,
        redactedDiff: mcpDiffSummary(mcp, name),
      },
    ];
    // Workspace (project-scope) servers are gated behind `amp mcp approve`.
    if (ctx.scope === 'project') actions.push(approveWarnAction(name));
    return actions;
  },

  planRemoveSkill(ctx, skillId) {
    const dir = join(skillsDirFor(ctx), skillId);
    if (existsSync(join(dir, 'SKILL.md'))) {
      return [
        {
          type: 'delete-dir',
          path: dir,
          description: `Remove skill "${skillId}" from Amp skills directory`,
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

    const configPath = mcpConfigPathFor(ctx, overlay);
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No Amp settings at ${configPath}; MCP server "${name}" is not present (${ctx.scope} scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseAmpSettingsText(existing);
    const servers = serversOf(doc);
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeAmpEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildAmpEntry(mcp);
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
      description: `Remove MCP server "${name}" from Amp ${ctx.scope} settings`,
      redactedDiff: `- ${MCP_SERVERS_KEY}.${name}`,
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
    // An absent file is valid: an Amp project/user without settings simply
    // has no MCP servers configured, and installs create the file on demand.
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
    if (parsed[MCP_SERVERS_KEY] !== undefined && !isPlainObject(parsed[MCP_SERVERS_KEY])) {
      return { valid: false, errors: [`"${MCP_SERVERS_KEY}" must be an object.`] };
    }
    return { valid: true, errors: [] };
  },
};

export default ampAdapter;
