import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildCodexSection,
  codexAdapter,
  removeSection,
  upsertSection,
} from '../src/adapters/codex.js';
import type { InstallContext } from '../src/adapters/types.js';
import type { PlanAction } from '../src/planner/plan.js';

function makeMcp(overrides: Partial<McpEntry> = {}): McpEntry {
  return {
    id: 'example-remote',
    name: 'Example Remote',
    description: 'Example remote MCP',
    categories: [],
    tags: [],
    author: 'Example',
    provenance: 'community',
    install: { kind: 'remote', url: 'https://example.com/mcp', transport: 'http' },
    auth: { method: 'oauth', envVarNames: [], guidance: 'Sign in with OAuth.' },
    verifiedAt: '2026-01-01',
    license: null,
    licenseVerified: false,
    requiresBinaries: [],
    dependencies: [],
    ...overrides,
  };
}

const stdioMcp: McpEntry = makeMcp({
  id: 'playwright',
  name: 'Playwright',
  install: {
    kind: 'stdio',
    command: 'npx',
    args: ['@playwright/mcp@0.0.86'],
    packageName: '@playwright/mcp',
  },
  auth: { method: 'none', envVarNames: [], guidance: '' },
});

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

function writeFileAction(actions: PlanAction[], path?: string): Extract<PlanAction, { type: 'write-file' }> {
  const found = actions.find(
    (a): a is Extract<PlanAction, { type: 'write-file' }> =>
      a.type === 'write-file' && (path === undefined || a.path === path),
  );
  if (!found) throw new Error(`Expected a write-file action, got: ${JSON.stringify(actions)}`);
  return found;
}

function warnMessages(actions: PlanAction[]): string[] {
  return actions.filter((a): a is Extract<PlanAction, { type: 'warn' }> => a.type === 'warn').map((a) => a.message);
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-codex-test-'));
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
    expect(codexAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.agents', 'skills'));
    expect(codexAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.agents', 'skills'));
    expect(codexAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.codex', 'config.toml'));
    expect(codexAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.codex', 'config.toml'));
  });

  it('detects only when ~/.codex/config.toml exists, not from ~/.codex alone', async () => {
    expect((await codexAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    expect((await codexAdapter.detect(userCtx)).detected).toBe(false);
    const configPath = join(homeDir, '.codex', 'config.toml');
    writeFileSync(configPath, '');
    const result = await codexAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('planSkillInstall', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = codexAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
  });

  it('hashes the existing file as baseHash', async () => {
    const { sha256Text } = await import('../src/planner/plan.js');
    const dir = join(homeDir, '.agents', 'skills', 'demo-skill');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), 'old content');
    const actions = codexAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: 'new content' },
    ]);
    expect(writeFileAction(actions).baseHash).toBe(sha256Text('old content'));
  });
});

describe('planMcpInstall (remote)', () => {
  it('appends a fresh remote section with url + oauth and no ${} or secrets', () => {
    const actions = codexAdapter.planMcpInstall(userCtx, makeMcp());
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.codex', 'config.toml'));
    expect(action.baseHash).toBeNull();
    expect(action.content).toContain('# hackkit:managed example-remote');
    expect(action.content).toContain('[mcp_servers.example-remote]');
    expect(action.content).toContain('url = "https://example.com/mcp"');
    expect(action.content).toContain('auth = "oauth"');
    expect(action.content).not.toContain('${');
    expect(action.content).not.toContain('client_secret');
    expect(warnMessages(actions)).toEqual([]);
  });

  it('parses to the expected structure with smol-toml', () => {
    const actions = codexAdapter.planMcpInstall(userCtx, makeMcp());
    const parsed = parse(writeFileAction(actions).content) as unknown as Record<string, unknown>;
    expect(parsed).toEqual({
      mcp_servers: {
        'example-remote': { url: 'https://example.com/mcp', auth: 'oauth' },
      },
    });
  });

  it('warns that project-scope configs only load in trusted projects', () => {
    const actions = codexAdapter.planMcpInstall(projectCtx, makeMcp());
    expect(writeFileAction(actions).path).toBe(join(projectRoot, '.codex', 'config.toml'));
    expect(warnMessages(actions).some((m) => m.includes('trusted'))).toBe(true);
  });

  it('warns (but still installs) non-oauth remote auth', () => {
    const actions = codexAdapter.planMcpInstall(
      userCtx,
      makeMcp({ auth: { method: 'api-key', envVarNames: ['EXAMPLE_API_KEY'], guidance: 'Set key.' } }),
    );
    const content = writeFileAction(actions).content;
    expect(content).toContain('url = "https://example.com/mcp"');
    expect(content).not.toContain('auth = ');
    expect(content).not.toContain('EXAMPLE_API_KEY');
    expect(warnMessages(actions).some((m) => m.includes('"api-key"'))).toBe(true);
  });
});

