import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Workspace stack detection.
 *
 * Verified facts (standard ecosystem file names):
 * - Node.js projects are marked by package.json and the pnpm/bun/yarn lockfiles.
 * - Python projects are marked by pyproject.toml, requirements.txt or uv.lock.
 * - Cargo.toml (Rust), go.mod (Go) and *.csproj / *.sln (.NET) are the
 *   canonical project file names of their ecosystems.
 * - `.git` marks a git working tree; it is a directory for normal clones and a
 *   file for worktrees, so existence alone is the test.
 *
 * Detection is a fast existsSync probe; it never reads or parses the files.
 */

export type StackId = 'node' | 'python' | 'rust' | 'go' | 'dotnet';

export interface WorkspaceDetection {
  hasGit: boolean;
  stacks: StackId[];
  empty: boolean;
}

const NODE_MARKERS = ['package.json', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'yarn.lock'];
const PYTHON_MARKERS = ['pyproject.toml', 'requirements.txt', 'uv.lock'];
const RUST_MARKERS = ['Cargo.toml'];
const GO_MARKERS = ['go.mod'];

function hasAnyMarker(projectRoot: string, markers: string[]): boolean {
  return markers.some((marker) => existsSync(join(projectRoot, marker)));
}

/** Root entries, or null when the directory is missing or unreadable. */
function readRootEntries(projectRoot: string): string[] | null {
  try {
    return readdirSync(projectRoot);
  } catch {
    return null;
  }
}

/** Stacks are reported in the fixed order node, python, rust, go, dotnet. */
export function detectWorkspace(projectRoot: string): WorkspaceDetection {
  const hasGit = existsSync(join(projectRoot, '.git'));
  const entries = readRootEntries(projectRoot);
  const empty = entries === null || entries.length === 0;
  const stacks: StackId[] = [];
  if (hasAnyMarker(projectRoot, NODE_MARKERS)) stacks.push('node');
  if (hasAnyMarker(projectRoot, PYTHON_MARKERS)) stacks.push('python');
  if (hasAnyMarker(projectRoot, RUST_MARKERS)) stacks.push('rust');
  if (hasAnyMarker(projectRoot, GO_MARKERS)) stacks.push('go');
  if (
    entries !== null &&
    entries.some((entry) => entry.endsWith('.csproj') || entry.endsWith('.sln'))
  ) {
    stacks.push('dotnet');
  }
  return { hasGit, stacks, empty };
}

export function stackLabel(stacks: StackId[]): string {
  return stacks.length === 0 ? 'TBD' : stacks.join(', ');
}
