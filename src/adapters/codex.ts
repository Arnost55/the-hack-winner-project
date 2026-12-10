import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Codex adapter.
 *
 * Verified Codex facts:
 * - Skills: user scope `$HOME/.agents/skills/<id>`, project scope
 *   `<projectRoot>/.agents/skills/<id>` (same layout as other agents).
 * - MCP servers live in TOML: user scope `~/.codex/config.toml`, project
 *   scope `<projectRoot>/.codex/config.toml`. Codex only reads the project
 *   config in trusted projects, so project-scope installs carry a warning.
 * - stdio servers: `command` + `args` keys under `[mcp_servers.<name>]`.
 * - HTTP servers: `url` key, with `auth = "oauth"` for OAuth.
 * - Codex performs NO `${...}` variable expansion in config values, so we
 *   never emit env-var placeholders, `client_secret`, or secret values.
 *
 * Server names become bare TOML keys, so they must match `[A-Za-z0-9_-]+`;
 * anything else throws instead of producing a corrupt config.
 *
 * Managed sections are preceded by a `# hackkit:managed <id>` comment so
 * surgical upsert/remove can tell hackkit-owned entries from user-defined
 * ones. Existing configs are validated with smol-toml before any edit is
 * planned: an invalid TOML file is refused rather than overwritten.
 *
 * All plan methods are pure (sync filesystem reads only); nothing is written
 * here — the planner applies the returned actions.
 */

const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const MANAGED_COMMENT_PREFIX = '# hackkit:managed';

/** Throw unless `name` is usable as a bare TOML key in `[mcp_servers.<name>]`. */
export function assertValidMcpServerName(name: string): void {
  if (!MCP_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid Codex MCP server name "${name}": server names must match [A-Za-z0-9_-]+.`,
    );
  }
}

/**
 * TOML key under `[mcp_servers.<name>]` for a catalog entry. We use the
 * catalog id verbatim (validated); there is no guessing from display names.
 */
export function codexServerName(mcp: McpEntry): string {
  assertValidMcpServerName(mcp.id);
  return mcp.id;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

/**
 * Refuse to edit a config that does not parse: surgical text edits on a
 * broken file could silently corrupt whatever the user intended there.
 */
function assertValidToml(text: string): void {
  try {
    parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing Codex config is not valid TOML; refusing to edit it. ` +
        `Fix or remove it manually first. (${detail})`,
    );
  }
}

function usesOAuth(mcp: McpEntry): boolean {
  return mcp.auth.method === 'oauth' || mcp.auth.method === 'oauth-or-api-key';
}

/**
 * Build the managed TOML section for one MCP server, starting with the
 * `# hackkit:managed <id>` ownership comment and ending with a single `\n`.
 * Values are emitted with JSON.stringify, whose escaping is valid TOML
 * basic-string escaping for the values we produce (URLs, package names,
 * command names). No `${...}` placeholders and no secrets are ever emitted.
 */