describe('planMcpInstall (stdio)', () => {
  it('emits command = "npx" and exact args', () => {
    const actions = codexAdapter.planMcpInstall(userCtx, stdioMcp);
    const content = writeFileAction(actions).content;
    expect(content).toContain('[mcp_servers.playwright]');
    expect(content).toContain('command = "npx"');
    expect(content).toContain('args = ["@playwright/mcp@0.0.86"]');

    const parsed = parse(content) as unknown as Record<string, unknown>;
    const servers = parsed['mcp_servers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual({
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
  });

  it('buildCodexSection renders the exact managed section', () => {
    expect(buildCodexSection('playwright', stdioMcp)).toBe(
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
    'model = "gpt-5-codex"',
    '',
    '[profiles.dev]',
    'approval_policy = "never"',
    '',
  ].join('\n');
  const unrelatedSuffix = [
    '[other]',
    'key = "value"',
    '',
  ].join('\n');

  it('preserves comments and unrelated sections byte-exact around a replaced managed section', () => {
    const oldSection = buildCodexSection('example-remote', makeMcp());
    const text = unrelatedPrefix + oldSection + '\n' + unrelatedSuffix;
    const updated = makeMcp({
      install: { kind: 'remote', url: 'https://example.com/mcp-v2', transport: 'http' },
    });
    const section = buildCodexSection(updated.id, updated);
    const result = upsertSection(text, 'example-remote', section);

    expect(result.action).toBe('replaced');
    expect(result.content.startsWith(unrelatedPrefix)).toBe(true);
    expect(result.content.endsWith(unrelatedSuffix)).toBe(true);
    expect(result.content).not.toContain('https://example.com/mcp"');
    expect(result.content).toContain('https://example.com/mcp-v2');

    const parsed = parse(result.content) as unknown as Record<string, unknown>;
    expect(parsed['model']).toBe('gpt-5-codex');
    expect((parsed['mcp_servers'] as Record<string, unknown>)['example-remote']).toEqual({
      url: 'https://example.com/mcp-v2',
      auth: 'oauth',
    });
  });

  it('re-upserting an identical managed section is unchanged', () => {
    const section = buildCodexSection('playwright', stdioMcp);
    const first = upsertSection(unrelatedPrefix, 'playwright', section);
    expect(first.action).toBe('added');
    const second = upsertSection(first.content, 'playwright', section);
    expect(second.action).toBe('unchanged');
    expect(second.content).toBe(first.content);
  });

  it('replaces only the target span when other managed servers exist', () => {
    const a = buildCodexSection('example-remote', makeMcp());
    const b = buildCodexSection('playwright', stdioMcp);
    const text = a + '\n' + b;
    const changedB = buildCodexSection(
      'playwright',
      makeMcp({
        ...stdioMcp,
        install: {
          kind: 'stdio',
          command: 'npx',
          args: ['@playwright/mcp@0.0.86', '--headless'],
          packageName: '@playwright/mcp',
        },
      }),
    );
    const result = upsertSection(text, 'playwright', changedB);
    expect(result.action).toBe('replaced');
    expect(result.content.startsWith(a)).toBe(true);
    expect(result.content).toContain('--headless');
  });

  it('appends to an existing file with a separating blank line', () => {
    const section = buildCodexSection('playwright', stdioMcp);
    const result = upsertSection('model = "x"\n', 'playwright', section);
    expect(result.action).toBe('added');
    expect(result.content).toBe('model = "x"\n\n' + section);
  });

  it('removal leaves other sections untouched', () => {
    const section = buildCodexSection('playwright', stdioMcp);
    const text = unrelatedPrefix + section + '\n' + unrelatedSuffix;
    const result = removeSection(text, 'playwright');
    expect(result.removed).toBe(true);
    expect(result.hadManagedComment).toBe(true);
    expect(result.content).toBe(unrelatedPrefix + '\n' + unrelatedSuffix);
    expect(result.content).not.toContain('playwright');
  });

  it('removing an absent server is a no-op', () => {
    const result = removeSection(unrelatedPrefix, 'playwright');
    expect(result).toEqual({ content: unrelatedPrefix, removed: false, hadManagedComment: false });
  });
});

describe('planRemoveMcp', () => {
  it('removes a managed section and leaves others intact', () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    const other = buildCodexSection('playwright', stdioMcp);
    const existing = buildCodexSection('example-remote', makeMcp()) + '\n' + other;
    writeFileSync(configPath, existing);

    const actions = codexAdapter.planRemoveMcp(userCtx, makeMcp());
    const action = writeFileAction(actions, configPath);
    expect(action.content).toBe('\n' + other);
    expect(action.content).not.toContain('example-remote');
    expect(warnMessages(actions)).toEqual([]);
    // baseHash must let the planner detect staleness.
    expect(action.baseHash).not.toBeNull();
    expect(readFileSync(configPath, 'utf8')).toBe(existing);
  });

  it('removing the first managed section preserves the next section managed comment', () => {
    const first = buildCodexSection('example-remote', makeMcp());
    const second = buildCodexSection('playwright', stdioMcp);
    const existing = first + '\n' + second;
    const result = removeSection(existing, 'example-remote');
    expect(result.removed).toBe(true);
    expect(result.hadManagedComment).toBe(true);
    expect(result.content).toBe('\n' + second);
    expect(result.content).toContain('# hackkit:managed playwright');
  });

  it('removing a non-managed section after a managed one keeps both neighbors', () => {
    const managed = buildCodexSection('playwright', stdioMcp);
    const user = '[mcp_servers.example-remote]\nurl = "https://example.com/mcp"\n';
    const existing = managed + '\n' + user;
    const result = removeSection(existing, 'example-remote');
    expect(result.removed).toBe(true);
    expect(result.hadManagedComment).toBe(false);
    expect(result.content).toBe(managed + '\n');
  });

  it('warns when the existing entry is not hackkit-managed', () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(
      configPath,
      '[mcp_servers.example-remote]\nurl = "https://example.com/mcp"\n',
    );
    const actions = codexAdapter.planRemoveMcp(userCtx, makeMcp());
    const action = writeFileAction(actions, configPath);
    expect(action.content).toBe('');
    expect(warnMessages(actions)).toContain(
      'entry not marked hackkit-managed; may be user-defined',
    );
  });

  it('returns no actions when the server is absent', () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(configPath, '[other]\nkey = "value"\n');
    expect(codexAdapter.planRemoveMcp(userCtx, makeMcp())).toEqual([]);
  });
});

