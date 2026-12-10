import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Continue adapter (MCP-only).
 *
 * Verified Continue facts (official docs.continue.dev, accessed 2026-12-09):
 * - Detection: the config directory is `<homeDir>/.continue`.
 * - Agent Skills: NOT documented for Continue. There is no skills surface to
 *   install into, so `planSkillInstall`/`planRemoveSkill` are warn-only
 *   (directing the user to rules/prompts instead), `skillsDir()` returns a
 *   deterministic placeholder that is NEVER used for writes, and
 *   `readInstalled().skills` is always `[]`.
 * - MCP, user scope: `<homeDir>/.continue/config.yaml` (the CLI default;
 *   `cn --config` can override it, but this adapter targets the default).
 *   `config.yaml` is a large YAML document. hackkit does have a YAML parser
 *   (SKILL.md frontmatter is parsed in src/skills/validation.ts), but this
 *   adapter's YAML output is still hand-built strings, so merging an entry
 *   into its `mcpServers:` list safely is impossible.
 *   User-scope MCP install/remove is therefore warn-only: zero writes, with a
 *   ready-to-paste snippet.
 * - MCP, project scope: `<projectRoot>/.continue/mcpServers/*.yaml` is a
 *   DIRECTORY of standalone server files, not one shared file. Each server is
 *   planned as ONE new file `<projectRoot>/.continue/mcpServers/<id>.yaml`.
 *   Existing files are never edited: identical content is a no-op warning,
 *   different content throws (collision). Removal deletes a file only when it
 *   still equals the canonical generated content; user-modified files are
 *   left in place with a warning.
 * - Generated file shape:
 *     name: "<id>"
 *     version: "0.0.1"
 *     schema: "v1"
 *     mcpServers:
 *       - name: "<id>"
 *         command: "npx"            (stdio)
 *         args:
 *           - "<arg>"
 *   Remote entries emit `type: "streamable-http"` and `url: "<url>"` instead.
 *   Every string is emitted through `JSON.stringify`, whose escaping is
 *   valid inside YAML double-quoted scalars for these values.
 * - Secrets: `${...}` expansion placeholders are NEVER emitted, and remote
 *   entries rely on OAuth (no apiKey/headers/clientSecret is ever written).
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

/**
 * Server ids become file names under mcpServers/, so enforce a conservative
 * lowercase shape with no path separators (catalog ids comply). Throws
 * otherwise so a bad id can never escape the directory.
 */
function assertValidServerId(id: string): void {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
    throw new Error(
      `Invalid Continue MCP server id "${id}": must match /^[a-z0-9][a-z0-9_-]*$/ ` +
        `(lowercase letters, digits, "-" and "_"; no path separators).`,
    );
  }
}

/**
 * YAML double-quoted scalar. JSON string escaping (quotes, backslashes,
 * control characters) is valid inside YAML double quotes for our values.
 */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

function mcpServersDir(projectRoot: string): string {
  return join(projectRoot, '.continue', 'mcpServers');
}

/**
 * MCP target for the scope: user scope is the shared `config.yaml` we never
 * edit, project scope is the DIRECTORY of standalone server files (one file
 * per server).
 */
function mcpConfigPathFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.continue', 'config.yaml')
    : mcpServersDir(ctx.projectRoot);
}

/**
 * Absolute path of the standalone Continue MCP server file for one server id
 * at project scope: `<projectRoot>/.continue/mcpServers/<id>.yaml`.
 */
export function continueServerFilePath(projectRoot: string, id: string): string {
  assertValidServerId(id);
  return join(mcpServersDir(projectRoot), `${id}.yaml`);
}

/**
 * Build the standalone Continue MCP server YAML file for one catalog MCP
 * (project scope). Stdio entries emit `command` + an `args` list; remote
 * entries emit `type: "streamable-http"` + `url`. No env/headers/secrets are
 * ever emitted. Roadmap entries throw — callers that plan installs must
 * warn-and-skip them before reaching this helper.
 */
