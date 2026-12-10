import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import { sha256Text } from '../src/planner/plan.js';
import {
  buildQwenEntry,
  mergeQwenSettings,
  qwenAdapter,
  removeQwenEntry,
} from '../src/adapters/qwen.js';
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

/**
 * Recursively assert no forbidden optional key (env/headers/trust/timeout/
 * oauth/type) appears anywhere in a JSON-shaped value.
 */
const FORBIDDEN_KEYS = ['env', 'headers', 'trust', 'timeout', 'oauth', 'type'];
function expectNoForbiddenKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) expectNoForbiddenKeys(item);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, v] of Object.entries(value)) {
      expect(FORBIDDEN_KEYS).not.toContain(key);
      expectNoForbiddenKeys(v);
    }
  }
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-qwen-test-'));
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
  it('maps skillsDir and mcpConfigPath per scope (settings.json in both)', () => {
    expect(qwenAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.qwen', 'skills'));
    expect(qwenAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.qwen', 'skills'));
    expect(qwenAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.qwen', 'settings.json'));
    expect(qwenAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.qwen', 'settings.json'));
  });

  it('identifies itself as qwen / Qwen Code', () => {
    expect(qwenAdapter.id).toBe('qwen');
    expect(qwenAdapter.displayName).toBe('Qwen Code');
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await qwenAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.qwen config directory alone', async () => {
    mkdirSync(join(homeDir, '.qwen'), { recursive: true });
    expect((await qwenAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact ~/.qwen/skills path', async () => {
    const path = join(homeDir, '.qwen', 'skills');
    mkdirSync(path, { recursive: true });
    const result = await qwenAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });
});

describe('buildQwenEntry', () => {
  it('maps a remote entry (context7) to { httpUrl } — never a url key', () => {
    const entry = buildQwenEntry(context7);
    expect(entry).toEqual({ httpUrl: 'https://mcp.context7.com/mcp' });
    expect('url' in entry).toBe(false);
    expect('command' in entry).toBe(false);
    expect('type' in entry).toBe(false);
    expectNoForbiddenKeys(entry);
  });

  it('maps a stdio entry (playwright) to { command, args }', () => {
    const entry = buildQwenEntry(playwright);
    expect(entry).toEqual({
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
    expect('url' in entry).toBe(false);
    expect('httpUrl' in entry).toBe(false);
    expect('type' in entry).toBe(false);
    expectNoForbiddenKeys(entry);
  });

  it('throws for roadmap entries', () => {
    expect(() => buildQwenEntry(stripe)).toThrow(/roadmap-only/);
  });

  it('throws for server names outside the valid pattern', () => {
    const bad: McpEntry = { ...context7, id: 'bad name!' };
    expect(() => buildQwenEntry(bad)).toThrow(/Invalid Qwen Code MCP server name/);
  });
});

describe('mergeQwenSettings', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildQwenEntry(context7);
    const { content, changed } = mergeQwenSettings(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
    expectNoForbiddenKeys(JSON.parse(content));
  });

  it('preserves unrelated keys incl. the top-level mcp object and other servers', () => {
    const existingText = `${JSON.stringify(
      {
        mcp: {
          allowed: ['context7'],
          excluded: ['legacy'],
          serverCommand: 'qwen mcp',
          toolIdleTimeoutMs: 30000,
        },
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildQwenEntry(playwright),
          'user-added': { httpUrl: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildQwenEntry(context7);
    const { content, changed } = mergeQwenSettings(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['mcp']).toEqual({
      allowed: ['context7'],
      excluded: ['legacy'],
      serverCommand: 'qwen mcp',
      toolIdleTimeoutMs: 30000,
    });
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildQwenEntry(playwright));
    expect(servers['user-added']).toEqual({ httpUrl: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
    expect('url' in (servers['context7'] as Record<string, unknown>)).toBe(false);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildQwenEntry(context7);
    const first = mergeQwenSettings(null, 'context7', entry);
    const second = mergeQwenSettings(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { httpUrl: 'https://mcp.context7.com/mcp' } },
    });
    const { changed } = mergeQwenSettings(existingText, 'context7', buildQwenEntry(context7));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { httpUrl: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeQwenSettings(
      existingText,
      'context7',
      buildQwenEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildQwenEntry(context7));
  });

  it('adds an mcpServers object when the document has none, preserving the mcp object', () => {
    const { content, changed } = mergeQwenSettings(
      '{"mcp":{"serverCommand":"qwen"},"other":1}\n',
      'context7',
      buildQwenEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['mcp']).toEqual({ serverCommand: 'qwen' });
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildQwenEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeQwenSettings('{ not json', 'context7', buildQwenEntry(context7)),
    ).toThrow('Existing Qwen Code settings.json is not valid JSON; refusing to plan an overwrite');
  });

  it('throws for invalid server names', () => {
    expect(() => mergeQwenSettings(null, 'bad name!', {})).toThrow(
      /Invalid Qwen Code MCP server name/,
    );
  });
});

describe('removeQwenEntry', () => {
  it('removes only the target entry and preserves everything else incl. top-level mcp', () => {
    const existingText = `${JSON.stringify(
      {
        mcp: { allowed: ['context7'], toolIdleTimeoutMs: 1000 },
        mcpServers: {
          context7: buildQwenEntry(context7),
          playwright: buildQwenEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeQwenEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['mcp']).toEqual({ allowed: ['context7'], toolIdleTimeoutMs: 1000 });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildQwenEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeQwenEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"mcp":{"allowed":[]}}\n';
    const { content, removed } = removeQwenEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeQwenEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project settings.json for a remote entry (httpUrl, no url key)', () => {
    const actions = qwenAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.qwen', 'settings.json'));
    expect(action.baseHash).toBeNull();
    const parsed = JSON.parse(action.content) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed).toEqual({
      mcpServers: { context7: { httpUrl: 'https://mcp.context7.com/mcp' } },
    });
    expect('url' in parsed.mcpServers['context7']!).toBe(false);
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    expectNoForbiddenKeys(parsed);
  });

  it('writes a fresh user settings.json for a remote entry (user scope is editable)', () => {
    const actions = qwenAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.qwen', 'settings.json'));
    expect(action.baseHash).toBeNull();
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { httpUrl: 'https://mcp.context7.com/mcp' } },
    });
  });

  it('writes the stdio shape for playwright', () => {
    const actions = qwenAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('preserves an existing top-level mcp object when installing', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcp: { excluded: ['x'], toolIdleTimeoutMs: 5 } }, null, 2)}\n`,
    );
    const actions = qwenAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['mcp']).toEqual({ excluded: ['x'], toolIdleTimeoutMs: 5 });
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildQwenEntry(context7),
    );
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildQwenEntry(context7) } }, null, 2)}\n`,
    );
    const actions = qwenAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings.json is invalid JSON', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(configPath, '{ broken');
    expect(() => qwenAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing Qwen Code settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = qwenAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains two installs through the overlay without losing the first server', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    const first = qwenAdapter.planMcpInstall(projectCtx, context7);
    const firstAction = writeFileAction(first, configPath);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);

    const second = qwenAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);
    // Overlay plan hashes the overlay content; callers restore the disk baseHash.
    expect(secondAction.baseHash).toBe(sha256Text(firstAction.content));
    const parsed = JSON.parse(secondAction.content) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers['context7']).toEqual(buildQwenEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildQwenEntry(playwright));
    expect('url' in (parsed.mcpServers['context7'] as Record<string, unknown>)).toBe(false);
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = qwenAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(homeDir, '.qwen', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('uses the project .qwen skills dir for project scope', () => {
    const actions = qwenAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(writeFileAction(actions).path).toBe(
      join(projectRoot, '.qwen', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(projectRoot, '.qwen', 'skills', 'demo-skill');
    expect(qwenAdapter.planRemoveSkill(projectCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(qwenAdapter.planRemoveSkill(projectCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Qwen Code skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project settings.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcp: { allowed: ['context7'] },
          mcpServers: {
            context7: buildQwenEntry(context7),
            playwright: buildQwenEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = qwenAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['mcp']).toEqual({ allowed: ['context7'] });
    expect(parsed['mcpServers']).toEqual({ playwright: buildQwenEntry(playwright) });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { context7: { httpUrl: 'https://user-edited.example.com/mcp' } },
      }),
    );
    const actions = qwenAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when settings.json is missing', () => {
    const actions = qwenAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { playwright: buildQwenEntry(playwright) } }),
    );
    const actions = qwenAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('removes from user settings.json as a plain file write (no run-command)', () => {
    const configPath = join(homeDir, '.qwen', 'settings.json');
    mkdirSync(join(homeDir, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildQwenEntry(context7) } }),
    );
    const actions = qwenAdapter.planRemoveMcp(userCtx, context7);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
  });

  it('chains removals through the overlay', () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildQwenEntry(context7),
          playwright: buildQwenEntry(playwright),
        },
      }),
    );
    const first = qwenAdapter.planRemoveMcp(projectCtx, context7);
    const firstAction = writeFileAction(first, configPath);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);

    const second = qwenAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);
    expect(JSON.parse(secondAction.content)).toEqual({ mcpServers: {} });
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.qwen', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.qwen', 'settings.json'),
      JSON.stringify({
        mcp: { allowed: ['context7'] },
        mcpServers: {
          context7: buildQwenEntry(context7),
          playwright: buildQwenEntry(playwright),
        },
      }),
    );

    const installed = await qwenAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and servers from ~/.qwen', async () => {
    mkdirSync(join(homeDir, '.qwen', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.qwen', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.qwen', 'settings.json'),
      JSON.stringify({ mcpServers: { context7: buildQwenEntry(context7) } }),
    );
    const installed = await qwenAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await qwenAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(join(projectRoot, '.qwen', 'settings.json'), '{ broken');
    expect((await qwenAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildQwenEntry(context7) } }),
    );
    expect(await qwenAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no servers configured)', async () => {
    expect(
      await qwenAdapter.validateConfig(join(projectRoot, '.qwen', 'settings.json')),
    ).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await qwenAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.qwen', 'settings.json');
    mkdirSync(join(projectRoot, '.qwen'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await qwenAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