describe('invalid config handling', () => {
  const invalidToml = '[mcp_servers.broken\nurl = "https://example.com"\n';

  it('throws when installing into an invalid TOML config', () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(configPath, invalidToml);
    expect(() => codexAdapter.planMcpInstall(userCtx, makeMcp())).toThrow(/not valid TOML/);
  });

  it('throws when removing from an invalid TOML config', () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(configPath, invalidToml);
    expect(() => codexAdapter.planRemoveMcp(userCtx, makeMcp())).toThrow(/not valid TOML/);
    expect(() => upsertSection(invalidToml, 'playwright', buildCodexSection('playwright', stdioMcp))).toThrow(
      /not valid TOML/,
    );
  });

  it('throws on server names outside [A-Za-z0-9_-]+', () => {
    expect(() => codexAdapter.planMcpInstall(userCtx, makeMcp({ id: 'bad name!' }))).toThrow(
      /Invalid Codex MCP server name/,
    );
    expect(() => codexAdapter.planRemoveMcp(userCtx, makeMcp({ id: 'bad.name' }))).toThrow(
      /Invalid Codex MCP server name/,
    );
    expect(() => buildCodexSection('no spaces', stdioMcp)).toThrow(/Invalid Codex MCP server name/);
  });
});

describe('readInstalled and validateConfig', () => {
  it('reads skill dirs with SKILL.md and mcp_servers keys', async () => {
    const skillsBase = join(homeDir, '.agents', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(
      configPath,
      buildCodexSection('playwright', stdioMcp) +
        '\n[mcp_servers.example-remote]\nurl = "https://example.com/mcp"\n',
    );

    const installed = await codexAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['example-remote', 'playwright']);
  });

  it('reports empty state for an unparseable config', async () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(configPath, '[mcp_servers.broken\n');
    const installed = await codexAdapter.readInstalled(userCtx);
    expect(installed.mcpServers).toEqual([]);
  });

  it('validateConfig reports parse errors and missing files', async () => {
    const configPath = join(homeDir, '.codex', 'config.toml');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(configPath, '[mcp_servers.ok]\nurl = "https://example.com"\n');
    expect(await codexAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });

    writeFileSync(configPath, '[mcp_servers.broken\n');
    const bad = await codexAdapter.validateConfig(configPath);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);

    const missing = await codexAdapter.validateConfig(join(homeDir, '.codex', 'nope.toml'));
    expect(missing.valid).toBe(false);
    expect(missing.errors[0]).toContain('not found');
  });
});

describe('roadmap MCP entries', () => {
  it('warns instead of writing config', () => {
    const roadmap = makeMcp({
      id: 'future-server',
      install: { kind: 'roadmap', reason: 'Codex support not verified yet.' },
    });
    const actions = codexAdapter.planMcpInstall(userCtx, roadmap);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
    expect(warnMessages(actions)[0]).toContain('Codex support not verified yet.');
  });

  it('buildCodexSection throws for roadmap entries', () => {
    const roadmap = makeMcp({
      id: 'future-server',
      install: { kind: 'roadmap', reason: 'Later.' },
    });
    expect(() => buildCodexSection('future-server', roadmap)).toThrow(/roadmap-only/);
  });
});

describe('planRemoveSkill', () => {
  it('deletes the skill dir when it exists', () => {
    const dir = join(homeDir, '.agents', 'skills', 'demo-skill');
    mkdirSync(dir, { recursive: true });
    expect(codexAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Codex skills directory',
      },
    ]);
  });

  it('returns nothing when the skill dir is absent', () => {
    expect(codexAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([]);
  });
});
