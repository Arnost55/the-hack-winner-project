import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * GitHub Copilot adapter — ONE adapter covering both the VS Code portable
 * surface and the Copilot CLI, which share the same skills/MCP layouts.
 *
 * Verified GitHub Copilot facts (official docs, accessed 2026-12-09):
 * - Skills: project scope `<projectRoot>/.github/skills/<id>/SKILL.md`,
 *   user scope `<homeDir>/.copilot/skills/<id>/SKILL.md`.
 * - MCP config files, both with a top-level `mcpServers` object: project
 *   scope `<projectRoot>/.mcp.json` (the portable workspace-root file),
 *   user scope `<homeDir>/.copilot/mcp-config.json`.
 * - Entry shapes: stdio `{ type: "stdio", command: "npx", args: [...],
 *   tools: ["*"] }` — the type value is "stdio" (the VS Code portable
 *   documented value; the CLI accepts the "stdio" alias too). We do NOT
 *   emit "local". Remote `{ type: "http", url: "...", tools: ["*"] }`.
 *   `tools: ["*"]` is required by the CLI docs and accepted by VS Code, so
 *   it is always included. No env/headers/cwd are emitted in v1 (no secrets
 *   are written to config); roadmap entries are warn-only.
 * - Trust: the Copilot CLI loads project-scope MCP servers only in trusted
 *   folders, so project-scope install plans carry a trust warning.
 *
 * EXCLUSION: this adapter NEVER touches `.vscode/mcp.json` or any
 * `servers`-format file. That is the legacy deprecated VS Code format
 * (scheduled for removal in Feb 2027) and is deliberately excluded — the
 * shared portable surface is the workspace-root `.mcp.json` plus the user
 * `~/.copilot/mcp-config.json`, which is all this adapter reads or writes.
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
 * Parse a Copilot MCP config document. Throws when the JSON is invalid or
 * the top-level/`mcpServers` shape is not an object — refusing to plan an
 * edit over a config we cannot safely merge into.
 */
function parseCopilotMcpJsonText(text: string): Record<string, unknown> {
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
 * Build the GitHub Copilot MCP entry for a catalog MCP. Remote entries
 * become `{ type: "http", url, tools: ["*"] }`; stdio entries become
 * `{ type: "stdio", command, args, tools: ["*"] }` (never "local").
 * No env/headers/cwd are emitted in v1. Roadmap entries throw — callers
 * that plan installs must warn-and-skip them before reaching this helper.
 */
export function buildCopilotEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { type: 'http', url: mcp.install.url, tools: ['*'] };
    case 'stdio':
      return {
        type: 'stdio',
        command: mcp.install.command,
        args: [...mcp.install.args],
        tools: ['*'],
      };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a GitHub Copilot config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into an MCP config document, preserving unrelated
 * top-level keys and other `mcpServers` entries. `existingText` is null
 * when the file does not exist yet. When the entry is already present and
 * deep-equal, returns the original text unchanged with `changed: false`.
 * Throws on invalid existing JSON (refusing to plan an overwrite).
 */
export function mergeCopilotMcpJson(
  existingText: string | null,
  name: string,
  entry: Record<string, unknown>,
): { content: string; changed: boolean } {
  if (existingText === null || existingText.trim() === '') {
    const doc = { mcpServers: { [name]: entry } };
    return { content: `${JSON.stringify(doc, null, 2)}\n`, changed: true };
  }
  const doc = parseCopilotMcpJsonText(existingText);
  const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
  if (deepEqual(servers[name], entry)) {
    return { content: existingText, changed: false };
  }
  const merged = { ...doc, mcpServers: { ...servers, [name]: entry } };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}

/**
 * Remove one server entry from an MCP config document, preserving
 * everything else. Reports `removed: false` (and returns the text
 * untouched) when the entry is absent. Throws on invalid existing JSON.
 */
export function removeCopilotMcpEntry(
  existingText: string,
  name: string,
): { content: string; removed: boolean } {
  const doc = parseCopilotMcpJsonText(existingText);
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
    ? join(ctx.homeDir, '.copilot', 'skills')
    : join(ctx.projectRoot, '.github', 'skills');
}

/**
 * Both scopes have a hackkit-editable MCP config file: user scope
 * `~/.copilot/mcp-config.json`, project scope `<projectRoot>/.mcp.json`.
 * The legacy `.vscode/mcp.json` `servers`-format file is never used.
 */
function mcpConfigPathFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.copilot', 'mcp-config.json')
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

function collectServerKeys(value: unknown, into: Set<string>): void {
  if (!isPlainObject(value)) return;
  const servers = value['mcpServers'];
  if (isPlainObject(servers)) {
    for (const key of Object.keys(servers)) into.add(key);
  }
}

export const copilotAdapter: AgentAdapter = {
  id: 'copilot',
  displayName: 'GitHub Copilot',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'GitHub Copilot', [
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for GitHub Copilot (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const configPath = mcpConfigPathFor(ctx);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildCopilotEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeCopilotMcpJson(existing, name, entry);

    const actions: PlanAction[] = [];
    if (!changed) {
      actions.push({
        type: 'warn',
        message: `MCP server "${name}" in ${configPath} is already up to date.`,
      });
    } else {
      actions.push({
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description:
          existing === null
            ? `Add MCP server "${name}" to GitHub Copilot config`
            : `Update MCP server "${name}" in GitHub Copilot config`,
        redactedDiff: mcpDiffSummary(mcp, name),
      });
    }
    if (ctx.scope === 'project') {
      // The Copilot CLI only loads project-scope MCP servers in trusted
      // folders, so a project install is inert until the folder is trusted.
      actions.push({
        type: 'warn',
        message:
          `Project-scope GitHub Copilot config (${configPath}) is only loaded in trusted folders; ` +
          `trust this folder in the Copilot CLI or MCP server "${name}" will not be available.`,
      });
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
          description: `Remove skill "${skillId}" from GitHub Copilot skills directory`,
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
    const doc = parseCopilotMcpJsonText(existing);
    const servers = isPlainObject(doc['mcpServers']) ? doc['mcpServers'] : {};
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      return [
        {
          type: 'warn',
          message: `MCP server "${name}" is not present in ${configPath} (${ctx.scope} scope).`,
        },
      ];
    }

    const { content } = removeCopilotMcpEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildCopilotEntry(mcp);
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
      description: `Remove MCP server "${name}" from GitHub Copilot config`,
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
    // An absent file is valid: a project without `.mcp.json` (or a user
    // without `~/.copilot/mcp-config.json`) simply has no servers there,
    // and installs create the file on demand.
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

export default copilotAdapter;
