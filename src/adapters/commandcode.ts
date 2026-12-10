import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Command Code adapter.
 *
 * Verified Command Code facts (official docs commandcode.ai/docs/mcp and
 * /docs/skills, accessed 2026-12-09; CLI binary `cmd`):
 * - Skills: project scope `<projectRoot>/.commandcode/skills/<id>/SKILL.md`,
 *   user scope `<homeDir>/.commandcode/skills/<id>/SKILL.md`.
 * - MCP project scope: `<projectRoot>/.mcp.json`; MCP user scope:
 *   `<homeDir>/.commandcode/mcp.json`. Top-level shape is
 *   `{ "mcpServers": { "<name>": { ... } } }` in both files.
 * - Command Code also has a local scope at
 *   `~/.commandcode/projects/<slug>/mcp.json`, which is deliberately NOT
 *   targeted here: the `<slug>` algorithm is undocumented, and hackkit's
 *   `Scope` is only `project | user`, so there is no honest way to map a
 *   hackkit scope onto that per-project local directory.
 * - Entry shapes: stdio entries become
 *   `{ "transport": "stdio", "command": "npx", "args": [...] }` (the
 *   canonical key is `transport` — never emit a `type` key); remote entries
 *   become `{ "transport": "http", "url": "..." }`. We NEVER emit SSE
 *   entries or env/headers/oauth keys: the v1 catalog is OAuth/no-key, so
 *   no secrets or `${...}` expansion placeholders are ever produced.
 * - Project-scope servers only start after the folder is trusted, so
 *   project-scope plans carry a trust warning (mirroring the Codex
 *   adapter's trusted-project warn pattern).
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
 * Parse an MCP config document. Throws when the JSON is invalid or the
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
      `Existing MCP config is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Existing MCP config is not a JSON object; refusing to plan an overwrite.');
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing MCP config has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Command Code MCP entry for a catalog MCP. Remote entries become
 * `{ transport: "http", url }`; stdio entries become
 * `{ transport: "stdio", command, args }`. The canonical key is `transport`;
 * we never emit `type`, SSE, or env/headers/oauth keys. Roadmap entries
 * throw — callers that plan installs must warn-and-skip them before
 * reaching this helper.
 */
export function buildCommandCodeEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { transport: 'http', url: mcp.install.url };
    case 'stdio':
      return { transport: 'stdio', command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Command Code config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into MCP config text, preserving unrelated
 * top-level keys and other `mcpServers` entries. `existingText` is null when
 * the file does not exist yet. When the entry is already present and
 * deep-equal, returns the original text unchanged with `changed: false`.
 * Throws on invalid existing JSON (refusing to plan an overwrite).
 */
export function mergeCommandCodeMcpJson(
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
 * Remove one server entry from MCP config text, preserving everything else.
 * Reports `removed: false` (and returns the text untouched) when the entry
 * is absent. Throws on invalid existing JSON.
 */
export function removeCommandCodeMcpEntry(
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
    ? join(ctx.homeDir, '.commandcode', 'skills')
    : join(ctx.projectRoot, '.commandcode', 'skills');
}

/**
 * Both scopes have a hackkit-editable MCP file: project scope is
 * `<projectRoot>/.mcp.json`, user scope is `<homeDir>/.commandcode/mcp.json`.
 * (Command Code's local scope `~/.commandcode/projects/<slug>/mcp.json` is
 * deliberately not targeted — see the header comment.)
 */
function mcpConfigPathFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.commandcode', 'mcp.json')
    : join(ctx.projectRoot, '.mcp.json');
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers.${name} (http ${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ mcpServers.${name} (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ mcpServers.${name}`;
}

function trustWarnAction(ctx: InstallContext, configPath: string, name: string): PlanAction {
  void ctx;
  return {
    type: 'warn',
    message:
      `Project-scope Command Code config (${configPath}) is only loaded in trusted projects; ` +
      `project servers start only after folder trust — trust this folder in Command Code ` +
      `or MCP server "${name}" will not be available.`,
  };
}

function collectServerKeys(value: unknown, into: Set<string>): void {
  if (!isPlainObject(value)) return;
  const servers = value['mcpServers'];
  if (isPlainObject(servers)) {
    for (const key of Object.keys(servers)) into.add(key);
  }
}

export const commandCodeAdapter: AgentAdapter = {
  id: 'commandcode',
  displayName: 'Command Code',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Command Code', [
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Command Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildCommandCodeEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeCommandCodeMcpJson(existing, name, entry);
    if (!changed) {
      const actions: PlanAction[] = [
        {
          type: 'warn',
          message: `MCP server "${name}" in ${configPath} is already up to date.`,
        },
      ];
      if (ctx.scope === 'project') {
        actions.push(trustWarnAction(ctx, configPath, name));
      }
      return actions;
    }
    const scopeLabel = ctx.scope === 'user' ? 'user' : 'project';
    const actions: PlanAction[] = [
      {
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description:
          existing === null
            ? `Add MCP server "${name}" to Command Code ${scopeLabel} config`
            : `Update MCP server "${name}" in Command Code ${scopeLabel} config`,
        redactedDiff: mcpDiffSummary(mcp, name),
      },
    ];
    if (ctx.scope === 'project') {
      actions.push(trustWarnAction(ctx, configPath, name));
    }
    return actions;
  },

  planRemoveSkill(ctx, skillId) {
    const dir = join(skillsDirFor(ctx), skillId);
    if (existsSync(join(dir, 'SKILL.md'))) {
      return [
        {
          type: 'delete-dir',
          path: dir,
          description: `Remove skill "${skillId}" from Command Code skills directory`,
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
    // File removal applies at BOTH scopes (unlike Claude's user scope):
    // user scope edits ~/.commandcode/mcp.json by merging out the entry.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No MCP config at ${configPath}; MCP server "${name}" is not present (${ctx.scope} scope).`,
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
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeCommandCodeMcpEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildCommandCodeEntry(mcp);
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
      description: `Remove MCP server "${name}" from Command Code ${ctx.scope} config`,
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
    // An absent file is valid: a project without `.mcp.json` simply has no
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

export default commandCodeAdapter;
