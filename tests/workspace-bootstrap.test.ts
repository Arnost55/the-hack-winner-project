import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlanAction } from '../src/planner/plan.js';
import { resolveOnPath } from '../src/cli/doctor.js';
import { detectWorkspace, stackLabel } from '../src/workspace/detect-stack.js';
import {
  composeGitignore,
  GITIGNORE_END,
  GITIGNORE_START,
  stripGitignoreBlock,
} from '../src/workspace/gitignore.js';
import {
  composeAgentsMd,
  composeClaudeMd,
  MARKDOWN_END,
  MARKDOWN_START,
  stripManagedBlock,
  type AgentsMdData,
} from '../src/workspace/instructions.js';
import { planBootstrap, planWorkspaceRemoval } from '../src/workspace/bootstrap.js';

const DATA: AgentsMdData = {
  stacks: ['node'],
  skillIds: ['brainstorm', 'scope-to-demo'],
  subagentIds: ['idea-critic'],
  mcpIds: ['context7'],
};

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-workspace-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function touch(...names: string[]): void {
  for (const name of names) writeFileSync(join(work, name), '', 'utf8');
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

type WriteAction = Extract<PlanAction, { type: 'write-file' }>;

function isWrite(action: PlanAction): action is WriteAction {
  return action.type === 'write-file';
}

describe('detectWorkspace', () => {
  it('reports an empty directory as empty with no stacks', () => {
    expect(detectWorkspace(work)).toEqual({ hasGit: false, stacks: [], empty: true });
  });

  it('treats a missing directory as empty', () => {
    const detection = detectWorkspace(join(work, 'does-not-exist'));
    expect(detection.empty).toBe(true);
    expect(detection.stacks).toEqual([]);
    expect(detection.hasGit).toBe(false);
  });

  it('detects node from package.json', () => {
    touch('package.json');
    expect(detectWorkspace(work).stacks).toEqual(['node']);
  });

  it('detects python and rust in the fixed order', () => {
    touch('pyproject.toml', 'Cargo.toml');
    expect(detectWorkspace(work).stacks).toEqual(['python', 'rust']);
  });

  it('detects go from go.mod', () => {
    touch('go.mod');
    expect(detectWorkspace(work).stacks).toEqual(['go']);
  });

  it('detects dotnet from a .csproj entry', () => {
    touch('App.csproj');
    expect(detectWorkspace(work).stacks).toEqual(['dotnet']);
  });

  it('detects dotnet from a .sln entry', () => {
    touch('App.sln');
    expect(detectWorkspace(work).stacks).toEqual(['dotnet']);
  });

  it('reports hasGit when .git exists', () => {
    mkdirSync(join(work, '.git'));
    expect(detectWorkspace(work).hasGit).toBe(true);
  });

  it('labels stacks or falls back to TBD', () => {
    expect(stackLabel(['node', 'python'])).toBe('node, python');
    expect(stackLabel([])).toBe('TBD');
  });
});

describe('composeGitignore', () => {
  it('creates the managed block with base and node rules', () => {
    const { content, changed } = composeGitignore(null, ['node']);
    expect(changed).toBe(true);
    expect(content.startsWith(`${GITIGNORE_START}\n`)).toBe(true);
    expect(content).toContain(`${GITIGNORE_END}\n`);
    expect(content).toContain('.env\n');
    expect(content).toContain('!.env.example\n');
    expect(content).toContain('node_modules/\n');
    expect(content).toContain('dist/\n');
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves user lines and adds only rules not already present', () => {
    const existing = '# my rules\nnode_modules/\n*.log\n';
    const { content } = composeGitignore(existing, ['node']);
    expect(content.startsWith(existing)).toBe(true);
    expect(countOccurrences(content, 'node_modules/')).toBe(1);
    expect(content).toContain('dist/');
  });

  it('is idempotent: composing again changes nothing', () => {
    const first = composeGitignore(null, ['node', 'python']).content;
    const second = composeGitignore(first, ['node', 'python']);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first);
  });

  it('replaces an existing managed block instead of duplicating it', () => {
    const first = composeGitignore(null, ['node']).content;
    const second = composeGitignore(first, ['python']).content;
    expect(countOccurrences(second, GITIGNORE_START)).toBe(1);
    expect(countOccurrences(second, GITIGNORE_END)).toBe(1);
    expect(second).toContain('__pycache__/');
    expect(second).not.toContain('node_modules/');
  });

  it('omits rules for undetected stacks', () => {
    const { content } = composeGitignore(null, ['node']);
    expect(content).not.toContain('target/');
    expect(content).not.toContain('__pycache__/');
    expect(content).not.toContain('bin/');
    expect(content).not.toContain('*.user');
  });

  it('uses a compact fallback profile when no stack is detected', () => {
    const { content } = composeGitignore(null, []);
    const lines = content.split('\n').filter((line) => line !== '');
    expect(lines.length).toBeLessThan(40);
    expect(content).toContain('node_modules/');
    expect(content).toContain('__pycache__/');
  });

  it('normalizes CRLF input', () => {
    const { content } = composeGitignore('# mine\r\nnode_modules/\r\n', ['node']);
    expect(content).not.toContain('\r');
    expect(content).toContain('# mine\n');
  });
});

