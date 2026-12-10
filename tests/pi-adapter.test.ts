import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import { buildPiEntry, mergePiMcpJson, piAdapter, removePiMcpEntry } from '../src/adapters/pi.js';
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-pi-test-'));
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
    expect(piAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.pi', 'agent', 'skills'));
    expect(piAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.pi', 'skills'));
    expect(piAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.pi', 'agent', 'mcp.json'));
    expect(piAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.pi', 'mcp.json'));
  });

  it('does not detect from the ~/.pi directory alone', async () => {
    expect((await piAdapter.detect(userCtx)).detected).toBe(false);
    expect((await piAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.pi'), { recursive: true });
    expect((await piAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.pi', 'agent', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await piAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects the exact project-scope MCP config file', async () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(configPath, '');
    const result = await piAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('buildPiEntry', () => {
  it('maps a stdio entry (playwright) to { command, args } with no type key', () => {
    const entry = buildPiEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry)).toEqual(['command', 'args']);
    expect(entry).not.toHaveProperty('type');
    expect(entry).not.toHaveProperty('env');
  });

  it('maps a remote entry (context7) to { url } only, with no type key', () => {
    const entry = buildPiEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
    expect(entry).not.toHaveProperty('type');
    expect(entry).not.toHaveProperty('headers');
    expect(entry).not.toHaveProperty('oauth');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildPiEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergePiMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildPiEntry(context7);
    const { content, changed } = mergePiMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildPiEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildPiEntry(context7);
    const { content, changed } = mergePiMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildPiEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildPiEntry(context7);
    const first = mergePiMcpJson(null, 'context7', entry);
    const second = mergePiMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { playwright: { args: ['@playwright/mcp@0.0.86'], command: 'npx' } },
    });
    const { changed } = mergePiMcpJson(existingText, 'playwright', buildPiEntry(playwright));
    expect(changed).toBe(false);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergePiMcpJson('{ not json', 'context7', buildPiEntry(context7))).toThrow(
      'Existing MCP config is not valid JSON; refusing to plan an overwrite',
    );
  });
});

describe('removePiMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildPiEntry(context7),
          playwright: buildPiEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removePiMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildPiEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removePiMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removePiMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project .pi/mcp.json and adds a trust warning', () => {
    const actions = piAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.pi', 'mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.content).not.toContain('${');
    expect(action.content).not.toContain('"type"');
    const warns = warnMessages(actions);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('trusted');
  });

  it('writes the stdio shape with no type key and warns about trust', () => {
    const actions = piAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
    expect(action.content).not.toContain('"type"');
    expect(warnMessages(actions)[0]).toContain('trusted');
  });

  it('writes user scope to ~/.pi/agent/mcp.json without a trust warning', () => {
    const actions = piAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.pi', 'agent', 'mcp.json'));
    expect(warnMessages(actions)).toEqual([]);
  });

  it('returns a warn-only plan (plus trust warning) when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildPiEntry(context7) } }, null, 2)}\n`,
    );
    const actions = piAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    const warns = warnMessages(actions);
    expect(warns[0]).toContain('already up to date');
    expect(warns[1]).toContain('trusted');
  });

  it('throws when the existing mcp.json is invalid JSON', () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(configPath, '{ broken');
    expect(() => piAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing MCP config is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = piAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project mcp.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildPiEntry(context7),
            playwright: buildPiEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = piAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildPiEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('warns only when the config file is missing', () => {
    const actions = piAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = piAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.pi', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
  });

  it('uses the user-scope agent skills dir', () => {
    const actions = piAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(writeFileAction(actions).path).toBe(
      join(homeDir, '.pi', 'agent', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.pi', 'agent', 'skills', 'demo-skill');
    expect(piAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(piAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Pi skills directory',
      },
    ]);
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.pi', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');

    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.pi', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildPiEntry(context7),
          playwright: buildPiEntry(playwright),
        },
      }),
    );

    const installed = await piAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and servers from ~/.pi/agent', async () => {
    mkdirSync(join(homeDir, '.pi', 'agent', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.pi', 'agent', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.pi', 'agent', 'mcp.json'),
      JSON.stringify({ mcpServers: { context7: buildPiEntry(context7) } }),
    );
    const installed = await piAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await piAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(join(projectRoot, '.pi', 'mcp.json'), '{ broken');
    expect((await piAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { context7: buildPiEntry(context7) } }));
    expect(await piAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid', async () => {
    expect(await piAdapter.validateConfig(join(projectRoot, '.pi', 'mcp.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, 'mcp.json');
    writeFileSync(configPath, '{ not json');
    const result = await piAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe('overlay chaining', () => {
  it('chains installs through the overlay so both servers land in one document', () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    const first = piAdapter.planMcpInstall(projectCtx, context7);
    const overlay = new Map<string, string>([[configPath, writeFileAction(first, configPath).content]]);
    const second = piAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const action = writeFileAction(second, configPath);
    const parsed = JSON.parse(action.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildPiEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildPiEntry(playwright));
  });

  it('reports unchanged when re-planning the same entry against the overlay', () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    const first = piAdapter.planMcpInstall(projectCtx, context7);
    const overlay = new Map<string, string>([[configPath, writeFileAction(first, configPath).content]]);
    const second = piAdapter.planMcpInstall(projectCtx, context7, overlay);
    expect(second.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(second)[0]).toContain('already up to date');
  });

  it('chains removals through the overlay down to an empty mcpServers object', () => {
    const configPath = join(projectRoot, '.pi', 'mcp.json');
    mkdirSync(join(projectRoot, '.pi'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildPiEntry(context7),
          playwright: buildPiEntry(playwright),
        },
      }),
    );
    const first = piAdapter.planRemoveMcp(projectCtx, context7);
    const overlay = new Map<string, string>([[configPath, writeFileAction(first, configPath).content]]);
    const second = piAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const action = writeFileAction(second, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
  });
});
