import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  ampAdapter,
  buildAmpEntry,
  mergeAmpSettings,
  removeAmpEntry,
} from '../src/adapters/amp.js';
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

function serversOf(content: string): Record<string, unknown> {
  const parsed = JSON.parse(content) as Record<string, unknown>;
  return parsed['amp.mcpServers'] as Record<string, unknown>;
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-amp-test-'));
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
  it('maps skillsDir per scope', () => {
    expect(ampAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.agents', 'skills'));
    expect(ampAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.config', 'agents', 'skills'));
  });

  it('defaults mcpConfigPath to settings.json per scope when none exists', () => {
    expect(ampAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.amp', 'settings.json'),
    );
    expect(ampAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.config', 'amp', 'settings.json'),
    );
  });

  it('picks an existing settings.jsonc over settings.json', () => {
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(join(projectRoot, '.amp', 'settings.jsonc'), '{"amp.mcpServers":{}}\n');
    expect(ampAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.amp', 'settings.jsonc'),
    );
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await ampAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.config/amp config directory alone', async () => {
    mkdirSync(join(homeDir, '.config', 'amp'), { recursive: true });
    expect((await ampAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the shared .agents/skills tree alone', async () => {
    mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });
    expect((await ampAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user skills dir', async () => {
    const path = join(homeDir, '.config', 'agents', 'skills');
    mkdirSync(path, { recursive: true });
    const result = await ampAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });

  it('exposes id and displayName', () => {
    expect(ampAdapter.id).toBe('amp');
    expect(ampAdapter.displayName).toBe('Amp');
  });
});

describe('buildAmpEntry', () => {
  it('maps a remote entry (context7) to { url } only', () => {
    const entry = buildAmpEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
    expect(entry).not.toHaveProperty('type');
    expect(entry).not.toHaveProperty('headers');
    expect(entry).not.toHaveProperty('includeTools');
  });

  it('maps a stdio entry (playwright) to { command, args } with no type/env', () => {
    const entry = buildAmpEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry).sort()).toEqual(['args', 'command']);
    expect(entry).not.toHaveProperty('type');
    expect(entry).not.toHaveProperty('env');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildAmpEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeAmpSettings', () => {
  it('creates a fresh document under the literal "amp.mcpServers" top-level key', () => {
    const entry = buildAmpEntry(context7);
    const { content, changed } = mergeAmpSettings(null, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed).toEqual({ 'amp.mcpServers': { context7: entry } });
    expect(Object.keys(parsed)).toEqual(['amp.mcpServers']);
    expect(parsed).not.toHaveProperty('mcpServers');
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated settings and other server entries', () => {
    const existingText = `${JSON.stringify(
      {
        'amp.someSetting': { keep: true },
        'amp.mcpServers': {
          playwright: buildAmpEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildAmpEntry(context7);
    const { content, changed } = mergeAmpSettings(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['amp.someSetting']).toEqual({ keep: true });
    const servers = parsed['amp.mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildAmpEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildAmpEntry(context7);
    const first = mergeAmpSettings(null, 'context7', entry);
    const second = mergeAmpSettings(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      'amp.mcpServers': { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    const { changed } = mergeAmpSettings(existingText, 'context7', buildAmpEntry(context7));
    expect(changed).toBe(false);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeAmpSettings('{ not json', 'context7', buildAmpEntry(context7)),
    ).toThrow(/not valid JSON/);
  });

  it('throws when amp.mcpServers is not an object', () => {
    expect(() =>
      mergeAmpSettings('{"amp.mcpServers": []}', 'context7', buildAmpEntry(context7)),
    ).toThrow(/non-object "amp.mcpServers"/);
  });
});

describe('removeAmpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        'amp.someSetting': 'keep',
        'amp.mcpServers': {
          context7: buildAmpEntry(context7),
          playwright: buildAmpEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeAmpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['amp.someSetting']).toBe('keep');
    const servers = parsed['amp.mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildAmpEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"amp.mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeAmpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeAmpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  it('writes .amp/settings.json and warns about amp mcp approve', () => {
    const actions = ampAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.amp', 'settings.json'));
    expect(action.baseHash).toBeNull();
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed).toEqual({
      'amp.mcpServers': { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(parsed).not.toHaveProperty('mcpServers');
    expect(action.redactedDiff).toContain('context7');
    expect(action.content).not.toContain('${');
    const warns = warnMessages(actions);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('amp mcp approve');
  });

  it('writes the stdio shape for playwright', () => {
    const actions = ampAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      'amp.mcpServers': {
        playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('writes to a seeded settings.jsonc path when present', () => {
    const configPath = join(projectRoot, '.amp', 'settings.jsonc');
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(configPath, '{"amp.mcpServers":{}}\n');
    const actions = ampAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(serversOf(action.content)['context7']).toEqual(buildAmpEntry(context7));
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.amp', 'settings.json');
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ 'amp.mcpServers': { context7: buildAmpEntry(context7) } }, null, 2)}\n`,
    );
    const actions = ampAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings file is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(join(projectRoot, '.amp', 'settings.json'), '{ broken');
    expect(() => ampAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      /not valid JSON/,
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = ampAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planMcpInstall user scope', () => {
  it('writes ~/.config/amp/settings.json without the approval warn', () => {
    const actions = ampAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.config', 'amp', 'settings.json'));
    expect(warnMessages(actions)).toEqual([]);
    expect(JSON.parse(action.content)).toEqual({
      'amp.mcpServers': { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = ampAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.agents', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.config', 'agents', 'skills', 'demo-skill');
    expect(ampAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(ampAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Amp skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry without warning when unmodified', () => {
    const configPath = join(projectRoot, '.amp', 'settings.json');
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          'amp.mcpServers': {
            context7: buildAmpEntry(context7),
            playwright: buildAmpEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = ampAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      'amp.mcpServers': { playwright: buildAmpEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
    expect(action.redactedDiff).toContain('- amp.mcpServers.context7');
  });

  it('warns only when the settings file is missing', () => {
    const actions = ampAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });
});

describe('overlay chaining', () => {
  it('second plan against the first plan overlay contains BOTH servers', () => {
    const firstActions = ampAdapter.planMcpInstall(projectCtx, context7);
    const first = writeFileAction(firstActions);
    expect(serversOf(first.content)).toEqual({ context7: buildAmpEntry(context7) });

    const overlay = new Map<string, string>([[first.path, first.content]]);
    const secondActions = ampAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const second = writeFileAction(secondActions, first.path);
    const servers = serversOf(second.content);
    expect(Object.keys(servers).sort()).toEqual(['context7', 'playwright']);
    expect(servers['context7']).toEqual(buildAmpEntry(context7));
    expect(servers['playwright']).toEqual(buildAmpEntry(playwright));
  });

  it('resolves a .jsonc target introduced only by the overlay', () => {
    const jsoncPath = join(projectRoot, '.amp', 'settings.jsonc');
    const overlay = new Map<string, string>([[jsoncPath, '{"amp.mcpServers":{}}\n']]);
    const actions = ampAdapter.planMcpInstall(projectCtx, context7, overlay);
    expect(writeFileAction(actions).path).toBe(jsoncPath);
  });
});

describe('readInstalled', () => {
  it('lists seeded skills with SKILL.md and amp.mcpServers keys', async () => {
    const skillsBase = join(projectRoot, '.agents', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.amp', 'settings.json'),
      JSON.stringify({
        'amp.mcpServers': {
          context7: buildAmpEntry(context7),
          playwright: buildAmpEntry(playwright),
        },
      }),
    );

    const installed = await ampAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await ampAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(join(projectRoot, '.amp', 'settings.json'), '{ broken');
    expect((await ampAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an amp.mcpServers object', async () => {
    const configPath = join(projectRoot, '.amp', 'settings.json');
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ 'amp.mcpServers': { context7: buildAmpEntry(context7) } }),
    );
    expect(await ampAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid', async () => {
    expect(await ampAdapter.validateConfig(join(projectRoot, '.amp', 'settings.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.amp', 'settings.json');
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await ampAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object amp.mcpServers value', async () => {
    const configPath = join(projectRoot, '.amp', 'settings.json');
    mkdirSync(join(projectRoot, '.amp'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ 'amp.mcpServers': ['context7'] }));
    const result = await ampAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('amp.mcpServers');
  });
});