describe('stripGitignoreBlock', () => {
  it('removes the managed block and keeps user lines', () => {
    const block = composeGitignore(null, ['node']).content;
    const result = stripGitignoreBlock(`# user line\n${block}`);
    expect(result.removed).toBe(true);
    expect(result.content).toBe('# user line\n');
  });

  it('returns null content for a block-only file', () => {
    const block = composeGitignore(null, ['node']).content;
    const result = stripGitignoreBlock(block);
    expect(result.removed).toBe(true);
    expect(result.content).toBeNull();
  });

  it('reports no removal when there is no block', () => {
    const result = stripGitignoreBlock('# user line\n');
    expect(result.removed).toBe(false);
    expect(result.content).toBe('# user line\n');
  });
});

describe('composeAgentsMd', () => {
  it('creates the managed block with markers and the stack label', () => {
    const { content, changed } = composeAgentsMd(null, { ...DATA, stacks: ['node', 'python'] });
    expect(changed).toBe(true);
    expect(content).toBe(
      [
        MARKDOWN_START,
        '## Workspace guide (managed by hackkit)',
        '- Stack: node, python',
        '- Skills: brainstorm, scope-to-demo',
        '- Subagents: idea-critic',
        '- MCP servers: context7',
        '- Ideas: see IDEA.md; run the idea-council workflow to generate and critique hackathon ideas.',
        '- On a new machine: run `npx hackkit-cli install` to hydrate this setup, then `npx hackkit-cli doctor` to verify.',
        MARKDOWN_END,
        '',
      ].join('\n'),
    );
  });

  it('renders TBD and none for empty lists', () => {
    const { content } = composeAgentsMd(null, {
      stacks: [],
      skillIds: [],
      subagentIds: [],
      mcpIds: [],
    });
    expect(content).toContain('- Stack: TBD\n');
    expect(content).toContain('- Skills: none\n');
    expect(content).toContain('- Subagents: none\n');
    expect(content).toContain('- MCP servers: none\n');
  });

  it('preserves user edits outside the markers across recompose', () => {
    const first = composeAgentsMd(null, DATA).content;
    const edited = `# My notes\nkeep me\n\n${first}\nmore user text\n`;
    const second = composeAgentsMd(edited, { ...DATA, skillIds: ['a', 'b'] });
    expect(second.content).toContain('# My notes');
    expect(second.content).toContain('keep me');
    expect(second.content).toContain('more user text');
    expect(second.content).toContain('- Skills: a, b');
    expect(countOccurrences(second.content, MARKDOWN_START)).toBe(1);
  });

  it('is idempotent', () => {
    const first = composeAgentsMd(null, DATA).content;
    const second = composeAgentsMd(first, DATA);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first);
  });

  it('strips the managed block to null when only the block remains', () => {
    const block = composeAgentsMd(null, DATA).content;
    expect(stripManagedBlock(block)).toEqual({ content: null, removed: true });
  });
});

describe('composeClaudeMd', () => {
  it('creates the @AGENTS.md block when the file is missing', () => {
    const { content, changed } = composeClaudeMd(null);
    expect(changed).toBe(true);
    expect(content).toBe(`${MARKDOWN_START}\n@AGENTS.md\n${MARKDOWN_END}\n`);
  });

  it('is a no-op when @AGENTS.md is already present', () => {
    const existing = '# notes\n@AGENTS.md\n';
    const result = composeClaudeMd(existing);
    expect(result.changed).toBe(false);
    expect(result.content).toBe(existing);
  });

  it('appends to existing content without touching it', () => {
    const { content, changed } = composeClaudeMd('# my notes\n');
    expect(changed).toBe(true);
    expect(content.startsWith('# my notes\n')).toBe(true);
    expect(content).toContain(`${MARKDOWN_START}\n@AGENTS.md\n${MARKDOWN_END}\n`);
  });
});

