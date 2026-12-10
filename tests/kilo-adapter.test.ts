import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry } from '../src/catalog/schema.js';
import {
  buildKiloEntry,
  kiloAdapter,
  mergeKiloJson,
  removeKiloEntry,
} from '../src/adapters/kilo.js';
import type { InstallContext } from '../src/adapters/types.js';
import type { PlanAction } from '../src/planner/plan.js';

const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7') as McpEntry;
const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright') as McpEntry;
const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe') as McpEntry;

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

function mcpServersOf(content: string): Record<string, unknown> {
  const parsed = JSON.parse(content) as { mcp: { servers: Record<string, unknown> } };
  return parsed.mcp.servers;
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-kilo-test-'));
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
    expect(kiloAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.kilo', 'skills'));
    expect(kiloAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.kilo', 'skills'));
  });

  it('defaults mcpConfigPath to kilo.json (project) and .config/kilo/kilo.json (user) when none exists', () => {
    expect(kiloAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, 'kilo.json'));
    expect(kiloAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.config', 'kilo', 'kilo.json'),
    );
  });

  it('prefers an existing root kilo.jsonc over kilo.json', () => {
    writeFileSync(join(projectRoot, 'kilo.json'), '{"mcp":{"servers":{}}}\n');
    writeFileSync(join(projectRoot, 'kilo.jsonc'), '{"mcp":{"servers":{}}}\n');
    expect(kiloAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, 'kilo.jsonc'));
  });

  it('prefers .kilo/kilo.jsonc over root kilo.json', () => {
    mkdirSync(join(projectRoot, '.kilo'), { recursive: true });
    writeFileSync(join(projectRoot, 'kilo.json'), '{"mcp":{"servers":{}}}\n');
    writeFileSync(join(projectRoot, '.kilo', 'kilo.jsonc'), '{"mcp":{"servers":{}}}\n');
    expect(kiloAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.kilo', 'kilo.jsonc'),
    );
  });

  it('uses a seeded .kilo/kilo.json when no jsonc exists', () => {
    mkdirSync(join(projectRoot, '.kilo'), { recursive: true });
    writeFileSync(join(projectRoot, '.kilo', 'kilo.json'), '{"mcp":{"servers":{}}}\n');
    expect(kiloAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.kilo', 'kilo.json'));
  });

  it('resolves the user .jsonc variant when it exists', () => {
    mkdirSync(join(homeDir, '.config', 'kilo'), { recursive: true });
    writeFileSync(join(homeDir, '.config', 'kilo', 'kilo.jsonc'), '{"mcp":{"servers":{}}}\n');
    expect(kiloAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.config', 'kilo', 'kilo.jsonc'),
    );
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await kiloAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the <homeDir>/.kilo config directory alone', async () => {
    mkdirSync(join(homeDir, '.kilo'), { recursive: true });
    expect((await kiloAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact ~/.kilo/skills path', async () => {
    const path = join(homeDir, '.kilo', 'skills');
    mkdirSync(path, { recursive: true });
    const result = await kiloAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });

  it('detects an existing user MCP config file', async () => {
    const path = join(homeDir, '.config', 'kilo', 'kilo.json');
    mkdirSync(join(homeDir, '.config', 'kilo'), { recursive: true });
    writeFileSync(path, '{"mcp":{"servers":{}}}\n');
    const result = await kiloAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });
});

describe('buildKiloEntry', () => {
  it('maps a remote entry (context7) to { type: "remote", url } with no sse/headers keys', () => {
    const entry = buildKiloEntry(context7);
    expect(entry).toEqual({ type: 'remote', url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry).sort()).toEqual(['type', 'url']);
    expect(entry).not.toHaveProperty('sse');
    expect(entry).not.toHaveProperty('headers');
    expect(JSON.stringify(entry)).not.toContain('sse');
  });

  it('maps a stdio entry (playwright) to an argv array without -y', () => {
    const entry = buildKiloEntry(playwright);
    expect(entry).toEqual({ type: 'local', command: ['npx', '@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry).sort()).toEqual(['command', 'type']);
    expect((entry['command'] as string[])[0]).toBe('npx');
    expect(entry['command'] as string[]).not.toContain('-y');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildKiloEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeKiloJson', () => {
  it('creates mcp.servers.<name> when no file exists (null)', () => {
    const entry = buildKiloEntry(context7);
    const { content, changed } = mergeKiloJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcp: { servers: { context7: entry } } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('creates the mcp.servers nesting inside an empty {} document', () => {
    const entry = buildKiloEntry(playwright);
    const { content, changed } = mergeKiloJson('{}', 'playwright', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcp: { servers: { playwright: entry } } });
  });

  it('preserves unrelated top-level keys, other mcp keys, and existing other servers', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcp: {
          otherMcpKey: 'keep',
          servers: {
            playwright: buildKiloEntry(playwright),
            'user-added': { type: 'remote', url: 'https://example.com/mcp' },
          },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildKiloEntry(context7);
    const { content, changed } = mergeKiloJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, any>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    expect(parsed['mcp']['otherMcpKey']).toBe('keep');
    const servers = parsed['mcp']['servers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildKiloEntry(playwright));
    expect(servers['user-added']).toEqual({ type: 'remote', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildKiloEntry(context7);
    const first = mergeKiloJson(null, 'context7', entry);
    const second = mergeKiloJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcp: { servers: { context7: { url: 'https://mcp.context7.com/mcp', type: 'remote' } } },
    });
    const { changed } = mergeKiloJson(existingText, 'context7', buildKiloEntry(context7));
    expect(changed).toBe(false);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeKiloJson('{ not json', 'context7', buildKiloEntry(context7))).toThrow(
      /not valid JSON/,
    );
  });

  it('refuses commented JSONC rather than dropping the comments', () => {
    const jsonc = '{\n  // comment\n  "mcp": { "servers": {} }\n}\n';
    expect(() => mergeKiloJson(jsonc, 'context7', buildKiloEntry(context7))).toThrow(
      /not valid JSON/,
    );
  });
});

describe('removeKiloEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcp: {
          servers: {
            context7: buildKiloEntry(context7),
            playwright: buildKiloEntry(playwright),
          },
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeKiloEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, any>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcp']['servers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildKiloEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcp":{"servers":{"playwright":{"type":"local"}}}}\n';
    const { content, removed } = removeKiloEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeKiloEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes merged content (incl. pre-existing unrelated server) to the resolved path', () => {
    const configPath = join(projectRoot, 'kilo.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          theme: 'keep',
          mcp: { servers: { 'user-added': { type: 'remote', url: 'https://example.com/mcp' } } },
        },
        null,
        2,
      )}\n`,
    );
    const actions = kiloAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(action.baseHash).not.toBeNull();
    const parsed = JSON.parse(action.content) as Record<string, any>;
    expect(parsed['theme']).toBe('keep');
    const servers = parsed['mcp']['servers'] as Record<string, unknown>;
    expect(servers['user-added']).toEqual({ type: 'remote', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(buildKiloEntry(context7));
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
  });

  it('writes a fresh kilo.json for a stdio entry (playwright)', () => {
    const actions = kiloAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions, join(projectRoot, 'kilo.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcp: { servers: { playwright: { type: 'local', command: ['npx', '@playwright/mcp@0.0.86'] } } },
    });
  });

  it('writes to a seeded kilo.jsonc resolved path', () => {
    const configPath = join(projectRoot, 'kilo.jsonc');
    writeFileSync(configPath, '{"mcp":{"servers":{}}}\n');
    const actions = kiloAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(mcpServersOf(action.content)['context7']).toEqual(buildKiloEntry(context7));
  });

  it('warns instead of writing when the entry is already up to date', () => {
    const configPath = join(projectRoot, 'kilo.json');
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcp: { servers: { context7: buildKiloEntry(context7) } } }, null, 2)}\n`,
    );
    const actions = kiloAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('already up to date');
  });

  it('throws when the existing config is invalid JSON', () => {
    writeFileSync(join(projectRoot, 'kilo.json'), '{ broken');
    expect(() => kiloAdapter.planMcpInstall(projectCtx, context7)).toThrow(/not valid JSON/);
  });

  it('returns only a warn action (no write-file) for roadmap entries', () => {
    const actions = kiloAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
    expect(warnMessages(actions)[0]).toContain('stripe');
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry and preserves other servers, without warning when unmodified', () => {
    const configPath = join(projectRoot, 'kilo.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcp: {
            servers: {
              context7: buildKiloEntry(context7),
              playwright: buildKiloEntry(playwright),
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = kiloAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcp: { servers: { playwright: buildKiloEntry(playwright) } },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
    expect(action.redactedDiff).toContain('- mcp.servers.context7');
  });

  it('warns only when the config is missing', () => {
    const actions = kiloAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
  });
});

describe('planSkillInstall / planRemoveSkill', () => {
  it('writes skill files under <skillsDir>/<id> with a null baseHash when new', () => {
    const skill = CATALOG.skills[0]!;
    const actions = kiloAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Skill' },
    ]);
    const action = writeFileAction(
      actions,
      join(projectRoot, '.kilo', 'skills', skill.id, 'SKILL.md'),
    );
    expect(action.baseHash).toBeNull();
    expect(action.content).toBe('# Skill');
  });

  it('plans a delete-dir for an installed skill and warns when absent', () => {
    const dir = join(projectRoot, '.kilo', 'skills', 'alpha');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Alpha');
    expect(kiloAdapter.planRemoveSkill(projectCtx, 'alpha')).toEqual([
      expect.objectContaining({ type: 'delete-dir', path: dir }),
    ]);
    const missing = kiloAdapter.planRemoveSkill(projectCtx, 'nope');
    expect(missing[0]?.type).toBe('warn');
  });
});

describe('overlay chaining', () => {
  it('second plan (playwright) against first plan overlay (context7) contains BOTH servers', () => {
    const firstActions = kiloAdapter.planMcpInstall(projectCtx, context7);
    const first = writeFileAction(firstActions);
    expect(mcpServersOf(first.content)).toEqual({ context7: buildKiloEntry(context7) });

    const overlay = new Map<string, string>([[first.path, first.content]]);
    const secondActions = kiloAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const second = writeFileAction(secondActions, first.path);
    const servers = mcpServersOf(second.content);
    expect(Object.keys(servers).sort()).toEqual(['context7', 'playwright']);
    expect(servers['context7']).toEqual(buildKiloEntry(context7));
    expect(servers['playwright']).toEqual(buildKiloEntry(playwright));
  });
});

describe('readInstalled', () => {
  it('lists seeded skills with SKILL.md and mcp.servers keys', async () => {
    const skillsBase = join(projectRoot, '.kilo', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    writeFileSync(
      join(projectRoot, 'kilo.json'),
      JSON.stringify({
        mcp: { servers: { context7: buildKiloEntry(context7), playwright: buildKiloEntry(playwright) } },
      }),
    );

    const installed = await kiloAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state when nothing is installed', async () => {
    expect(await kiloAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
  });

  it('reports empty mcpServers when the config is unparseable', async () => {
    writeFileSync(join(projectRoot, 'kilo.json'), '{ broken');
    expect(await kiloAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
  });
});

describe('validateConfig', () => {
  it('accepts an absent file and a valid mcp.servers document', async () => {
    expect(await kiloAdapter.validateConfig(join(projectRoot, 'kilo.json'))).toEqual({
      valid: true,
      errors: [],
    });
    const path = join(projectRoot, 'valid.json');
    writeFileSync(path, JSON.stringify({ mcp: { servers: {} } }));
    expect(await kiloAdapter.validateConfig(path)).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON and a non-object mcp.servers', async () => {
    const bad = join(projectRoot, 'bad.json');
    writeFileSync(bad, '{ broken');
    expect((await kiloAdapter.validateConfig(bad)).valid).toBe(false);
    const wrong = join(projectRoot, 'wrong.json');
    writeFileSync(wrong, JSON.stringify({ mcp: { servers: [] } }));
    const result = await kiloAdapter.validateConfig(wrong);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcp.servers');
  });
});
