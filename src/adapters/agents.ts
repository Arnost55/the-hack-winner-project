import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * Generic `.agents` adapter (skills only; MCP warn-only by design).
 *
 * Verified facts:
 * - `.agents/skills/<id>/SKILL.md` is a documented compatibility read location
 *   for multiple agents: Codex user scope `$HOME/.agents/skills` and project
 *   scope `<root>/.agents/skills` (src/adapters/codex.ts), Zed in both scopes
 *   (src/adapters/zed.ts), Warp in both scopes (src/adapters/warp.ts), Amp
 *   project scope (src/adapters/amp.ts), Muse project scope
 *   (src/adapters/muse.ts) and Antigravity project scope
 *   (src/adapters/antigravity.ts). Kiro, Pi, Qwen Code and Roo Code also read
 *   it but write their own directories.
 * - Detection: `<homeDir>/.agents` exists.
 *
 * Not verified:
 * - There is NO generic `.agents` MCP config file. Antigravity's
 *   `<root>/.agents/mcp_config.json` is Antigravity-specific, not a generic
 *   convention. This adapter therefore never writes an MCP config: MCP
 *   install/remove plans are warn-only, and `mcpConfigPath()` is null in both
 *   scopes. Users must configure MCP in the agent's own config file.
 * - `validateConfig` always returns valid: this adapter owns no config file.
 *
 * All plan methods are pure (sync filesystem reads only, and only for skill
 * paths/base hashes); nothing is written here — the planner applies actions.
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

function skillsDirFor(ctx: InstallContext): string {
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.agents', 'skills')
    : join(ctx.projectRoot, '.agents', 'skills');
}

export const agentsAdapter: AgentAdapter = {
  id: 'agents',
  displayName: 'Generic .agents',

  async detect(ctx) {
    // This adapter IS the shared .agents tree, so it opts into counting it.
    const { user, project } = scopedContexts(ctx);
    return detectByPaths(
      ctx,
      'Generic .agents',
      [skillsDirFor(user), skillsDirFor(project)],
      { includeShared: true },
    );
  },

  skillsDir(ctx) {
    return skillsDirFor(ctx);
  },

  mcpConfigPath(_ctx) {
    // No generic .agents MCP config file is verified; Antigravity's
    // .agents/mcp_config.json is Antigravity-specific (see module header).
    return null;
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

  planMcpInstall(ctx, mcp, _overlay) {
    // Warn-only in BOTH scopes by design (see module header): there is no
    // generic .agents MCP config to edit, so the overlay is ignored.
    return [
      {
        type: 'warn',
        message:
          `MCP "${mcp.id}" (${mcp.name}) is not auto-configured for Generic .agents (${ctx.scope} scope): ` +
          `no generic .agents MCP config file is verified, so hackkit writes nothing here. ` +
          `Configure MCP in the agent's own config file instead.`,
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
          description: `Remove skill "${skillId}" from .agents skills directory`,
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

  planRemoveMcp(ctx, mcp, _overlay) {
    // Warn-only in BOTH scopes by design (see module header): hackkit never
    // wrote an MCP config for this adapter, so there is nothing to remove.
    return [
      {
        type: 'warn',
        message:
          `hackkit never wrote MCP config for Generic .agents, so MCP "${mcp.id}" (${mcp.name}) was not removed ` +
          `automatically (${ctx.scope} scope). Remove it from the agent's own config file manually.`,
      },
    ];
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
        if (isDir) skills.push(entry.name);
      }
    } catch {
      // skillsDir absent/unreadable: report no skills.
    }
    skills.sort();
    // No generic .agents MCP config exists to read servers from.
    return { skills, mcpServers: [] };
  },

  async validateConfig(_path) {
    // Always valid by design (see module header): this adapter owns no
    // config file, so there is nothing honest to report invalid.
    return { valid: true, errors: [] };
  },
};

export default agentsAdapter;
