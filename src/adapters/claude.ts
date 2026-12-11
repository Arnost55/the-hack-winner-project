import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Claude Code adapter.
 *
 * Verified Claude Code facts (official docs, accessed 2026-12-09):
 * - Skills: user scope `~/.claude/skills/<id>/SKILL.md`, project scope
 *   `<projectRoot>/.claude/skills/<id>/SKILL.md`.
 * - MCP project scope: `<projectRoot>/.mcp.json` with shape
 *   `{ "mcpServers": { "<name>": { ... } } }`.
 * - MCP user scope: Claude manages `~/.claude.json` itself — the docs say
 *   Claude writes that file, and its user-scope nesting is unverified, so we
 *   NEVER write `~/.claude.json`. User-scope installs/removals are planned as
 *   `claude mcp add-json ... --scope user` / `claude mcp remove ...`
 *   run-command actions instead.
 * - Entry shapes: remote catalog entries become `{ type: "http", url }`;
 *   stdio entries become `{ type: "stdio", command: "npx", args: [...] }`.
 *   No env/headers/secrets are emitted (the v1 catalog is OAuth/no-key), so
 *   no `${...}` expansion placeholders are ever produced (Claude supports
 *   `${VAR}` / `${VAR:-default}` expansion, but we emit none).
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
 * Parse a `.mcp.json` document. Throws when the JSON is invalid or the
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
      `Existing .mcp.json is not valid JSON; refusing to plan an overwrite. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Existing .mcp.json is not a JSON object; refusing to plan an overwrite.');
  }
  if (parsed['mcpServers'] !== undefined && !isPlainObject(parsed['mcpServers'])) {
    throw new Error(
      'Existing .mcp.json has a non-object "mcpServers" value; refusing to plan an overwrite.',
    );
  }
  return parsed;
}

/**
 * Build the Claude Code `.mcp.json` / `add-json` entry for a catalog MCP.
 * Remote entries become `{ type: "http", url }`; stdio entries become
 * `{ type: "stdio", command, args }`. Roadmap entries throw — callers that
 * plan installs must warn-and-skip them before reaching this helper.
 */
export function buildClaudeEntry(mcp: McpEntry): Record<string, unknown> {
  switch (mcp.install.kind) {
    case 'remote':
      return { type: 'http', url: mcp.install.url };
    case 'stdio':
      return { type: 'stdio', command: mcp.install.command, args: [...mcp.install.args] };
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Claude Code config: ${mcp.install.reason}`,
      );
  }
}

/**
 * Merge one server entry into `.mcp.json` text, preserving unrelated
 * top-level keys and other `mcpServers` entries. `existingText` is null when
 * the file does not exist yet. When the entry is already present and
 * deep-equal, returns the original text unchanged with `changed: false`.
 * Throws on invalid existing JSON (refusing to plan an overwrite).
 */
export function mergeMcpJson(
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
 * Remove one server entry from `.mcp.json` text, preserving everything else.
 * Reports `removed: false` (and returns the text untouched) when the entry
 * is absent. Throws on invalid existing JSON.
 */
export function removeMcpJsonEntry(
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
    ? join(ctx.homeDir, '.claude', 'skills')
    : join(ctx.projectRoot, '.claude', 'skills');
}

/**
 * Native subagent files (verified at
 * https://code.claude.com/docs/en/sub-agents, accessed 2026-12-11):
 * project `<root>/.claude/agents/<name>.md`, user `~/.claude/agents/<name>.md`.
 */
function agentsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.claude', 'agents')
    : join(ctx.projectRoot, '.claude', 'agents');
}

/**
 * Project scope has a hackkit-editable `.mcp.json`. User scope deliberately
 * returns null: Claude manages `~/.claude.json` itself, so user-scope MCP
 * changes are planned as `claude mcp ...` commands, never as file writes.
 */
function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user' ? null : join(ctx.projectRoot, '.mcp.json');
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

export const claudeAdapter: AgentAdapter = {
  id: 'claude-code',
  displayName: 'Claude Code',
  subagentSupport: 'native',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Claude Code', [
      skillsDirFor(user),
      skillsDirFor(project),
      mcpConfigPathFor(user),
      mcpConfigPathFor(project),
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
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Claude Code (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    if (ctx.scope === 'user') {
      // Never write ~/.claude.json: Claude manages it. Register via the CLI;
      // OAuth sign-in then happens inside Claude afterwards.
      const entry = buildClaudeEntry(mcp);
      return [
        {
          type: 'run-command',
          command: 'claude',
          args: ['mcp', 'add-json', name, JSON.stringify(entry), '--scope', 'user'],
          description:
            `Register MCP server "${name}" with Claude Code (user scope) via \`claude mcp add-json\`. ` +
            `OAuth sign-in happens in Claude afterwards (e.g. run /mcp).`,
        },
      ];
    }

    const configPath = join(ctx.projectRoot, '.mcp.json');
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, merge against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    const entry = buildClaudeEntry(mcp);
    // Throws when the existing file is invalid JSON — refusing to overwrite.
    const { content, changed } = mergeMcpJson(existing, name, entry);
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
            ? `Add MCP server "${name}" to Claude Code project config`
            : `Update MCP server "${name}" in Claude Code project config`,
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
          description: `Remove skill "${skillId}" from Claude Code skills directory`,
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
          description: `Remove subagent "${agentId}" from Claude Code agents directory`,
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

    if (ctx.scope === 'user') {
      return [
        {
          type: 'warn',
          message:
            `Removing user-scope MCP server "${name}" via \`claude mcp remove ${name}\`; ` +
            `the scope flag for remove is unverified — verify with \`claude mcp remove --help\` before applying.`,
        },
        {
          type: 'run-command',
          command: 'claude',
          args: ['mcp', 'remove', name],
          description: `Remove MCP server "${name}" from Claude Code (user scope) via \`claude mcp remove\``,
        },
      ];
    }

    const configPath = join(ctx.projectRoot, '.mcp.json');
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No .mcp.json at ${configPath}; MCP server "${name}" is not present (project scope).`,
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

    const { content } = removeMcpJsonEntry(existing, name);
    const expected = mcp.install.kind === 'roadmap' ? null : buildClaudeEntry(mcp);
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
      description: `Remove MCP server "${name}" from Claude Code project config`,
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
      if (ctx.scope === 'user') {
        // Best-effort: ~/.claude.json is Claude-managed (never written here).
        // Surface user-scope servers from the top level plus per-project
        // `projects[*].mcpServers`, deduped.
        const text = readTextIfExists(join(ctx.homeDir, '.claude.json'));
        if (text !== null) {
          const parsed = JSON.parse(text) as unknown;
          collectServerKeys(parsed, mcpServerSet);
          if (isPlainObject(parsed) && isPlainObject(parsed['projects'])) {
            for (const project of Object.values(parsed['projects'])) {
              collectServerKeys(project, mcpServerSet);
            }
          }
        }
      } else {
        const text = readTextIfExists(join(ctx.projectRoot, '.mcp.json'));
        if (text !== null) {
          collectServerKeys(JSON.parse(text) as unknown, mcpServerSet);
        }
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

export default claudeAdapter;