export function buildCodexSection(name: string, mcp: McpEntry): string {
  assertValidMcpServerName(name);
  const lines = [`${MANAGED_COMMENT_PREFIX} ${mcp.id}`, `[mcp_servers.${name}]`];
  switch (mcp.install.kind) {
    case 'remote':
      lines.push(`url = ${JSON.stringify(mcp.install.url)}`);
      if (usesOAuth(mcp)) {
        lines.push('auth = "oauth"');
      }
      break;
    case 'stdio':
      lines.push(`command = ${JSON.stringify(mcp.install.command)}`);
      lines.push(`args = [${mcp.install.args.map((a) => JSON.stringify(a)).join(', ')}]`);
      break;
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and cannot be installed into a Codex config: ${mcp.install.reason}`,
      );
  }
  return `${lines.join('\n')}\n`;
}

interface SectionSpan {
  /** Start of the section, including the managed comment line when present. */
  start: number;
  /** End of the last non-blank body line (including its newline). */
  end: number;
  hadManagedComment: boolean;
}

/**
 * Locate the `[mcp_servers.<name>]` section span in TOML text.
 *
 * The span starts at the `# hackkit:managed` comment line when it immediately
 * precedes the header, otherwise at the header. It ends at the last non-blank
 * body line, so blank-line separators and everything after the span are
 * preserved byte-exactly. This is a textual scan (the file has already been
 * validated by the TOML parser): a line that merely looks like a header
 * inside a multiline string in some other section could end a span early —
 * an accepted limitation for Codex config files.
 */
function findMcpSectionSpan(text: string, name: string): SectionSpan | null {
  // Work line-by-line on RAW lines (keeping each trailing newline) so that
  // character offsets derived from raw line lengths stay aligned with `text`.
  // Stripped copies are used only for pattern tests.
  const rawLines = splitLines(text);
  const lines = rawLines.map((line) => line.replace(/\r?\n$/, '').replace(/\r$/, ''));
  const headerIndex = lines.findIndex((line) =>
    new RegExp(
      `^[ \\t]*\\[mcp_servers\\.${escapeRegExp(name)}\\][ \\t]*(?:#.*)?\\r?$`,
    ).test(line),
  );
  if (headerIndex === -1) return null;

  const lineStart = (index: number): number => {
    let pos = 0;
    for (let i = 0; i < index; i++) pos += rawLines[i]!.length;
    return pos;
  };
  const headerStart = lineStart(headerIndex);

  // The section runs until the next table-header line or EOF.
  let nextHeaderIndex = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (/^[ \t]*\[[^\]\r\n]*\][ \t]*(?:#.*)?\r?$/.test(lines[i]!)) {
      nextHeaderIndex = i;
      break;
    }
  }

  // Span end: just past the last non-blank body line before the next header.
  // The next section's `# hackkit:managed` comment line belongs to THAT
  // section, not to this one, so the body scan stops before it.
  let endLineLimit = nextHeaderIndex;
  if (nextHeaderIndex < lines.length) {
    const lineBeforeNextHeader = lines[nextHeaderIndex - 1]!;
    if (new RegExp(`^${escapeRegExp(MANAGED_COMMENT_PREFIX)}(?:\\s|$)`).test(lineBeforeNextHeader)) {
      endLineLimit = nextHeaderIndex - 1;
    }
  }
  let endIndex = headerIndex;
  for (let i = headerIndex + 1; i < endLineLimit; i++) {
    if (lines[i]!.trim() !== '') endIndex = i;
  }
  const end = lineStart(endIndex) + rawLines[endIndex]!.length;

  // Managed comment immediately above the header belongs to the span.
  let start = headerStart;
  let hadManagedComment = false;
  if (headerIndex > 0) {
    const prevLine = lines[headerIndex - 1]!;
    if (new RegExp(`^${escapeRegExp(MANAGED_COMMENT_PREFIX)}(?:\\s|$)`).test(prevLine)) {
      start = lineStart(headerIndex - 1);
      hadManagedComment = true;
    }
  }

  return { start, end, hadManagedComment };
}

/** Split text into lines, keeping each line's trailing `\n` (except possibly the last). */
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      lines.push(text.slice(pos));
      break;
    }
    lines.push(text.slice(pos, nl + 1));
    pos = nl + 1;
  }
  return lines;
}

export interface UpsertSectionResult {
  content: string;
  action: 'added' | 'replaced' | 'unchanged';
}

/**
 * Insert or replace the `[mcp_servers.<name>]` section. Text outside the
 * section span is preserved byte-exactly. When the section is absent it is
 * appended at EOF preceded by a blank separator line. Throws on invalid
 * existing TOML (refusing to overwrite) and on invalid server names.
 */
export function upsertSection(text: string, name: string, section: string): UpsertSectionResult {
  assertValidMcpServerName(name);
  assertValidToml(text);

  const span = findMcpSectionSpan(text, name);
  if (!span) {
    let prefix = text;
    if (prefix.length > 0) {
      if (!prefix.endsWith('\n')) prefix += '\n';
      if (!prefix.endsWith('\n\n')) prefix += '\n';
    }
    return { content: prefix + section, action: 'added' };
  }

  const existingSpan = text.slice(span.start, span.end);
  if (existingSpan.trim() === section.trim()) {
    return { content: text, action: 'unchanged' };
  }

  const normalizedSection = `${section.replace(/\n+$/, '')}\n`;
  const content = text.slice(0, span.start) + normalizedSection + text.slice(span.end);
  return { content, action: 'replaced' };
}

export interface RemoveSectionResult {
  content: string;
  removed: boolean;
  hadManagedComment: boolean;
}

/**
 * Remove the `[mcp_servers.<name>]` section (including its managed comment
 * line when present). Everything outside the span is preserved byte-exactly.
 * Throws on invalid existing TOML and on invalid server names.
 */
export function removeSection(text: string, name: string): RemoveSectionResult {
  assertValidMcpServerName(name);
  assertValidToml(text);

  const span = findMcpSectionSpan(text, name);
  if (!span) {
    return { content: text, removed: false, hadManagedComment: false };
  }
  // Removal contract (pinned by tests): a managed section removed from the
  // top of the file leaves the separator blank line that followed it as a
  // leading "\n"; a section in the middle leaves its surrounding text with
  // the separator(s) intact, and removing the file's last remaining section
  // leaves an empty file. Compute by deleting the span FIRST, then dropping
  // exactly one blank separator line at the cut point:
  // - remainder starts with "\n" (separator after a removed leading section)
  //   is kept — tests expect "\n" + following section verbatim;
  // - a cut in the middle of text keeps both sides as-is (the blank line
  //   before the section stays, the blank line after it was outside the span
  //   end and is preserved too, matching prefix + "\n" + suffix fixtures);
  // - if nothing else remains, the result is "" (no stray newline).
  const joined = text.slice(0, span.start) + text.slice(span.end);
  const content = joined.trim() === '' ? '' : joined;
  return {
    content,
    removed: true,
    hadManagedComment: span.hadManagedComment,
  };
}

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.agents', 'skills')
    : join(ctx.projectRoot, '.agents', 'skills');
}

