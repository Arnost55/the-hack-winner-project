import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashFileIfExists, type PlanAction } from '../planner/plan.js';
import { resolveOnPath } from '../cli/doctor.js';
import { detectWorkspace } from './detect-stack.js';
import { composeGitignore, stripGitignoreBlock } from './gitignore.js';
import {
  composeAgentsMd,
  composeClaudeMd,
  stripManagedBlock,
  type AgentsMdData,
} from './instructions.js';

/**
 * Workspace bootstrap planning.
 *
 * Verified facts:
 * - `git init` creates the repository in the current directory; it is only
 *   meaningful when the project root is not already a git work tree.
 * - `hashFileIfExists` (planner) returns the sha256 of the file's bytes or null
 *   when it is absent, which is exactly the `baseHash` contract of a
 *   write-file action, so it must be awaited before the action is built.
 *
 * Planning never writes to disk: it reads the current file text and returns
 * actions for `applyPlan`. When the caller supplies no stacks, the project root
 * is probed with detectWorkspace so the .gitignore block still matches the code
 * that is actually there.
 */

export interface BootstrapContext {
  projectRoot: string;
  hasGit: boolean;
}

type Compose = (existing: string | null) => { content: string; changed: boolean };
type Strip = (existing: string) => { content: string | null; removed: boolean };

interface ManagedFile {
  name: string;
  compose: Compose;
  strip: Strip;
}

function readTextIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function managedFiles(data: AgentsMdData): ManagedFile[] {
  return [
    {
      name: '.gitignore',
      compose: (existing) => composeGitignore(existing, data.stacks),
      strip: stripGitignoreBlock,
    },
    {
      name: 'AGENTS.md',
      compose: (existing) => composeAgentsMd(existing, data),
      strip: stripManagedBlock,
    },
    {
      name: 'CLAUDE.md',
      compose: (existing) => composeClaudeMd(existing),
      strip: stripManagedBlock,
    },
  ];
}

export async function planBootstrap(
  ctx: BootstrapContext,
  data: AgentsMdData,
): Promise<PlanAction[]> {
  const actions: PlanAction[] = [];

  if (!ctx.hasGit) {
    if (resolveOnPath('git')) {
      actions.push({
        type: 'run-command',
        command: 'git',
        args: ['init'],
        description: 'Initialize a git repository (git init)',
      });
    } else {
      actions.push({
        type: 'warn',
        message: 'git not found on PATH; skipping git init (install git and re-run).',
      });
    }
  }

  const stacks = data.stacks.length > 0 ? data.stacks : detectWorkspace(ctx.projectRoot).stacks;
  const effective: AgentsMdData = { ...data, stacks };

  for (const file of managedFiles(effective)) {
    const path = join(ctx.projectRoot, file.name);
    const existing = readTextIfExists(path);
    const { content, changed } = file.compose(existing);
    if (!changed) {
      actions.push({ type: 'warn', message: `${file.name} is already up to date.` });
      continue;
    }
    actions.push({
      type: 'write-file',
      path,
      content,
      baseHash: await hashFileIfExists(path),
      description: `Write ${file.name} (hackkit-managed block)`,
    });
  }

  return actions;
}

export async function planWorkspaceRemoval(projectRoot: string): Promise<PlanAction[]> {
  const actions: PlanAction[] = [];
  const data: AgentsMdData = { stacks: [], skillIds: [], subagentIds: [], mcpIds: [] };

  for (const file of managedFiles(data)) {
    const path = join(projectRoot, file.name);
    const existing = readTextIfExists(path);
    if (existing === null) {
      actions.push({
        type: 'warn',
        message: `${file.name} has no hackkit-managed block; nothing to remove.`,
      });
      continue;
    }
    const { content, removed } = file.strip(existing);
    if (!removed) {
      actions.push({
        type: 'warn',
        message: `${file.name} has no hackkit-managed block; nothing to remove.`,
      });
      continue;
    }
    if (content === null) {
      actions.push({
        type: 'delete-file',
        path,
        description: `Delete ${file.name} (only the hackkit-managed block remained)`,
      });
      continue;
    }
    if (content !== existing) {
      actions.push({
        type: 'write-file',
        path,
        content,
        baseHash: await hashFileIfExists(path),
        description: `Remove hackkit-managed block from ${file.name}`,
      });
      continue;
    }
    actions.push({ type: 'warn', message: `${file.name} is unchanged.` });
  }

  return actions;
}
