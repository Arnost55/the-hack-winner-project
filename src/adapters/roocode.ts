import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Roo Code adapter.
 *
 * Verified Roo Code facts (official docs + repo code, accessed 2026-12-09):
 * - Detection: one of the adapter's exact managed paths exists (the
 *   `.roo/skills` directories in both scopes, or project `.roo/mcp.json`;
 *   user-scope MCP has no derivable path and is never a detection surface).
 * - Skills: project scope `<projectRoot>/.roo/skills/<id>/SKILL.md`, user
 *   scope `<homeDir>/.roo/skills/<id>/SKILL.md`. Both scopes write skills.
 *   (`.roo` outranks `.agents`, so we always write `.roo`.) Roo Code also
 *   supports mode-specific skill variants under `skills-{mode}/`
 *   directories; those are deliberately NOT targeted by this adapter.
 * - MCP project scope: `<projectRoot>/.roo/mcp.json` with shape
 *   `{ "mcpServers": { "<name>": { ... } } }` — fully supported for both
 *   install and removal, written directly.
 * - MCP user/global scope: Roo Code stores its global MCP settings inside
 *   VS Code's extension storage, at
 *   `globalStorageUri/settings/mcp_settings.json` (i.e. under VS Code's
 *   globalStorage for the Roo Code extension). No literal OS path to that
 *   file is derivable from `homeDir` alone: the extension storage id and
 *   the host editor variant/profile (stable vs. Insiders, profile layout)
 *   are all unknown from the values this adapter receives, so any path we
 *   constructed here would be a guess (and we must not guess e.g. AppData
 *   paths). DECISION (fixed): user scope is WARN-ONLY for MCP.
 *   `mcpConfigPath(user)` therefore returns null, and
 *   `planMcpInstall`/`planRemoveMcp` at user scope return warn actions
 *   explaining that global settings live in VS Code storage and directing
 *   the user to the project scope or to Roo Code's own settings UI. They
 *   never write any file. User-scope SKILLS are unaffected: they use the
 *   literal `<homeDir>/.roo/skills/` directory above and still install.
 * - Entry shapes: stdio entries are `{ command, args }` with NO `type`
 *   key (the docs' stdio examples carry no `type`; `type` is required only
 *   together with `url`). Remote entries are
 *   `{ type: "streamable-http", url }` — the exact hyphenated string
 *   `"streamable-http"` (never `"sse"`, and never omitted: per the docs an
 *   omitted `type` on a remote entry is an error). No `env`, `headers`,
 *   `alwaysAllow`, `disabled`, `timeout`, `watchPaths`, or `disabledTools`
 *   keys are ever emitted. (`${env:NAME}` substitution is documented for
 *   args, but v1 emits none — the catalog carries no secrets.)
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
 * Parse a `.roo/mcp.json` document. Throws when the JSON is invalid or the
 * top-level/`mcpServers` shape is not an object — refusing to plan an edit
 * over a config we cannot safely merge into.
 */
function parseMcpJsonText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing .roo/mcp.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Existing .roo/mcp.json is not a JSON object; refusing to plan an overwrite.');
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing .roo/mcp.json has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Roo Code `.roo/mcp.json` entry for a catalog MCP. Remote entries
 * become `{ type: "streamable-http", url }`; stdio entries become
 * `{ command, args }` with NO `type` key. Roadmap entries throw — callers
 * that plan installs must warn-and-skip them before reaching this helper.
 */
export function buildRooEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { type: 'streamable-http', url: mcp.install.url };
    case 'stdio':
      return { command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Roo Code config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into `.roo/mcp.json` text, preserving unrelated
 * top-level keys and other `mcpServers` entries. `existingText` is null when
 * the file does not exist yet. When the entry is already present and
 * deep-equal, returns the original text unchanged with `changed: false`.
 * Throws on invalid existing JSON (refusing to plan an overwrite).
 */
export function mergeRooMcpJson(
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
 * Remove one server entry from `.roo/mcp.json` text, preserving everything
 * else. Reports `removed: false` (and returns the text untouched) when the
 * entry is absent. Throws on invalid existing JSON.
 */
export function removeRooMcpEntry(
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
    ? join(ctx.homeDir, '.roo', 'skills')
    : join(ctx.projectRoot, '.roo', 'skills');
}

function projectMcpConfigPath(ctx: InstallContext): string {
  return join(ctx.projectRoot, '.roo', 'mcp.json');
}

/**
 * Project scope has a hackkit-editable `.roo/mcp.json`. User scope
 * deliberately returns null: Roo Code's global MCP settings live in VS Code
 * extension storage (`globalStorageUri/settings/mcp_settings.json`), whose
 * literal OS path is not derivable from `homeDir` alone, so user-scope MCP
 * changes are warn-only and never written (see the header comment).
 */
function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user' ? null : projectMcpConfigPath(ctx);
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers.${name} (streamable-http ${mcp.install.url})`;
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

const USER_SCOPE_MCP_WARN =
  `Roo Code stores global MCP settings in VS Code extension storage ` +
  `(globalStorageUri/settings/mcp_settings.json), whose literal path cannot be derived from the home directory, ` +
  `so hackkit cannot write user-scope MCP settings for Roo Code. ` +
  `Use the project scope (which writes .roo/mcp.json in the project) or configure the server in Roo Code's own settings UI instead.`;

export const rooCodeAdapter: AgentAdapter = {
  id: 'roocode',
  displayName: 'Roo Code',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Roo Code', [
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Roo Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    if (ctx.scope === 'user') {
      // Warn-only: Roo Code's global MCP settings live in VS Code extension
      // storage (globalStorageUri/settings/mcp_settings.json) with no literal
      // path derivable from homeDir. Never guess a path; write nothing.
      return [
        {
          type: 'warn',
          message: `Cannot install MCP server "${name}" at user scope for Roo Code. ${USER_SCOPE_MCP_WARN}`,
        },
      ];
    }

    const configPath = projectMcpConfigPath(ctx);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildRooEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeRooMcpJson(existing, name, entry);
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
            ? `Add MCP server "${name}" to Roo Code project config`
            : `Update MCP server "${name}" in Roo Code project config`,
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
          description: `Remove skill "${skillId}" from Roo Code skills directory`,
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
      // Warn-only (see planMcpInstall): global settings live in VS Code
      // storage; nothing is written at user scope.
      return [
        {
          type: 'warn',
          message: `Cannot remove user-scope MCP server "${name}" for Roo Code. ${USER_SCOPE_MCP_WARN}`,
        },
      ];
    }

    const configPath = projectMcpConfigPath(ctx);
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No .roo/mcp.json at ${configPath}; MCP server "${name}" is not present (project scope).`,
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
          message: `MCP server "${name}" is not present in ${configPath} (project scope).`,
        },
      ];
    }

    const { content } = removeRooMcpEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildRooEntry(mcp);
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
      description: `Remove MCP server "${name}" from Roo Code project config`,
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

    // MCP keys come from the project file only: user-scope global settings
    // live in VS Code extension storage with no path derivable from homeDir,
    // so user scope reports no servers.
    const mcpServerSet = new Set<string>();
    try {
      if (ctx.scope === 'project') {
        const text = readTextIfExists(projectMcpConfigPath(ctx));
        if (text !== null) {
          collectServerKeys(JSON.parse(text) as unknown, mcpServerSet);
        }
      }
    } catch {
      mcpServerSet.clear();
    }
    return { skills, mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // An absent file is valid: a project without `.roo/mcp.json` simply has
    // no project-scope MCP servers, and installs create the file on demand.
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

export default rooCodeAdapter;
