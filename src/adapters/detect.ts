import { existsSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { DetectedAgent, InstallContext } from './types.js';

/**
 * Shared detection helper: an agent counts as present when one of its exact
 * managed paths exists on disk (its skills directories or MCP config files),
 * checked path by path instead of probing its config directory. The shared
 * `.agents` tree is a documented read location for several agents, so for a
 * specific agent it is only a fallback signal (weaker evidence); the generic
 * adapter, whose identity IS that tree, opts into counting it.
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

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

/**
 * Detect an agent by the existence of its exact managed paths. Both scopes are
 * checked. Agent-specific paths win; shared `.agents` paths are reported
 * separately as weaker evidence, and are ignored entirely unless
 * `includeShared` is set. Null paths (a surface the agent does not have) are
 * skipped.
 */
export function detectByPaths(
  ctx: InstallContext,
  displayName: string,
  candidatePaths: (string | null)[],
  options: DetectByPathsOptions = {},
): DetectedAgent {
  const roots = sharedAgentRoots(ctx);
  const considered = unique(candidatePaths.filter((p): p is string => p !== null));
  const specific = considered.filter((p) => !roots.some((root) => isInside(p, root)));
  const shared = considered.filter((p) => roots.some((root) => isInside(p, root)));

  const foundSpecific = specific.filter((p) => existsSync(p));
  if (foundSpecific.length > 0) {
    return { detected: true, detail: `Found ${displayName} path ${foundSpecific.join(', ')}` };
  }
  if (options.includeShared) {
    const foundShared = shared.filter((p) => existsSync(p));
    if (foundShared.length > 0) {
      return {
        detected: true,
        detail: `Found ${displayName} shared .agents path ${foundShared.join(', ')}`,
      };
    }
  }

  const checked = specific.length > 0 ? specific : shared;
  return {
    detected: false,
    detail:
      checked.length === 0
        ? `Not found: ${displayName} has no paths to check`
        : `Not found: ${checked.join(' or ')}`,
  };
}