export function buildContinueServerYaml(mcp: McpEntry): string {
  assertValidServerId(mcp.id);
  if (mcp.install.kind === 'roadmap') {
    throw new Error(
      `MCP "${mcp.id}" is roadmap-only and cannot be written as a Continue MCP server file: ${mcp.install.reason}`,
    );
  }

  const lines: string[] = [
    `name: ${yamlString(mcp.id)}`,
    `version: ${yamlString('0.0.1')}`,
    `schema: ${yamlString('v1')}`,
    'mcpServers:',
    `  - name: ${yamlString(mcp.id)}`,
  ];

  if (mcp.install.kind === 'stdio') {
    lines.push(`    command: ${yamlString(mcp.install.command)}`);
    if (mcp.install.args.length === 0) {
      lines.push('    args: []');
    } else {
      lines.push('    args:');
      for (const arg of mcp.install.args) {
        lines.push(`      - ${yamlString(arg)}`);
      }
    }
  } else {
    lines.push(`    type: ${yamlString('streamable-http')}`);
    lines.push(`    url: ${yamlString(mcp.install.url)}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * The `mcpServers:` portion of the generated document, ready to paste into
 * Continue's user config.yaml list. Derived from the single builder above so
 * there is only one source of truth for the entry shape.
 */
function configYamlSnippet(serverFileContent: string): string {
  const marker = 'mcpServers:';
  const index = serverFileContent.indexOf(marker);
  return index === -1 ? serverFileContent : serverFileContent.slice(index);
}

/** Short, secret-free one-line summary of an MCP entry for `redactedDiff`. */
function mcpDiffSummary(mcp: McpEntry, name: string): string {
  if (mcp.install.kind === 'remote') {
    return `+ mcpServers "${name}" (${mcp.install.url})`;
  }
  if (mcp.install.kind === 'stdio') {
    return `+ mcpServers "${name}" (stdio ${mcp.install.command} ${mcp.install.args.join(' ')})`;
  }
  return `+ mcpServers "${name}"`;
}

/** Overlay-aware read: pending content wins over the stale on-disk file. */
function readWithOverlay(
  path: string,
  overlay: ReadonlyMap<string, string> | undefined,
): string | null {
  return overlay?.has(path) ? overlay.get(path)! : readTextIfExists(path);
}

export const continueAdapter: AgentAdapter = {
  id: 'continue',
  displayName: 'Continue',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Continue', [
      // The placeholder skills root is the `.continue` dir itself; it is a
      // real managed path only in the sense that nothing is ever written to
      // it, so the MCP targets are what actually identify Continue.
      mcpConfigPathFor(user),
      mcpConfigPathFor(project),
    ]);
  },

  skillsDir(ctx) {
    // Placeholder only: Continue has no documented Agent Skills surface, so
    // nothing is ever written here (see module header). The `.continue` root
    // is returned so the value is deterministic and meaningful for display.
    return join(ctx.scope === 'user' ? ctx.homeDir : ctx.projectRoot, '.continue');
  },

  mcpConfigPath(ctx) {
    return mcpConfigPathFor(ctx);
  },

  planSkillInstall(ctx, skill, _files) {
    // Continue has no documented Agent Skills support: nothing is written,
    // even though skillsDir() returns a deterministic placeholder.
    void ctx;
    return [
      {
        type: 'warn',
        message:
          `Continue has no documented Agent Skills support; use rules/prompts instead. ` +
          `Skill "${skill.id}" was not installed.`,
      },
    ];
  },

  planMcpInstall(ctx, mcp, overlay) {
    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Continue (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    // Throws for invalid ids before any path is built.
    const content = buildContinueServerYaml(mcp);

    if (ctx.scope === 'user') {
      const configPath = join(ctx.homeDir, '.continue', 'config.yaml');
      return [
        {
          type: 'warn',
          message:
            `MCP "${mcp.id}" (${mcp.name}) is not auto-configured for Continue user scope: ` +
            `hackkit will not edit ${configPath}. It is a large YAML document and hackkit has no ` +
            `YAML parser, so merging into its mcpServers: list safely is not possible.`,
        },
        {
          type: 'warn',
          message:
            `Ready-to-paste snippet for ${configPath} (merge into the existing mcpServers: list) — ` +
            `edit manually:\n${configYamlSnippet(content)}\n` +
            `OAuth sign-in happens in Continue afterwards; no API key or secret is written.`,
        },
      ];
    }

    const path = continueServerFilePath(ctx.projectRoot, mcp.id);
    const existing = readWithOverlay(path, overlay);
    if (existing === content) {
      return [
        {
          type: 'warn',
          message: `Continue MCP server file ${path} already exists with identical content; nothing to do.`,
        },
      ];
    }
    if (existing !== null) {
      throw new Error(
        `Refusing to overwrite existing Continue MCP server file ${path}: its content differs ` +
          `from what hackkit would write. Remove or rename it manually first ` +
          `(hackkit never edits existing files in mcpServers/).`,
      );
    }
    return [
      {
        type: 'write-file',
        path,
        content,
        baseHash: baseHashOf(existing),
        description: `Add MCP server "${mcp.id}" as a Continue project MCP server file`,
        redactedDiff: mcpDiffSummary(mcp, mcp.id),
      } satisfies PlanAction,
    ];
  },

  planRemoveSkill(ctx, skillId) {
    // Mirror of planSkillInstall: Continue never owned this skill.
    void ctx;
    return [
      {
        type: 'warn',
        message:
          `Continue has no documented Agent Skills support; use rules/prompts instead. ` +
          `Skill "${skillId}" was not removed (remove it from the agent that owns it).`,
      },
    ];
  },

  planRemoveMcp(ctx, mcp, overlay) {
    if (ctx.scope === 'user') {
      const configPath = join(ctx.homeDir, '.continue', 'config.yaml');
      return [
        {
          type: 'warn',
          message:
            `hackkit never edited Continue's user ${configPath}, so MCP "${mcp.id}" (${mcp.name}) ` +
            `was not removed automatically. Remove its entry from the mcpServers: list manually.`,
        },
      ];
    }

    const path = continueServerFilePath(ctx.projectRoot, mcp.id);
    const existing = readWithOverlay(path, overlay);
    if (existing === null) {
      return [
        {
          type: 'warn',
          message: `No Continue MCP server file at ${path}; MCP server "${mcp.id}" is not present (project scope).`,
        },
      ];
    }

    // A roadmap entry has no canonical content, and any file that does not
    // exactly match what hackkit generated may have been user-modified.
    const canonical = mcp.install.kind === 'roadmap' ? null : buildContinueServerYaml(mcp);
    if (canonical === null || existing !== canonical) {
      return [
        {
          type: 'warn',
          message:
            `Continue MCP server file ${path} was modified after installation (or cannot be ` +
            `verified); refusing to auto-remove it. Delete it manually if you no longer need it.`,
        },
      ];
    }
    return [
      {
        type: 'delete-file',
        path,
        description: `Remove MCP server "${mcp.id}" from Continue project MCP server files`,
      },
    ];
  },

  async readInstalled(ctx) {
    const mcpServerSet = new Set<string>();
    if (ctx.scope === 'project') {
      const dir = mcpServersDir(ctx.projectRoot);
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.yaml')) continue;
          mcpServerSet.add(entry.name.slice(0, -'.yaml'.length));
        }
      } catch {
        // Directory absent/unreadable: report no project MCP servers.
      }
    }
    // User scope: config.yaml is YAML hackkit cannot parse without a YAML
    // parser, so user-scope servers are reported as unknown (empty) rather
    // than guessed. Continue has no documented skills surface: always [].
    return { skills: [], mcpServers: [...mcpServerSet].sort() };
  },

  async validateConfig(path) {
    // Honest and simple: Continue config is YAML, and this adapter does not
    // parse it (SKILL.md frontmatter is parsed in src/skills/validation.ts).
    // A directory (project mcpServers/) or an
    // existing config.yaml is accepted as-is; an absent path means nothing is
    // configured yet. Only an unreadable path is reported as an error.
    try {
      statSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { valid: true, errors: [] };
      return { valid: false, errors: [err instanceof Error ? err.message : String(err)] };
    }
    return { valid: true, errors: [] };
  },
};

export default continueAdapter;