describe('planBootstrap', () => {
  it('plans write-file actions with a null baseHash for a fresh directory', async () => {
    const actions = await planBootstrap({ projectRoot: work, hasGit: true }, DATA);
    expect(actions).toHaveLength(3);
    const writes = actions.filter(isWrite);
    expect(writes).toHaveLength(3);
    expect(writes.map((a) => a.path).sort()).toEqual(
      ['.gitignore', 'AGENTS.md', 'CLAUDE.md'].map((name) => join(work, name)).sort(),
    );
    for (const write of writes) expect(write.baseHash).toBeNull();
    expect(writes.every((a) => a.description.includes('hackkit-managed block'))).toBe(true);
  });

  it('plans git init when the directory is not a repository and git is available', async () => {
    const actions = await planBootstrap({ projectRoot: work, hasGit: false }, DATA);
    const init = actions.find((a) => a.type === 'run-command');
    if (resolveOnPath('git')) {
      expect(init).toEqual({
        type: 'run-command',
        command: 'git',
        args: ['init'],
        description: 'Initialize a git repository (git init)',
      });
    } else {
      expect(init).toBeUndefined();
      expect(actions[0]).toEqual({
        type: 'warn',
        message: 'git not found on PATH; skipping git init (install git and re-run).',
      });
    }
  });

  it('warns instead of rewriting files that are already up to date', async () => {
    const first = await planBootstrap({ projectRoot: work, hasGit: true }, DATA);
    for (const action of first.filter(isWrite)) writeFileSync(action.path, action.content, 'utf8');
    const second = await planBootstrap({ projectRoot: work, hasGit: true }, DATA);
    expect(second).toHaveLength(3);
    expect(second.every((a) => a.type === 'warn')).toBe(true);
    expect(second).toEqual([
      { type: 'warn', message: '.gitignore is already up to date.' },
      { type: 'warn', message: 'AGENTS.md is already up to date.' },
      { type: 'warn', message: 'CLAUDE.md is already up to date.' },
    ]);
  });

  it('uses the current file hash as baseHash when rewriting an existing file', async () => {
    writeFileSync(join(work, '.gitignore'), '# user line\n', 'utf8');
    const actions = await planBootstrap({ projectRoot: work, hasGit: true }, DATA);
    const write = actions.filter(isWrite).find((a) => a.path === join(work, '.gitignore'));
    expect(write?.baseHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('planWorkspaceRemoval', () => {
  it('strips blocks, deletes block-only files and warns when nothing is managed', async () => {
    const gitignoreBlock = composeGitignore(null, ['node']).content;
    writeFileSync(join(work, '.gitignore'), `# user line\n${gitignoreBlock}`, 'utf8');
    writeFileSync(join(work, 'AGENTS.md'), composeAgentsMd(null, DATA).content, 'utf8');
    writeFileSync(join(work, 'CLAUDE.md'), '# my notes\n', 'utf8');

    const actions = await planWorkspaceRemoval(work);

    const writes = actions.filter(isWrite);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe(join(work, '.gitignore'));
    expect(writes[0]?.content).toBe('# user line\n');
    expect(writes[0]?.baseHash).toMatch(/^[0-9a-f]{64}$/);

    expect(actions).toContainEqual({
      type: 'delete-file',
      path: join(work, 'AGENTS.md'),
      description: 'Delete AGENTS.md (only the hackkit-managed block remained)',
    });
    expect(actions).toContainEqual({
      type: 'warn',
      message: 'CLAUDE.md has no hackkit-managed block; nothing to remove.',
    });
  });

  it('warns for every file when no block exists', async () => {
    const actions = await planWorkspaceRemoval(work);
    expect(actions).toEqual([
      { type: 'warn', message: '.gitignore has no hackkit-managed block; nothing to remove.' },
      { type: 'warn', message: 'AGENTS.md has no hackkit-managed block; nothing to remove.' },
      { type: 'warn', message: 'CLAUDE.md has no hackkit-managed block; nothing to remove.' },
    ]);
  });
});
