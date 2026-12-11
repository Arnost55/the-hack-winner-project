import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildClaudeEntry,
  claudeAdapter,
  mergeMcpJson,
  removeMcpJsonEntry,
} from '../src/adapters/claude.js';
import type { InstallContext } from '../src/adapters/types.js';
import type { PlanAction } from '../src/planner/plan.js';

const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7') as McpEntry;
const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright') as McpEntry;
const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe') as McpEntry;

const skill: SkillEntry = {
  id: 'demo-skill',
  name: 'Demo Skill',
  description: 'Demo',
  categories: [],
  tags: [],
  author: 'Example',
  provenance: 'community',
  upstream: { kind: 'local', path: 'skills/demo-skill' },
  verifiedAt: '2026-01-01',
  license: null,
  licenseVerified: false,
  requiresBinaries: [],
  dependencies: [],
};

function writeFileAction(
  actions: PlanAction[],
  path?: string,
): Extract<PlanAction, { type: 'write-file' }> {
  const found = actions.find(
    (a): a is Extract<PlanAction, { type: 'write-file' }> =>
      a.type === 'write-file' && (path === undefined || a.path === path),
  );
  if (!found) throw new Error(`Expected a write-file action, got: ${JSON.stringify(actions)}`);
  return found;
}

function warnMessages(actions: PlanAction[]): string[] {
  return actions
    .filter((a): a is Extract<PlanAction, { type: 'warn' }> => a.type === 'warn')
    .map((a) => a.message);
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-claude-test-'));
  homeDir = join(work, 'home');
  projectRoot = join(work, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  userCtx = { homeDir, projectRoot, scope: 'user' };
  projectCtx = { homeDir, projectRoot, scope: 'project' };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('paths and detection', () => {
  it('maps skillsDir and mcpConfigPath per scope', () => {
    expect(claudeAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.claude', 'skills'));
    expect(claudeAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.claude', 'skills'));
    expect(claudeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.mcp.json'));
    expect(claudeAdapter.mcpConfigPath(userCtx)).toBeNull();
  });

  it('detects only when ~/.claude/skills exists, not from ~/.claude alone', async () => {
    expect((await claudeAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    expect((await claudeAdapter.detect(userCtx)).detected).toBe(false);
    const skillsDir = join(homeDir, '.claude', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await claudeAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });
});

describe('buildClaudeEntry', () => {
  it('maps a remote entry (context7) to { type: "http", url }', () => {
    expect(buildClaudeEntry(context7)).toEqual({
      type: 'http',
      url: 'https://mcp.context7.com/mcp',
    });
  });

  it('maps a stdio entry (playwright) to { type: "stdio", command: "npx", args }', () => {
    expect(buildClaudeEntry(playwright)).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
  });

  it('throws for roadmap entries', () => {
    expect(() => buildClaudeEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildClaudeEntry(context7);
    const { content, changed } = mergeMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildClaudeEntry(playwright),
          'user-added': { type: 'http', url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildClaudeEntry(context7);
    const { content, changed } = mergeMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildClaudeEntry(playwright));
    expect(servers['user-added']).toEqual({ type: 'http', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildClaudeEntry(context7);
    const first = mergeMcpJson(null, 'context7', entry);
    const second = mergeMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp', type: 'http' } },
    });
    const { changed } = mergeMcpJson(existingText, 'context7', buildClaudeEntry(context7));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { type: 'http', url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeMcpJson(existingText, 'context7', buildClaudeEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildClaudeEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeMcpJson(
      '{"other": 1}\n',
      'context7',
      buildClaudeEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildClaudeEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeMcpJson('{ not json', 'context7', buildClaudeEntry(context7)),
    ).toThrow('Existing .mcp.json is not valid JSON; refusing to plan an overwrite');
  });
});

describe('removeMcpJsonEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildClaudeEntry(context7),
          playwright: buildClaudeEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeMcpJsonEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildClaudeEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"type":"stdio"}}}\n';
    const { content, removed } = removeMcpJsonEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"other":1}\n';
    const { content, removed } = removeMcpJsonEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeMcpJsonEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  it('writes a fresh .mcp.json for a remote entry with a redacted diff', () => {
    const actions = claudeAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { type: 'http', url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
  });

  it('writes the stdio shape for playwright', () => {
    const actions = claudeAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildClaudeEntry(context7) } }, null, 2)}\n`,
    );
    const actions = claudeAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([
      expect.stringContaining('already up to date'),
    ]);
  });

  it('throws when the existing .mcp.json is invalid JSON', () => {
    writeFileSync(join(projectRoot, '.mcp.json'), '{ broken');
    expect(() => claudeAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing .mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = claudeAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planMcpInstall user scope', () => {
  it('plans a claude mcp add-json run-command and never writes .claude.json', () => {
    const actions = claudeAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    const action = actions.find(
      (a): a is Extract<PlanAction, { type: 'run-command' }> => a.type === 'run-command',
    );
    if (!action) throw new Error(`Expected a run-command action, got: ${JSON.stringify(actions)}`);
    expect(action.command).toBe('claude');
    expect(action.args).toEqual([
      'mcp',
      'add-json',
      'context7',
      JSON.stringify({ type: 'http', url: 'https://mcp.context7.com/mcp' }),
      '--scope',
      'user',
    ]);
    expect(action.args).toContain('--scope');
    expect(action.args).toContain('user');
    expect(action.description).toContain('OAuth');
  });

  it('plans the stdio entry JSON for user scope too', () => {
    const actions = claudeAdapter.planMcpInstall(userCtx, playwright);
    const action = actions.find(
      (a): a is Extract<PlanAction, { type: 'run-command' }> => a.type === 'run-command',
    );
    if (!action) throw new Error('Expected a run-command action');
    expect(action.args).toContain(
      JSON.stringify({ type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] }),
    );
  });

  it('still warns (no command) for roadmap entries at user scope', () => {
    const actions = claudeAdapter.planMcpInstall(userCtx, stripe);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = claudeAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.claude', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.claude', 'skills', 'demo-skill');
    expect(claudeAdapter.planRemoveSkill(userCtx, 'demo-skill')).toHaveLength(1);
    expect(claudeAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(claudeAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Claude Code skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project .mcp.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildClaudeEntry(context7),
            playwright: buildClaudeEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = claudeAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildClaudeEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { context7: { type: 'http', url: 'https://user-edited.example.com/mcp' } },
      }),
    );
    const actions = claudeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when .mcp.json is missing', () => {
    const actions = claudeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({ mcpServers: { playwright: buildClaudeEntry(playwright) } }),
    );
    const actions = claudeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('plans claude mcp remove plus a scope-flag warning for user scope', () => {
    const actions = claudeAdapter.planRemoveMcp(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    const action = actions.find(
      (a): a is Extract<PlanAction, { type: 'run-command' }> => a.type === 'run-command',
    );
    if (!action) throw new Error('Expected a run-command action');
    expect(action.command).toBe('claude');
    expect(action.args).toEqual(['mcp', 'remove', 'context7']);
    expect(warnMessages(actions).some((m) => m.includes('unverified'))).toBe(true);
    expect(warnMessages(actions).some((m) => m.includes('claude mcp remove --help'))).toBe(true);
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.claude', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildClaudeEntry(context7),
          playwright: buildClaudeEntry(playwright),
        },
      }),
    );

    const installed = await claudeAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope servers from ~/.claude.json (top-level + projects, deduped)', async () => {
    mkdirSync(join(homeDir, '.claude', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.claude', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: { context7: buildClaudeEntry(context7) },
        projects: {
          '/some/project': {
            mcpServers: {
              context7: buildClaudeEntry(context7),
              playwright: buildClaudeEntry(playwright),
            },
          },
        },
      }),
    );
    const installed = await claudeAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await claudeAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
      subagents: [],
    });
    writeFileSync(join(projectRoot, '.mcp.json'), '{ broken');
    expect((await claudeAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildClaudeEntry(context7) } }),
    );
    expect(await claudeAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no project servers configured)', async () => {
    expect(await claudeAdapter.validateConfig(join(projectRoot, '.mcp.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(configPath, '{ not json');
    const result = await claudeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await claudeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
