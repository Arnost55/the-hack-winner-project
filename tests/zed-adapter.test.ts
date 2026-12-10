import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildZedEntry,
  mergeZedSettings,
  removeZedEntry,
  zedAdapter,
} from '../src/adapters/zed.js';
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-zed-test-'));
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
    expect(zedAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.agents', 'skills'));
    expect(zedAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.agents', 'skills'));
    expect(zedAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.config', 'zed', 'settings.json'),
    );
    expect(zedAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.zed', 'settings.json'));
  });

  it('has the verified id and display name', () => {
    expect(zedAdapter.id).toBe('zed');
    expect(zedAdapter.displayName).toBe('Zed');
  });

  it('does not detect from the ~/.config/zed directory alone', async () => {
    expect((await zedAdapter.detect(userCtx)).detected).toBe(false);
    expect((await zedAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.config', 'zed'), { recursive: true });
    expect((await zedAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope settings file', async () => {
    const configPath = join(homeDir, '.config', 'zed', 'settings.json');
    mkdirSync(join(homeDir, '.config', 'zed'), { recursive: true });
    writeFileSync(configPath, '{}\n');
    const result = await zedAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });

  it('detects the exact project-scope settings file', async () => {
    const configPath = join(projectRoot, '.zed', 'settings.json');
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(configPath, '{}\n');
    const result = await zedAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });

  it('does not detect from the shared .agents/skills tree alone', async () => {
    mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });
    expect((await zedAdapter.detect(userCtx)).detected).toBe(false);
    expect((await zedAdapter.detect(projectCtx)).detected).toBe(false);
  });
});

describe('buildZedEntry', () => {
  it('maps a stdio entry (playwright) to { command, args } with no type/env keys', () => {
    const entry = buildZedEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry).sort()).toEqual(['args', 'command']);
  });

  it('maps a remote entry (context7) to { url } only', () => {
    const entry = buildZedEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
    expect(entry).not.toHaveProperty('type');
    expect(entry).not.toHaveProperty('headers');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildZedEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeZedSettings', () => {
  it('creates a fresh document under context_servers when no file exists', () => {
    const entry = buildZedEntry(playwright);
    const { content, changed } = mergeZedSettings(null, 'playwright', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ context_servers: { playwright: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves all unrelated settings keys, including nested values', () => {
    const existingText = `${JSON.stringify(
      {
        theme: 'One Dark',
        ui_font_size: 16,
        buffer_font_family: 'Zed Mono',
        languages: { Rust: { tab_size: 2, formatter: 'rustfmt' } },
        context_servers: {
          'user-added': { url: 'https://example.com/mcp' },
        },
        nested: { deep: { keep: [1, 2, 3] } },
      },
      null,
      2,
    )}\n`;
    const entry = buildZedEntry(playwright);
    const { content, changed } = mergeZedSettings(existingText, 'playwright', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('One Dark');
    expect(parsed['ui_font_size']).toBe(16);
    expect(parsed['buffer_font_family']).toBe('Zed Mono');
    expect(parsed['languages']).toEqual({ Rust: { tab_size: 2, formatter: 'rustfmt' } });
    expect(parsed['nested']).toEqual({ deep: { keep: [1, 2, 3] } });
    const servers = parsed['context_servers'] as Record<string, unknown>;
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['playwright']).toEqual(entry);
    // Exact key name, never mcpServers.
    expect(parsed).toHaveProperty('context_servers');
    expect(parsed).not.toHaveProperty('mcpServers');
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildZedEntry(context7);
    const first = mergeZedSettings(null, 'context7', entry);
    const second = mergeZedSettings(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      context_servers: { context7: { url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeZedSettings(existingText, 'context7', buildZedEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { context_servers: Record<string, unknown> };
    expect(parsed.context_servers['context7']).toEqual(buildZedEntry(context7));
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeZedSettings('{ not json', 'context7', buildZedEntry(context7))).toThrow(
      'Existing Zed settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('throws on a non-object context_servers value', () => {
    expect(() =>
      mergeZedSettings('{"context_servers": ["x"]}', 'context7', buildZedEntry(context7)),
    ).toThrow(/context_servers/);
  });
});

describe('removeZedEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        theme: 'keep',
        context_servers: {
          context7: buildZedEntry(context7),
          playwright: buildZedEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeZedEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('keep');
    const servers = parsed['context_servers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildZedEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"context_servers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeZedEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeZedEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project settings.json with no mcpServers key', () => {
    const actions = zedAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.zed', 'settings.json'));
    expect(action.baseHash).toBeNull();
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed).toEqual({
      context_servers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
    expect(parsed).not.toHaveProperty('mcpServers');
    expect(action.redactedDiff).toContain('context_servers.playwright');
    expect(action.content).not.toContain('${');
  });

  it('writes the remote url-only shape for context7', () => {
    const actions = zedAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      context_servers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
  });

  it('uses the user-scope settings path at user scope', () => {
    const actions = zedAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.config', 'zed', 'settings.json'));
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.zed', 'settings.json');
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ context_servers: { context7: buildZedEntry(context7) } }, null, 2)}\n`,
    );
    const actions = zedAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(join(projectRoot, '.zed', 'settings.json'), '{ broken');
    expect(() => zedAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing Zed settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = zedAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('plans against overlay content and chains correctly', () => {
    const configPath = join(projectRoot, '.zed', 'settings.json');
    const first = zedAdapter.planMcpInstall(projectCtx, context7);
    const firstAction = writeFileAction(first);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);

    const second = zedAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second);
    // baseHash hashes the overlay content, not the (absent) disk file.
    expect(secondAction.baseHash).not.toBeNull();
    const parsed = JSON.parse(secondAction.content) as {
      context_servers: Record<string, unknown>;
    };
    expect(Object.keys(parsed.context_servers).sort()).toEqual(['context7', 'playwright']);
    expect(parsed.context_servers['context7']).toEqual(buildZedEntry(context7));
    expect(parsed.context_servers['playwright']).toEqual(buildZedEntry(playwright));

    // A third plan against the chained overlay is unchanged -> warn only.
    const overlay2 = new Map<string, string>([[configPath, secondAction.content]]);
    const third = zedAdapter.planMcpInstall(projectCtx, playwright, overlay2);
    expect(third.some((a) => a.type === 'write-file')).toBe(false);
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = zedAdapter.planSkillInstall(projectCtx, skill, [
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

  it('uses the user-scope skills dir', () => {
    const actions = zedAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(writeFileAction(actions).path).toBe(
      join(homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.agents', 'skills', 'demo-skill');
    expect(zedAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(zedAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Zed skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project settings without warning when unmodified', () => {
    const configPath = join(projectRoot, '.zed', 'settings.json');
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          theme: 'keep-me',
          context_servers: {
            context7: buildZedEntry(context7),
            playwright: buildZedEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = zedAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('keep-me');
    expect(parsed['context_servers']).toEqual({ playwright: buildZedEntry(playwright) });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.zed', 'settings.json'),
      JSON.stringify({ context_servers: { context7: { url: 'https://user-edited.example.com/mcp' } } }),
    );
    const actions = zedAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when settings.json is missing', () => {
    const actions = zedAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.zed', 'settings.json'),
      JSON.stringify({ context_servers: { playwright: buildZedEntry(playwright) } }),
    );
    const actions = zedAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('chains removals through the overlay', () => {
    const configPath = join(projectRoot, '.zed', 'settings.json');
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          context_servers: {
            context7: buildZedEntry(context7),
            playwright: buildZedEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const first = zedAdapter.planRemoveMcp(projectCtx, context7);
    const firstAction = writeFileAction(first);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);
    const second = zedAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second);
    expect(JSON.parse(secondAction.content)).toEqual({ context_servers: {} });
    // baseHash reflects the overlay, not disk.
    expect(secondAction.baseHash).not.toBe(firstAction.baseHash);
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and context_servers keys', async () => {
    const skillsBase = join(projectRoot, '.agents', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.zed', 'settings.json'),
      JSON.stringify({
        context_servers: {
          context7: buildZedEntry(context7),
          playwright: buildZedEntry(playwright),
        },
      }),
    );

    const installed = await zedAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and settings from homeDir', async () => {
    mkdirSync(join(homeDir, '.agents', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.agents', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    mkdirSync(join(homeDir, '.config', 'zed'), { recursive: true });
    writeFileSync(
      join(homeDir, '.config', 'zed', 'settings.json'),
      JSON.stringify({ context_servers: { context7: buildZedEntry(context7) } }),
    );
    const installed = await zedAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await zedAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    writeFileSync(join(projectRoot, '.zed', 'settings.json'), '{ broken');
    expect((await zedAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with a context_servers object', async () => {
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    const configPath = join(projectRoot, '.zed', 'settings.json');
    writeFileSync(
      configPath,
      JSON.stringify({ theme: 'x', context_servers: { context7: buildZedEntry(context7) } }),
    );
    expect(await zedAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid', async () => {
    expect(await zedAdapter.validateConfig(join(projectRoot, '.zed', 'settings.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    const configPath = join(projectRoot, '.zed', 'settings.json');
    writeFileSync(configPath, '{ not json');
    const result = await zedAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object context_servers value and tolerates mcpServers absence', async () => {
    mkdirSync(join(projectRoot, '.zed'), { recursive: true });
    const configPath = join(projectRoot, '.zed', 'settings.json');
    writeFileSync(configPath, JSON.stringify({ context_servers: ['context7'] }));
    const result = await zedAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('context_servers');
  });
});