function mcpConfigPathFor(ctx: InstallContext): string | null {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.codex', 'config.toml')
    : join(ctx.projectRoot, '.codex', 'config.toml');
}

export const codexAdapter: AgentAdapter = {
  id: 'codex',
  displayName: 'Codex',

  async detect(ctx) {
    // Skills live in the shared `.agents` tree (ignored by the helper); the
    // Codex config files are what prove Codex itself is installed.
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(ctx, 'Codex', [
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
    const name = codexServerName(mcp);
    const configPath = mcpConfigPathFor(ctx);
    if (configPath === null) {
      return [
        {
          type: 'warn',
          message: `Codex has no MCP config file for scope "${ctx.scope}"; MCP "${mcp.id}" not installed.`,
        },
      ];
    }
    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for Codex (roadmap): ${mcp.install.reason}`,
        },
      ];
    }

    const section = buildCodexSection(name, mcp);
    // Overlay-aware read: when the caller is chaining several MCP plans
    // against not-yet-written pending contents, upsert against the overlay
    // instead of the stale on-disk file.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    // Throws when the existing config is invalid TOML — refusing to overwrite.
    const { content, action } = upsertSection(existing ?? '', name, section);

    const actions: PlanAction[] = [];
    if (action !== 'unchanged') {
      actions.push({
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description:
          action === 'added'
            ? `Add MCP server "${name}" to Codex config`
            : `Update MCP server "${name}" in Codex config`,
      });
    }
    if (ctx.scope === 'project') {
      actions.push({
        type: 'warn',
        message:
          `Project-scope Codex config (${configPath}) is only loaded in trusted projects; ` +
          `trust this folder in Codex or MCP server "${name}" will not be available.`,
      });
    }
    if (mcp.install.kind === 'remote' && !usesOAuth(mcp)) {
      actions.push({
        type: 'warn',
        message:
          `MCP "${name}" uses "${mcp.auth.method}" auth, which is not written to Codex config; ` +
          `only the url was added — complete authentication in Codex (OAuth) or set a bearer_token_env_var manually.`,
      });
    }
    if (mcp.install.kind === 'stdio' && mcp.auth.envVarNames.length > 0) {
      actions.push({
        type: 'warn',
        message:
          `MCP "${name}" may need environment variables (${mcp.auth.envVarNames.join(', ')}); ` +
          `add an env table to [mcp_servers.${name}] manually — hackkit never writes secret values into config.`,
      });
    }
    return actions;
  },

  planRemoveSkill(ctx, skillId) {
    const dir = join(skillsDirFor(ctx), skillId);
    if (!existsSync(dir)) return [];
    return [
      {
        type: 'delete-dir',
        path: dir,
        description: `Remove skill "${skillId}" from Codex skills directory`,
      },
    ];
  },

  planRemoveMcp(ctx, mcp, overlay) {
    const name = codexServerName(mcp);
    const configPath = mcpConfigPathFor(ctx);
    if (configPath === null) {
      return [
        {
          type: 'warn',
          message: `Codex has no MCP config file for scope "${ctx.scope}"; nothing to remove for "${mcp.id}".`,
        },
      ];
    }
    // Overlay-aware read (see planMcpInstall): chained removals must plan
    // against the pending content left by the previous removal, not disk.
    const existing = overlay?.has(configPath) ? overlay.get(configPath)! : readTextIfExists(configPath);
    if (existing === null) return [];
    // Throws when the existing config is invalid TOML — refusing to edit it.
    const { content, removed, hadManagedComment } = removeSection(existing, name);
    if (!removed) return [];

    const actions: PlanAction[] = [
      {
        type: 'write-file',
        path: configPath,
        content,
        baseHash: baseHashOf(existing),
        description: `Remove MCP server "${name}" from Codex config`,
      },
    ];
    if (!hadManagedComment) {
      actions.push({
        type: 'warn',
        message: 'entry not marked hackkit-managed; may be user-defined',
      });
    }
    return actions;
  },

  async readInstalled(ctx) {
    const skills: string[] = [];
    const baseDir = skillsDirFor(ctx);
    if (existsSync(baseDir)) {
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
    }
    skills.sort();

    let mcpServers: string[] = [];
    const configPath = mcpConfigPathFor(ctx);
    const text = configPath === null ? null : readTextIfExists(configPath);
    if (text !== null) {
      try {
        const parsed = parse(text) as unknown as Record<string, unknown>;
        const servers = parsed['mcp_servers'];
        if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
          mcpServers = Object.keys(servers).sort();
        }
      } catch {
        mcpServers = [];
      }
    }
    return { skills, mcpServers };
  },

  async validateConfig(path) {
    const text = readTextIfExists(path);
    if (text === null) {
      return { valid: false, errors: [`Config file not found: ${path}`] };
    }
    try {
      parse(text);
      return { valid: true, errors: [] };
    } catch (err) {
      return {
        valid: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  },
};

export default codexAdapter;
