import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * OpenCode adapter.
 *
 * Verified OpenCode facts (official docs, accessed 2026-12-09):
 * - Skills: project scope `<projectRoot>/.opencode/skills/<id>/SKILL.md`,
 *   user scope `<homeDir>/.config/opencode/skills/<id>/SKILL.md`.
 * - MCP config target resolution, checked in order (first existing wins):
 *   project: `<projectRoot>/opencode.json`, `<projectRoot>/opencode.jsonc`,
 *   `<projectRoot>/.opencode/opencode.json`,
 *   `<projectRoot>/.opencode/opencode.jsonc`; user:
 *   `<homeDir>/.config/opencode/opencode.json`,
 *   `<homeDir>/.config/opencode/opencode.jsonc`. When none exists, installs
 *   create `<projectRoot>/opencode.json` (project) or
 *   `<homeDir>/.config/opencode/opencode.json` (user).
 * - Top-level key: `mcp` -> `servers` -> `<name>`. Entry shapes: remote
 *   catalog entries become `{ type: "remote", url }` (no headers/oauth keys
 *   are emitted); stdio entries become
 *   `{ type: "local", command: ["npx", ...args] }` (argv array; no `-y` is
 *   added). No env/headers/secrets are emitted (the v1 catalog is
 *   OAuth/no-key).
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
 * Parse an OpenCode config document. Throws when the JSON is invalid or the
 * top-level/`mcp`/`mcp.servers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into.
 *
 * JSONC safety: OpenCode also reads `.jsonc` files, but hackkit edits with a
 * plain `JSON.parse` + `JSON.stringify` round-trip, which cannot preserve
 * comments. So a JSONC file with comments (`//` or `/*`) is refused by
 * hackkit (JSON.parse fails on comments) until a comment-preserving editor
 * exists, and JSONC with trailing commas fails parse the same way — also
 * refused. That is the documented safe behavior: we proceed only when
 * JSON.parse succeeded, and never plan an overwrite of a file we could not
 * parse. (No separate `//` substring check is done on parseable text:
 * legitimate string values such as `"https://…"` URLs contain `//`.)
 */
