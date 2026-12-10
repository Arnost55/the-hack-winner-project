import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import { sha256Text } from '../src/planner/plan.js';
import {
  buildKiroEntry,
  kiroAdapter,
  mergeKiroMcpJson,
  removeKiroMcpEntry,
} from '../src/adapters/kiro.js';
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

/** Keys Kiro does not document and this adapter must never emit. */
const FORBIDDEN_KEYS = [
  'type',
  'env',
  'headers',
  'oauth',
  'disabled',
  'autoApprove',
  'timeout',
] as const;

function expectNoForbiddenKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) expectNoForbiddenKeys(item);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, v] of Object.entries(value)) {
      expect(FORBIDDEN_KEYS as readonly string[]).not.toContain(key);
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-kiro-test-'));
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
    expect(kiroAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.kiro', 'skills'));
    expect(kiroAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.kiro', 'skills'));
    expect(kiroAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.kiro', 'settings', 'mcp.json'),
    );
    expect(kiroAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.kiro', 'settings', 'mcp.json'),
    );
  });

  it('exposes the kiro id and display name', () => {
    expect(kiroAdapter.id).toBe('kiro');
    expect(kiroAdapter.displayName).toBe('Kiro');
  });

  it('does not detect from the ~/.kiro directory alone', async () => {
    expect((await kiroAdapter.detect(userCtx)).detected).toBe(false);
    expect((await kiroAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.kiro'), { recursive: true });
    expect((await kiroAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.kiro', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await kiroAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects the exact project-scope MCP config file', async () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, '');
    const result = await kiroAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('buildKiroEntry', () => {
  it('maps a remote entry (context7) to { url } only', () => {
    const entry = buildKiroEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
    expectNoForbiddenKeys(entry);
  });

  it('maps a stdio entry (playwright) to { command, args } with no type key', () => {
    const entry = buildKiroEntry(playwright);
    expect(entry).toEqual({
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
    expect('type' in entry).toBe(false);
    expect('url' in entry).toBe(false);
    expectNoForbiddenKeys(entry);
  });

  it('throws for roadmap entries', () => {
    expect(() => buildKiroEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeKiroMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildKiroEntry(context7);
    const { content, changed } = mergeKiroMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
    expectNoForbiddenKeys(JSON.parse(content));
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildKiroEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildKiroEntry(context7);
    const { content, changed } = mergeKiroMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildKiroEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
    expectNoForbiddenKeys(parsed);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildKiroEntry(context7);
    const first = mergeKiroMcpJson(null, 'context7', entry);
    const second = mergeKiroMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { playwright: { args: ['@playwright/mcp@0.0.86'], command: 'npx' } },
    });
    const { changed } = mergeKiroMcpJson(existingText, 'playwright', buildKiroEntry(playwright));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeKiroMcpJson(existingText, 'context7', buildKiroEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildKiroEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeKiroMcpJson('{"other": 1}\n', 'context7', buildKiroEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildKiroEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeKiroMcpJson('{ not json', 'context7', buildKiroEntry(context7))).toThrow(
      'Existing Kiro mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('throws when mcpServers is not an object', () => {
    expect(() =>
      mergeKiroMcpJson('{"mcpServers":["context7"]}', 'context7', buildKiroEntry(context7)),
    ).toThrow(/non-object "mcpServers"/);
  });
});

describe('removeKiroMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildKiroEntry(context7),
          playwright: buildKiroEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeKiroMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildKiroEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeKiroMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"other":1}\n';
    const { content, removed } = removeKiroMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeKiroMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project mcp.json for a remote entry (url only)', () => {
    const actions = kiroAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.kiro', 'settings', 'mcp.json'));
    expect(action.baseHash).toBeNull();
    const parsed = JSON.parse(action.content) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed).toEqual({ mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } } });
    expect(Object.keys(parsed.mcpServers['context7']!)).toEqual(['url']);
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    expectNoForbiddenKeys(parsed);
  });

  it('writes a fresh user mcp.json for a remote entry (user scope is editable)', () => {
    const actions = kiroAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.kiro', 'settings', 'mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
  });

  it('writes the stdio shape for playwright with no type key', () => {
    const actions = kiroAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
    expect(action.content).not.toContain('"type"');
  });

  it('uses the on-disk baseHash when the config already exists', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    const existing = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;
    writeFileSync(configPath, existing);
    const action = writeFileAction(kiroAdapter.planMcpInstall(projectCtx, context7));
    expect(action.baseHash).toBe(sha256Text(existing));
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildKiroEntry(context7) } }, null, 2)}\n`,
    );
    const actions = kiroAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing mcp.json is invalid JSON', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, '{ broken');
    expect(() => kiroAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing Kiro mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = kiroAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains two installs through the overlay without losing the first server', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    const first = kiroAdapter.planMcpInstall(projectCtx, context7);
    const firstAction = writeFileAction(first, configPath);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);

    const second = kiroAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);
    // Overlay plan hashes the overlay content; callers restore the disk baseHash.
    expect(secondAction.baseHash).toBe(sha256Text(firstAction.content));
    const parsed = JSON.parse(secondAction.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildKiroEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildKiroEntry(playwright));
    expectNoForbiddenKeys(parsed);
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = kiroAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(homeDir, '.kiro', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('targets the project skills dir for project scope', () => {
    const action = writeFileAction(
      kiroAdapter.planSkillInstall(projectCtx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]),
    );
    expect(action.path).toBe(join(projectRoot, '.kiro', 'skills', 'demo-skill', 'SKILL.md'));
  });

  it('sets baseHash from the existing file content when re-installing', () => {
    const path = join(projectRoot, '.kiro', 'skills', 'demo-skill', 'SKILL.md');
    mkdirSync(join(projectRoot, '.kiro', 'skills', 'demo-skill'), { recursive: true });
    writeFileSync(path, '# Old\n');
    const action = writeFileAction(
      kiroAdapter.planSkillInstall(projectCtx, skill, [{ relativePath: 'SKILL.md', content: '# New\n' }]),
    );
    expect(action.baseHash).toBe(sha256Text('# Old\n'));
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.kiro', 'skills', 'demo-skill');
    expect(kiroAdapter.planRemoveSkill(userCtx, 'demo-skill')).toHaveLength(1);
    expect(kiroAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(kiroAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Kiro skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project mcp.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildKiroEntry(context7),
            playwright: buildKiroEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = kiroAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildKiroEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: { url: 'https://user-edited.example.com/mcp' } } }),
    );
    const actions = kiroAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when mcp.json is missing', () => {
    const actions = kiroAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { playwright: buildKiroEntry(playwright) } }));
    const actions = kiroAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('removes from user mcp.json as a plain file write (no run-command)', () => {
    const configPath = join(homeDir, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(homeDir, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { context7: buildKiroEntry(context7) } }));
    const actions = kiroAdapter.planRemoveMcp(userCtx, context7);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
  });

  it('chains two removals through the overlay', () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildKiroEntry(context7),
          playwright: buildKiroEntry(playwright),
        },
      }),
    );
    const first = kiroAdapter.planRemoveMcp(projectCtx, context7);
    const firstAction = writeFileAction(first, configPath);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);

    const second = kiroAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);
    expect(JSON.parse(secondAction.content)).toEqual({ mcpServers: {} });
    expect(warnMessages(second)).toEqual([]);
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.kiro', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.kiro', 'settings', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildKiroEntry(context7),
          playwright: buildKiroEntry(playwright),
        },
      }),
    );

    const installed = await kiroAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and servers from ~/.kiro', async () => {
    mkdirSync(join(homeDir, '.kiro', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.kiro', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    mkdirSync(join(homeDir, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      join(homeDir, '.kiro', 'settings', 'mcp.json'),
      JSON.stringify({ mcpServers: { context7: buildKiroEntry(context7) } }),
    );
    const installed = await kiroAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await kiroAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(join(projectRoot, '.kiro', 'settings', 'mcp.json'), '{ broken');
    expect((await kiroAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { context7: buildKiroEntry(context7) } }));
    expect(await kiroAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no servers configured)', async () => {
    expect(await kiroAdapter.validateConfig(join(projectRoot, '.kiro', 'settings', 'mcp.json'))).toEqual(
      { valid: true, errors: [] },
    );
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await kiroAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(projectRoot, '.kiro', 'settings'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await kiroAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
