import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  assertValidGrokMcpServerName,
  buildGrokSection,
  grokAdapter,
  grokServerName,
  removeGrokSection,
  upsertGrokSection,
  type RemoveSectionResult,
  type UpsertSectionResult,
} from '../src/adapters/grok.js';
import type { InstallContext } from '../src/adapters/types.js';
import { sha256Text, type PlanAction } from '../src/planner/plan.js';

const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7') as McpEntry;
const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright') as McpEntry;
const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe') as McpEntry;
const skill = CATALOG.skills.find((s) => s.id === 'frontend-design') as SkillEntry;

function remoteWith(url: string): McpEntry {
  return { ...context7, install: { kind: 'remote', url, transport: 'http' } };
}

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
  const parsed = parse(content) as unknown as Record<string, unknown>;
  return parsed['mcp_servers'] as Record<string, unknown>;
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-grok-test-'));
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
    expect(grokAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.grok', 'skills'));
    expect(grokAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.grok', 'skills'));
    expect(grokAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.grok', 'config.toml'));
    expect(grokAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.grok', 'config.toml'));
  });

  it('does not detect from the ~/.grok directory alone', async () => {
    expect((await grokAdapter.detect(userCtx)).detected).toBe(false);
    expect((await grokAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    expect((await grokAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.grok', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await grokAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects the exact project-scope MCP config file', async () => {
    const configPath = join(projectRoot, '.grok', 'config.toml');
    mkdirSync(join(projectRoot, '.grok'), { recursive: true });
    writeFileSync(configPath, '');
    const result = await grokAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('planSkillInstall', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = grokAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(homeDir, '.grok', 'skills', 'frontend-design', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    const second = writeFileAction(actions, join(homeDir, '.grok', 'skills', 'frontend-design', 'scripts', 'run.txt'));
    expect(second.baseHash).toBeNull();
  });

  it('hashes the existing file as baseHash', () => {
    const dir = join(homeDir, '.grok', 'skills', 'frontend-design');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), 'old content');
    const actions = grokAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: 'new content' },
    ]);
    expect(writeFileAction(actions).baseHash).toBe(sha256Text('old content'));
  });
});

describe('planMcpInstall (remote)', () => {
  it('appends a fresh remote section with url only and no ${} or secret keys', () => {
    const actions = grokAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.grok', 'config.toml'));
    expect(action.baseHash).toBeNull();
    const content = action.content;
    expect(content).toContain('# hackkit:managed context7');
    expect(content).toContain('[mcp_servers.context7]');
    expect(content).toContain('url = "https://mcp.context7.com/mcp"');
    expect(content).not.toContain('${');
    expect(content).not.toContain('bearer_token_env_var');
    // No extra keys beyond url: no type/transport/env/headers/command/args.
    expect(content).not.toMatch(/^(type|transport|env|headers|command|args)\s*=/m);
    expect(Object.keys(mcpServersOf(content)['context7'] as Record<string, unknown>)).toEqual(['url']);
    expect(warnMessages(actions)).toEqual([]);
  });

  it('parses to the expected structure with smol-toml', () => {
    const actions = grokAdapter.planMcpInstall(userCtx, context7);
    const parsed = parse(writeFileAction(actions).content) as unknown as Record<string, unknown>;
    expect(parsed).toEqual({
      mcp_servers: {
        context7: { url: 'https://mcp.context7.com/mcp' },
      },
    });
  });

  it('writes to the project-scope config path', () => {
    const actions = grokAdapter.planMcpInstall(projectCtx, context7);
    expect(writeFileAction(actions).path).toBe(join(projectRoot, '.grok', 'config.toml'));
  });
});

describe('planMcpInstall (stdio)', () => {
  it('emits command = "npx" and exact args', () => {
    const actions = grokAdapter.planMcpInstall(userCtx, playwright);
    const content = writeFileAction(actions).content;
    expect(content).toContain('[mcp_servers.playwright]');
    expect(content).toContain('command = "npx"');
    expect(content).toContain('args = ["@playwright/mcp@0.0.86"]');
    expect(content).not.toContain('${');

    expect(mcpServersOf(content)['playwright']).toEqual({
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
  });

  it('buildGrokSection renders the exact managed section', () => {
    expect(buildGrokSection('playwright', playwright)).toBe(
      '# hackkit:managed playwright\n' +
        '[mcp_servers.playwright]\n' +
        'command = "npx"\n' +
        'args = ["@playwright/mcp@0.0.86"]\n',
    );
  });
});

describe('surgical TOML edits', () => {
  const unrelatedPrefix = [
    '# user config',
    'model = "grok-4"',
    '',
    '[profiles.dev]',
    'approval_policy = "never"',
    '',
  ].join('\n');
  const unrelatedSuffix = ['[other]', 'key = "value"', ''].join('\n');

  it('preserves comments and unrelated sections byte-exact around a replaced managed section', () => {
    const oldSection = buildGrokSection('context7', context7);
    const text = unrelatedPrefix + oldSection + '\n' + unrelatedSuffix;
    const updated = remoteWith('https://mcp.context7.com/mcp-v2');
    const result: UpsertSectionResult = upsertGrokSection(
      text,
      'context7',
      buildGrokSection(updated.id, updated),
    );

    expect(result.action).toBe('replaced');
    expect(result.content.startsWith(unrelatedPrefix)).toBe(true);
    expect(result.content.endsWith(unrelatedSuffix)).toBe(true);
    expect(result.content).not.toContain('https://mcp.context7.com/mcp"');
    expect(result.content).toContain('https://mcp.context7.com/mcp-v2');

    const parsed = parse(result.content) as unknown as Record<string, unknown>;
    expect(parsed['model']).toBe('grok-4');
    expect((parsed['mcp_servers'] as Record<string, unknown>)['context7']).toEqual({
      url: 'https://mcp.context7.com/mcp-v2',
    });
  });

  it('re-upserting an identical managed section is unchanged', () => {
    const section = buildGrokSection('playwright', playwright);
    const first = upsertGrokSection(unrelatedPrefix, 'playwright', section);
    expect(first.action).toBe('added');
    const second = upsertGrokSection(first.content, 'playwright', section);
    expect(second.action).toBe('unchanged');
    expect(second.content).toBe(first.content);
  });

  it('replaces only the target span when other managed servers exist', () => {
    const a = buildGrokSection('context7', context7);
    const b = buildGrokSection('playwright', playwright);
    const text = a + '\n' + b;
    const changedB = buildGrokSection('playwright', {
      ...playwright,
      install: {
        kind: 'stdio',
        command: 'npx',
        args: ['@playwright/mcp@0.0.86', '--headless'],
        packageName: '@playwright/mcp',
      },
    });
    const result = upsertGrokSection(text, 'playwright', changedB);
    expect(result.action).toBe('replaced');
    expect(result.content.startsWith(a)).toBe(true);
    expect(result.content).toContain('--headless');
  });

  it('appends to an existing file with a separating blank line', () => {
    const section = buildGrokSection('playwright', playwright);
    const result = upsertGrokSection('model = "x"\n', 'playwright', section);
    expect(result.action).toBe('added');
    expect(result.content).toBe('model = "x"\n\n' + section);
  });

  it('removal leaves other sections untouched', () => {
    const section = buildGrokSection('playwright', playwright);
    const text = unrelatedPrefix + section + '\n' + unrelatedSuffix;
    const result: RemoveSectionResult = removeGrokSection(text, 'playwright');
    expect(result.removed).toBe(true);
    expect(result.hadManagedComment).toBe(true);
    expect(result.content).toBe(unrelatedPrefix + '\n' + unrelatedSuffix);
    expect(result.content).not.toContain('playwright');
  });

  it('removing the last remaining managed section leaves an empty file', () => {
    const result = removeGrokSection(buildGrokSection('playwright', playwright), 'playwright');
    expect(result.removed).toBe(true);
    expect(result.content).toBe('');
  });

  it('removing an absent server is a no-op', () => {
    const result = removeGrokSection(unrelatedPrefix, 'playwright');
    expect(result).toEqual({ content: unrelatedPrefix, removed: false, hadManagedComment: false });
  });
});

describe('planRemoveMcp', () => {
  it('removes a managed section and leaves others intact', () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    const other = buildGrokSection('playwright', playwright);
    const existing = buildGrokSection('context7', context7) + '\n' + other;
    writeFileSync(configPath, existing);

    const actions = grokAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(action.content).toBe('\n' + other);
    expect(action.content).not.toContain('context7');
    expect(warnMessages(actions)).toEqual([]);
    // baseHash must let the planner detect staleness.
    expect(action.baseHash).not.toBeNull();
    expect(readFileSync(configPath, 'utf8')).toBe(existing);
  });

  it('removing the first managed section preserves the next managed comment', () => {
    const first = buildGrokSection('context7', context7);
    const second = buildGrokSection('playwright', playwright);
    const existing = first + '\n' + second;
    const result = removeGrokSection(existing, 'context7');
    expect(result.removed).toBe(true);
    expect(result.hadManagedComment).toBe(true);
    expect(result.content).toBe('\n' + second);
    expect(result.content).toContain('# hackkit:managed playwright');
  });

  it('removing a non-managed section after a managed one keeps both neighbors', () => {
    const managed = buildGrokSection('playwright', playwright);
    const user = '[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n';
    const existing = managed + '\n' + user;
    const result = removeGrokSection(existing, 'context7');
    expect(result.removed).toBe(true);
    expect(result.hadManagedComment).toBe(false);
    expect(result.content).toBe(managed + '\n');
  });

  it('warns when the existing entry is not hackkit-managed', () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(configPath, '[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n');
    const actions = grokAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(action.content).toBe('');
    expect(warnMessages(actions)).toContain('entry not marked hackkit-managed; may be user-defined');
  });

  it('returns no actions when the server is absent', () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(configPath, '[other]\nkey = "value"\n');
    expect(grokAdapter.planRemoveMcp(userCtx, context7)).toEqual([]);
  });
});

describe('invalid config handling', () => {
  const invalidToml = '[mcp_servers.broken\nurl = "https://example.com"\n';

  it('throws when installing into an invalid TOML config', () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(configPath, invalidToml);
    expect(() => grokAdapter.planMcpInstall(userCtx, context7)).toThrow(/not valid TOML/);
  });

  it('throws when removing from an invalid TOML config', () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(configPath, invalidToml);
    expect(() => grokAdapter.planRemoveMcp(userCtx, context7)).toThrow(/not valid TOML/);
    expect(() =>
      upsertGrokSection(invalidToml, 'playwright', buildGrokSection('playwright', playwright)),
    ).toThrow(/not valid TOML/);
  });

  it('throws on server names outside [A-Za-z0-9_-]+', () => {
    expect(() => grokAdapter.planMcpInstall(userCtx, { ...context7, id: 'bad name!' })).toThrow(
      /Invalid Grok MCP server name/,
    );
    expect(() => grokAdapter.planRemoveMcp(userCtx, { ...context7, id: 'bad.name' })).toThrow(
      /Invalid Grok MCP server name/,
    );
    expect(() => buildGrokSection('no spaces', playwright)).toThrow(/Invalid Grok MCP server name/);
    expect(() => assertValidGrokMcpServerName('bad/name')).toThrow(/Invalid Grok MCP server name/);
    expect(() => assertValidGrokMcpServerName('ok_name-1')).not.toThrow();
    expect(grokServerName(context7)).toBe('context7');
  });
});

