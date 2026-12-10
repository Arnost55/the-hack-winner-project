import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Kilo Code adapter (Roo lineage, opencode-style JSON config).
 *
 * Verified Kilo facts (official kilo.ai docs, accessed 2026-12-09):
 * - Detect: `<homeDir>/.kilo` exists.
 * - Skills: project scope `<projectRoot>/.kilo/skills/<id>/SKILL.md`, user
 *   scope `<homeDir>/.kilo/skills/<id>/SKILL.md`.
 * - MCP config target resolution, checked in order (first existing wins):
 *   project: `<projectRoot>/kilo.jsonc`, `<projectRoot>/.kilo/kilo.jsonc`,
 *   `<projectRoot>/kilo.json`, `<projectRoot>/.kilo/kilo.json`; user:
 *   `<homeDir>/.config/kilo/kilo.jsonc`, `<homeDir>/.config/kilo/kilo.json`.
 *   Kilo also merges further upstream files (kilo.json, legacy
 *   opencode.json(c)/config.json), but hackkit edits only the resolved
 *   primary file so a write never lands in a lower-precedence layer.
 * - Top-level key: `mcp` -> `servers` -> `<name>` (mirrors the OpenCode V2
 *   shape exactly: NOT `mcpServers`). Entry shapes: remote catalog entries
 *   become `{ type: "remote", url }`; stdio entries become
 *   `{ type: "local", command: ["npx", ...args] }` (argv array, no `-y` is
 *   added). No environment/headers/oauth/enabled/timeout keys are emitted
 *   (the v1 catalog is OAuth/no-key), and `"sse"` is never emitted. Kilo
 *   supports `{env:NAME}` expansion, but hackkit emits none.
 *
 * Creation default: `<projectRoot>/kilo.json` (project) and
 * `<homeDir>/.config/kilo/kilo.json` (user), i.e. the `.json` variants. The
 * `.jsonc` extension implies comments are allowed, but hackkit's strict JSON
 * parser refuses commented JSONC (same boundary as OpenCode): creating a
 * `.jsonc` file would imply comment support hackkit cannot preserve. If an
 * existing `.jsonc` file resolves, the same strict parse applies and a
 * commented file is refused with a clear error rather than overwritten.
 *
 * Merge discipline is the OpenCode one: strict JSON parse, preserve unrelated
 * top-level keys and other `mcp.servers` entries, return the original text
 * unchanged when the entry is already deep-equal, honour the planner overlay,
 * and carry baseHash semantics.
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
 * Parse a Kilo config document. Throws when the JSON is invalid or the
 * top-level/`mcp`/`mcp.servers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into.
 *
 * JSONC safety: Kilo reads `.jsonc` files, but hackkit edits with a plain
 * `JSON.parse` + `JSON.stringify` round-trip, which cannot preserve comments.
 * So a JSONC file with comments (`//` or `/*`) or trailing commas fails parse
 * and is refused by hackkit until a comment-preserving editor exists. That is
 * the documented safe behavior: we proceed only when JSON.parse succeeded and
 * never plan an overwrite of a file we could not parse. (No separate `//`
 * substring check is done on parseable text: legitimate string values such as
 * `"https://…"` URLs contain `//`.)
 */
