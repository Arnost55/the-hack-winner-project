import { existsSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { DetectedAgent, InstallContext } from './types.js';

/**
 * Shared detection helper: an agent counts as present only when one of the
 * exact paths hackkit manages for it exists on disk (its skills directories or
 * MCP config files), checked path by path instead of probing its config
 * directory. The shared `.agents` tree is read by several agents, so it never
 * proves that one specific agent is installed; only the generic adapter, whose
 * identity IS that tree, opts into counting it.
 */

export interface DetectByPathsOptions {
  /** Count candidate paths inside the shared `.agents` tree (generic adapter only). */
  includeShared?: boolean;
}

function sharedAgentRoots(ctx: InstallContext): string[] {
  return [join(ctx.homeDir, '.agents'), join(ctx.projectRoot, '.agents')];
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Build the user- and project-scope variants of a context. */
export function scopedContexts(ctx: InstallContext): {
  user: InstallContext;
  project: InstallContext;
} {
  return {
    user: { ...ctx, scope: 'user' },
    project: { ...ctx, scope: 'project' },
  };
}

/**
 * Detect an agent by the existence of its exact managed paths. Paths under the
 * shared `.agents` tree are ignored unless `includeShared` is set. Null paths
 * (a surface the agent does not have) are skipped. Both scopes are checked.
 */
export function detectByPaths(
  ctx: InstallContext,
  displayName: string,
  candidatePaths: (string | null)[],
  options: DetectByPathsOptions = {},
): DetectedAgent {
  const roots = sharedAgentRoots(ctx);
  const considered = candidatePaths.filter((p): p is string => p !== null);
  const usable = options.includeShared
    ? considered
    : considered.filter((p) => !roots.some((root) => isInside(p, root)));
  const found = usable.filter((p) => existsSync(p));
  if (found.length > 0) {
    return { detected: true, detail: `Found ${displayName} path ${found.join(', ')}` };
  }
  return {
    detected: false,
    detail:
      usable.length === 0
        ? `Not found: ${displayName} has no agent-specific paths to check (only the shared .agents tree)`
        : `Not found: ${usable.join(' or ')}`,
  };
}