function parseOpenCodeJsonText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing OpenCode config is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      'Existing OpenCode config is not a JSON object; refusing to plan an overwrite.',
    );
  }
  if (parsed['mcp'] !== undefined && !isPlainObject(parsed['mcp'])) {
    throw new Error(
      'Existing OpenCode config has a non-object "mcp" value; refusing to plan an overwrite.',
    );
  }
  const mcp = parsed['mcp'];
  if (isPlainObject(mcp) && mcp['servers'] !== undefined && !isPlainObject(mcp['servers'])) {
    throw new Error(
      'Existing OpenCode config has a non-object "mcp.servers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

function mcpObjectOf(doc: Record<string, unknown>): Record<string, unknown> {
  return isPlainObject(doc['mcp']) ? doc['mcp'] : {};
}

function serversOf(doc: Record<string, unknown>): Record<string, unknown> {
  const mcp = mcpObjectOf(doc);
  return isPlainObject(mcp['servers']) ? mcp['servers'] : {};
}

/**
 * Build the OpenCode `mcp.servers` entry for a catalog MCP. Remote entries
 * become `{ type: "remote", url }`; stdio entries become
 * `{ type: "local", command: [command, ...args] }`. Roadmap entries throw —
 * callers that plan installs must warn-and-skip them before reaching this
 * helper.
 */
export function buildOpenCodeEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { type: 'remote', url: mcp.install.url };
    case 'stdio':
      return { type: 'local', command: [mcp.install.command, ...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into an OpenCode config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into an OpenCode config document, preserving
 * unrelated top-level keys, other `mcp` keys, and other `mcp.servers`
 * entries. `existingText` is null when the file does not exist yet. When the
 * entry is already present and deep-equal, returns the original text
 * unchanged with `changed: false`. Throws on invalid existing JSON
 * (refusing to plan an overwrite; see parseOpenCodeJsonText for JSONC).
 */
export function mergeOpenCodeJson(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcp: { servers: { [name]: entry } } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseOpenCodeJsonText(existingText);
  const mcpObj = mcpObjectOf(doc);
  const servers = serversOf(doc);
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcp: { ...mcpObj, servers: { ...servers, [name]: entry } } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from an OpenCode config document, preserving
 * everything else. Reports `removed: false` (and returns the text untouched)
 * when the entry is absent. Throws on invalid existing JSON.
 */
export function removeOpenCodeEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseOpenCodeJsonText(existingText);
  const mcpObj = mcpObjectOf(doc);
  const servers = serversOf(doc);
  if (!Object.prototype.hasOwnProperty.call(servers, name)) {
    return { content: existingText, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers[name];
  const next = { ...doc, mcp: { ...mcpObj, servers: nextServers } };
  return { content: `${JSON.stringify(next, null, 2)}\n`, removed: true };
}

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'opencode', 'skills')
    : join(ctx.projectRoot, '.opencode', 'skills');
}

/**
 * Native Markdown agent files (verified at https://opencode.ai/docs/agents/,
 * accessed 2026-12-11): project `<root>/.opencode/agents/<name>.md`, user
 * `~/.config/opencode/agents/<name>.md`.
 */
function agentsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'opencode', 'agents')
    : join(ctx.projectRoot, '.opencode', 'agents');
}

/** Candidate MCP config paths in resolution order (first existing wins). */
function mcpConfigCandidatesFor(ctx: InstallContext): string[] {
  return ctx.scope === 'user'
    ? [
        join(ctx.homeDir, '.config', 'opencode', 'opencode.json'),
        join(ctx.homeDir, '.config', 'opencode', 'opencode.jsonc'),
      ]
    : [
        join(ctx.projectRoot, 'opencode.json'),
        join(ctx.projectRoot, 'opencode.jsonc'),
        join(ctx.projectRoot, '.opencode', 'opencode.json'),
        join(ctx.projectRoot, '.opencode', 'opencode.jsonc'),
      ];
}

/**
 * Resolve the MCP config file for the scope: the first candidate that exists
 * on disk (or is pending in the planner `overlay`) wins; when none exists,
 * the creation default (the first candidate) is returned.
 */
function mcpConfigPathFor(ctx: InstallContext, overlay?: ReadonlyMap<string, string>): string {
  const candidates = mcpConfigCandidatesFor(ctx);
  for (const candidate of candidates) {
    if (overlay?.has(candidate) || existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcp.servers.${name} (remote ${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ mcp.servers.${name} (local ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ mcp.servers.${name}`;
}

function collectServerKeys(value: unknown, into: Set<string>): void {
  if (!isPlainObject(value)) return;
  const mcp = value['mcp'];
  if (isPlainObject(mcp) && isPlainObject(mcp['servers'])) {
    for (const key of Object.keys(mcp['servers'])) into.add(key);
  }
}

export const opencodeAdapter: AgentAdapter = {
  id: 'opencode',
  displayName: 'OpenCode',
  subagentSupport: 'native',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'OpenCode', [
      skillsDirFor(user),
      skillsDirFor(project),
      ...mcpConfigCandidatesFor(user),
      ...mcpConfigCandidatesFor(project),
      agentsDirFor(user),
      agentsDirFor(project),
    ]);
  },

  skillsDir(ctx) {
    return skillsDirFor(ctx);
  },

  agentsDir(ctx) {
    return agentsDirFor(ctx);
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for OpenCode (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx, overlay);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildOpenCodeEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeOpenCodeJson(existing, name, entry);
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
            ? `Add MCP server "${name}" to OpenCode ${ctx.scope} config`
            : `Update MCP server "${name}" in OpenCode ${ctx.scope} config`,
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
          description: `Remove skill "${skillId}" from OpenCode skills directory`,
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

  planAgentInstall(ctx, entry, files, overlay) {
    const baseDir = agentsDirFor(ctx);
    return files.map((file) => {
      const path = join(baseDir, file.relativePath);
      // Overlay-aware read (same contract as planMcpInstall): a target already
      // carrying a pending write must base from the pending content, not the
      // stale on-disk file.
      const existing = overlay?.has(path) ? overlay.get(path)! : readTextIfExists(path);
      return {
        type: 'write-file',
        path,
        content: file.content,
        baseHash: baseHashOf(existing),
        description: `Install subagent "${entry.id}": ${file.relativePath}`,
      } satisfies PlanAction;
    });
  },

  planRemoveAgent(ctx, agentId) {
    const path = join(agentsDirFor(ctx), `${agentId}.md`);
    if (existsSync(path)) {
      return [
        {
          type: 'delete-file',
          path,
          description: `Remove subagent "${agentId}" from OpenCode agents directory`,
        },
      ];
    }
    return [
      {
        type: 'warn',
        message: `Subagent "${agentId}" not found at ${path}; nothing to remove.`,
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
          message: `No OpenCode config at ${configPath}; MCP server "${name}" is not present (${ctx.scope} scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseOpenCodeJsonText(existing);
    const servers = serversOf(doc);
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeOpenCodeEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildOpenCodeEntry(mcp);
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
      description: `Remove MCP server "${name}" from OpenCode ${ctx.scope} config`,
      redactedDiff: `- mcp.servers.${name}`,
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
    const subagents: string[] = [];
    const agentsBase = agentsDirFor(ctx);
    try {
      for (const entry of readdirSync(agentsBase, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          subagents.push(entry.name.slice(0, -'.md'.length));
        }
      }
    } catch {
      // agentsDir absent/unreadable: report no subagents.
    }
    subagents.sort();
    return { skills, mcpServers: [...mcpServerSet].sort(), subagents };
  },

  async validateConfig(path) {
    // An absent file is valid: a project/user without an OpenCode config
    // simply has no MCP servers configured, and installs create the file
    // on demand.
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
    if (parsed['mcp'] !== undefined && !isPlainObject(parsed['mcp'])) {
      return { valid: false, errors: ['"mcp" must be an object.'] };
    }
    const mcp = parsed['mcp'];
    if (isPlainObject(mcp) && mcp['servers'] !== undefined && !isPlainObject(mcp['servers'])) {
      return { valid: false, errors: ['"mcp.servers" must be an object.'] };
    }
    return { valid: true, errors: [] };
  },
};

export default opencodeAdapter;