function parseKiloJsonText(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing Kilo Code config is not valid JSON (commented JSONC is not supported); ` +
        `refusing to plan an overwrite. Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      'Existing Kilo Code config is not a JSON object; refusing to plan an overwrite.',
    );
  }
  if (parsed['mcp'] !== undefined && !isPlainObject(parsed['mcp'])) {
    throw new Error(
      'Existing Kilo Code config has a non-object "mcp" value; refusing to plan an overwrite.',
    );
  }
  const mcp = parsed['mcp'];
  if (isPlainObject(mcp) && mcp['servers'] !== undefined && !isPlainObject(mcp['servers'])) {
    throw new Error(
      'Existing Kilo Code config has a non-object "mcp.servers" value; refusing to plan an overwrite.',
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
 * Build the Kilo `mcp.servers` entry for a catalog MCP. Remote entries become
 * `{ type: "remote", url }`; stdio entries become
 * `{ type: "local", command: [command, ...args] }`. Roadmap entries throw —
 * callers that plan installs must warn-and-skip them before reaching this
 * helper.
 */
export function buildKiloEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { type: 'remote', url: mcp.install.url };
    case 'stdio':
      return { type: 'local', command: [mcp.install.command, ...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Kilo Code config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into a Kilo config document, preserving unrelated
 * top-level keys, other `mcp` keys, and other `mcp.servers` entries.
 * `existingText` is null when the file does not exist yet. When the entry is
 * already present and deep-equal, returns the original text unchanged with
 * `changed: false`. Throws on invalid existing JSON (refusing to plan an
 * overwrite; see parseKiloJsonText for JSONC).
 */
export function mergeKiloJson(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcp: { servers: { [name]: entry } } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseKiloJsonText(existingText);
  const mcpObj = mcpObjectOf(doc);
  const servers = serversOf(doc);
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcp: { ...mcpObj, servers: { ...servers, [name]: entry } } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from a Kilo config document, preserving everything
 * else. Reports `removed: false` (and returns the text untouched) when the
 * entry is absent. Throws on invalid existing JSON.
 */
export function removeKiloEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseKiloJsonText(existingText);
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
    ? join(ctx.homeDir, '.kilo', 'skills')
    : join(ctx.projectRoot, '.kilo', 'skills');
}

/** Candidate MCP config paths in resolution order (first existing wins). */
function mcpConfigCandidatesFor(ctx: InstallContext): string[] {
  return ctx.scope === 'user'
    ? [
        join(ctx.homeDir, '.config', 'kilo', 'kilo.jsonc'),
        join(ctx.homeDir, '.config', 'kilo', 'kilo.json'),
      ]
    : [
        join(ctx.projectRoot, 'kilo.jsonc'),
        join(ctx.projectRoot, '.kilo', 'kilo.jsonc'),
        join(ctx.projectRoot, 'kilo.json'),
        join(ctx.projectRoot, '.kilo', 'kilo.json'),
      ];
}

/**
 * Resolve the MCP config file for the scope: the first candidate that exists
 * on disk (or is pending in the planner `overlay`) wins; when none exists,
 * the creation default is returned.
 *
 * Creation default: the `.json` variant (project `<root>/kilo.json`, user
 * `<home>/.config/kilo/kilo.json`) so hackkit never implies `.jsonc` comment
 * support it cannot preserve (see the module JSDoc).
 */
function mcpConfigPathFor(ctx: InstallContext, overlay?: ReadonlyMap<string, string>): string {
  const candidates = mcpConfigCandidatesFor(ctx);
  for (const candidate of candidates) {
    if (overlay?.has(candidate) || existsSync(candidate)) return candidate;
  }
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.config', 'kilo', 'kilo.json')
    : join(ctx.projectRoot, 'kilo.json');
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

export const kiloAdapter: AgentAdapter = {
  id: 'kilo',
  displayName: 'Kilo Code',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Kilo Code', [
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Kilo Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx, overlay);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildKiloEntry(mcp);
    // Throws when the existing file is invalid JSON (incl. commented JSONC) —
    // refusing to overwrite.
    const { content, changed } = mergeKiloJson(existing, name, entry);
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
            ? `Add MCP server "${name}" to Kilo Code ${ctx.scope} config`
            : `Update MCP server "${name}" in Kilo Code ${ctx.scope} config`,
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
          description: `Remove skill "${skillId}" from Kilo Code skills directory`,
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
          message: `No Kilo Code config at ${configPath}; MCP server "${name}" is not present (${ctx.scope} scope).`,
        },
      ];
    }
    // Throws when the existing file is invalid JSON — refusing to edit it.
    const doc = parseKiloJsonText(existing);
    const servers = serversOf(doc);
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeKiloEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildKiloEntry(mcp);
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
      description: `Remove MCP server "${name}" from Kilo Code ${ctx.scope} config`,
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
    return { skills, mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // An absent file is valid: a project/user without a Kilo config simply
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

export default kiloAdapter;