describe('readInstalled and validateConfig', () => {
  it('reads skill dirs with SKILL.md and mcp_servers keys', async () => {
    const skillsBase = join(homeDir, '.grok', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(
      configPath,
      buildGrokSection('playwright', playwright) +
        '\n[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n',
    );

    const installed = await grokAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state for an unparseable config', async () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(configPath, '[mcp_servers.broken\n');
    const installed = await grokAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual([]);
    expect(installed.mcpServers).toEqual([]);
  });

  it('validateConfig reports parse errors and missing files', async () => {
    const configPath = join(homeDir, '.grok', 'config.toml');
    mkdirSync(join(homeDir, '.grok'), { recursive: true });
    writeFileSync(configPath, '[mcp_servers.ok]\nurl = "https://example.com"\n');
    expect(await grokAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });

    writeFileSync(configPath, '[mcp_servers.broken\n');
    const bad = await grokAdapter.validateConfig(configPath);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);

    const missing = await grokAdapter.validateConfig(join(homeDir, '.grok', 'nope.toml'));
    expect(missing.valid).toBe(false);
    expect(missing.errors[0]).toContain('not found');
  });
});

describe('roadmap MCP entries', () => {
  it('warns instead of writing config', () => {
    const actions = grokAdapter.planMcpInstall(userCtx, stripe);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
    expect(warnMessages(actions)[0]).toContain('not yet installable for Grok');
    expect(warnMessages(actions)[0]).toContain(stripe.id);
    expect(existsSync(join(homeDir, '.grok', 'config.toml'))).toBe(false);
  });

  it('buildGrokSection throws for roadmap entries', () => {
    expect(() => buildGrokSection('stripe', stripe)).toThrow(/roadmap-only/);
  });
});

describe('planRemoveSkill', () => {
  it('deletes the skill dir when it exists', () => {
    const dir = join(homeDir, '.grok', 'skills', 'frontend-design');
    mkdirSync(dir, { recursive: true });
    expect(grokAdapter.planRemoveSkill(userCtx, 'frontend-design')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "frontend-design" from Grok skills directory',
      },
    ]);
  });

  it('returns nothing when the skill dir is absent', () => {
    expect(grokAdapter.planRemoveSkill(userCtx, 'frontend-design')).toEqual([]);
  });
});
