import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildClineEntry,
  clineAdapter,
  mergeClineMcpJson,
  removeClineMcpEntry,
} from '../src/adapters/cline.js';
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

function userMcpPath(home: string): string {
  return join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json');
}

function seedUserMcpSettings(home: string, doc: unknown): string {
  const path = userMcpPath(home);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  return path;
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

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-cline-test-'));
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

describe('identity, paths and detection', () => {
  it('has id "cline" and displayName "Cline"', () => {
    expect(clineAdapter.id).toBe('cline');
    expect(clineAdapter.displayName).toBe('Cline');
  });

  it('maps skillsDir for both scopes', () => {
    expect(clineAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.cline', 'skills'));
    expect(clineAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.cline', 'skills'));
  });

  it('gives the user-scope MCP path and null for project scope', () => {
    expect(clineAdapter.mcpConfigPath(userCtx)).toBe(userMcpPath(homeDir));
    expect(clineAdapter.mcpConfigPath(projectCtx)).toBeNull();
  });

  it('does not detect from the ~/.cline directory alone', async () => {
    expect((await clineAdapter.detect(userCtx)).detected).toBe(false);
    expect((await clineAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.cline'), { recursive: true });
    expect((await clineAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope MCP settings file', async () => {
    const configPath = userMcpPath(homeDir);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, '{}\n');
    const result = await clineAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });

  it('detects the exact project-scope skills directory', async () => {
    const skillsDir = join(projectRoot, '.cline', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await clineAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });
});

describe('buildClineEntry', () => {
  it('maps a stdio entry to the exact nested transport shape', () => {
    const entry = buildClineEntry(playwright);
    expect(entry).toEqual({
      transport: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] },
    });
    const transport = entry['transport'] as Record<string, unknown>;
    expect(transport['type']).toBe('stdio');
    expect(transport['command']).toBe('npx');
    expect(transport['args']).toEqual(['@playwright/mcp@0.0.86']);
    // No flat top-level command/args, no forbidden keys.
    expect(entry).not.toHaveProperty('command');
    expect(entry).not.toHaveProperty('args');
    expect(entry).not.toHaveProperty('type');
    expect(Object.keys(entry)).toEqual(['transport']);
    for (const forbidden of ['disabled', 'autoApprove', 'env', 'headers', 'oauth']) {
      expect(entry).not.toHaveProperty(forbidden);
      expect(transport).not.toHaveProperty(forbidden);
    }
  });

  it('maps a remote entry to nested streamableHttp with an explicit type', () => {
    const entry = buildClineEntry(context7);
    expect(entry).toEqual({
      transport: { type: 'streamableHttp', url: 'https://mcp.context7.com/mcp' },
    });
    const transport = entry['transport'] as Record<string, unknown>;
    expect(transport['type']).toBe('streamableHttp');
    expect(transport['url']).toBe('https://mcp.context7.com/mcp');
    expect(entry).not.toHaveProperty('url');
    expect(entry).not.toHaveProperty('type');
    // NEVER emit legacy sse (case-sensitive substring, per spec) and no env placeholders.
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('sse');
    expect(serialized).not.toContain('${env:');
    expect(serialized).not.toContain('${');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildClineEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeClineMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildClineEntry(context7);
    const { content, changed } = mergeClineMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated servers untouched, incl. one carrying oauth state', () => {
    const oauthServer = {
      transport: { type: 'streamableHttp', url: 'https://example.com/mcp' },
      oauth: { accessToken: 'tok', expiresAt: 123 },
    };
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildClineEntry(playwright),
          'oauth-server': oauthServer,
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildClineEntry(context7);
    const { content, changed } = mergeClineMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildClineEntry(playwright));
    expect(servers['oauth-server']).toEqual(oauthServer);
    expect(servers['context7']).toEqual(entry);
    // Our entries never contain oauth.
    expect(servers['context7']).not.toHaveProperty('oauth');
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildClineEntry(context7);
    const first = mergeClineMcpJson(null, 'context7', entry);
    const second = mergeClineMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: {
        context7: { transport: { type: 'sse', url: 'https://old.example.com/mcp' } },
      },
    });
    const { content, changed } = mergeClineMcpJson(existingText, 'context7', buildClineEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildClineEntry(context7));
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeClineMcpJson('{ not json', 'context7', buildClineEntry(context7)),
    ).toThrow('Existing cline_mcp_settings.json is not valid JSON; refusing to plan an overwrite');
  });
});

describe('removeClineMcpEntry', () => {
  it('removes only the target entry and preserves everything else incl. oauth state', () => {
    const oauthServer = {
      transport: { type: 'streamableHttp', url: 'https://example.com/mcp' },
      oauth: { accessToken: 'tok' },
    };
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildClineEntry(context7),
          'oauth-server': oauthServer,
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeClineMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['oauth-server']);
    expect(servers['oauth-server']).toEqual(oauthServer);
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"transport":{"type":"stdio"}}}}\n';
    const { content, removed } = removeClineMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeClineMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope (warn-only)', () => {
  it('plans zero writes and warns that Cline has no project MCP file', () => {
    const actions = clineAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'Cline has no project-scoped MCP file; use user scope',
    );
    expect(clineAdapter.mcpConfigPath(projectCtx)).toBeNull();
    // Nothing was written into the project tree.
    expect(existsSync(join(projectRoot, '.cline'))).toBe(false);
    expect(existsSync(join(projectRoot, 'cline_mcp_settings.json'))).toBe(false);
  });

  it('also warns for stdio and roadmap entries at project scope with zero writes', () => {
    for (const mcp of [playwright, stripe]) {
      const actions = clineAdapter.planMcpInstall(projectCtx, mcp);
      expect(actions.some((a) => a.type === 'write-file')).toBe(false);
      expect(actions.some((a) => a.type === 'run-command')).toBe(false);
      expect(warnMessages(actions)[0]).toContain('no project-scoped MCP file');
    }
  });
});

describe('planMcpInstall user scope', () => {
  it('writes a fresh settings file at the exact default path for a remote entry', () => {
    const actions = clineAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions, userMcpPath(homeDir));
    expect(action.path).toBe(
      join(homeDir, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    );
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        context7: {
          transport: { type: 'streamableHttp', url: 'https://mcp.context7.com/mcp' },
        },
      },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('streamableHttp');
    expect(action.content).not.toContain('${');
  });

  it('writes the nested stdio shape for playwright', () => {
    const actions = clineAdapter.planMcpInstall(userCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: {
          transport: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] },
        },
      },
    });
  });

  it('preserves an unrelated server with oauth state in the on-disk file', () => {
    const oauthServer = {
      transport: { type: 'streamableHttp', url: 'https://example.com/mcp' },
      oauth: { accessToken: 'tok' },
    };
    seedUserMcpSettings(homeDir, { mcpServers: { 'oauth-server': oauthServer } });
    const actions = clineAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    const parsed = JSON.parse(action.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['oauth-server']).toEqual(oauthServer);
    expect(parsed.mcpServers['context7']).toEqual(buildClineEntry(context7));
    expect(action.baseHash).not.toBeNull();
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    seedUserMcpSettings(homeDir, {
      mcpServers: { context7: buildClineEntry(context7) },
    });
    const actions = clineAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings file is invalid JSON', () => {
    const path = userMcpPath(homeDir);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{ broken');
    expect(() => clineAdapter.planMcpInstall(userCtx, context7)).toThrow(
      'Existing cline_mcp_settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries at user scope', () => {
    const actions = clineAdapter.planMcpInstall(userCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains through the overlay when planning sequential user installs', () => {
    const path = userMcpPath(homeDir);
    const first = clineAdapter.planMcpInstall(userCtx, context7);
    const firstAction = writeFileAction(first, path);
    const overlay = new Map<string, string>([[path, firstAction.content]]);

    const second = clineAdapter.planMcpInstall(userCtx, playwright, overlay);
    const secondAction = writeFileAction(second, path);
    const parsed = JSON.parse(secondAction.content) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers['context7']).toEqual(buildClineEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildClineEntry(playwright));
    // The overlay-based baseHash hashes the overlay content (the caller
    // restores the on-disk baseHash before applying coalesced writes).
    expect(secondAction.baseHash).not.toBeNull();
    expect(secondAction.baseHash).not.toBe(firstAction.baseHash);
  });
});

describe('planSkillInstall (skills work at both scopes)', () => {
  it('writes files under the user skills dir', () => {
    const actions = clineAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.cline', 'skills', 'demo-skill', 'SKILL.md'));
    expect(action.baseHash).toBeNull();
  });

  it('writes files under the project skills dir (project skills DO work)', () => {
    const actions = clineAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.cline', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(projectRoot, '.cline', 'skills', 'demo-skill');
    expect(clineAdapter.planRemoveSkill(projectCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(clineAdapter.planRemoveSkill(projectCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Cline skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('is warn-only at project scope (no project MCP file)', () => {
    const actions = clineAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'Cline has no project-scoped MCP file; use user scope',
    );
  });

  it('removes the entry from the user settings file without warning when unmodified', () => {
    const oauthServer = {
      transport: { type: 'streamableHttp', url: 'https://example.com/mcp' },
      oauth: { accessToken: 'tok' },
    };
    const configPath = seedUserMcpSettings(homeDir, {
      mcpServers: {
        context7: buildClineEntry(context7),
        playwright: buildClineEntry(playwright),
        'oauth-server': oauthServer,
      },
    });
    const actions = clineAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: buildClineEntry(playwright),
        'oauth-server': oauthServer,
      },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    seedUserMcpSettings(homeDir, {
      mcpServers: {
        context7: {
          transport: { type: 'streamableHttp', url: 'https://user-edited.example.com/mcp' },
        },
      },
    });
    const actions = clineAdapter.planRemoveMcp(userCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when the settings file is missing', () => {
    const actions = clineAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    seedUserMcpSettings(homeDir, {
      mcpServers: { playwright: buildClineEntry(playwright) },
    });
    const actions = clineAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('supports overlay chaining for sequential user removals', () => {
    const configPath = seedUserMcpSettings(homeDir, {
      mcpServers: {
        context7: buildClineEntry(context7),
        playwright: buildClineEntry(playwright),
      },
    });
    const first = clineAdapter.planRemoveMcp(userCtx, context7);
    const firstAction = writeFileAction(first, configPath);
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);

    const second = clineAdapter.planRemoveMcp(userCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);
    expect(JSON.parse(secondAction.content)).toEqual({ mcpServers: {} });
  });
});

describe('readInstalled', () => {
  it('finds user-scope skill dirs and mcpServers keys from the settings file', async () => {
    const skillsBase = join(homeDir, '.cline', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    seedUserMcpSettings(homeDir, {
      mcpServers: {
        context7: buildClineEntry(context7),
        playwright: buildClineEntry(playwright),
      },
    });

    const installed = await clineAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads project skills while reporting no project mcpServers', async () => {
    const skillsBase = join(projectRoot, '.cline', 'skills');
    mkdirSync(join(skillsBase, 'gamma'), { recursive: true });
    writeFileSync(join(skillsBase, 'gamma', 'SKILL.md'), '# Gamma');
    // Even if a stray settings file somehow existed, project scope reports [].
    seedUserMcpSettings(homeDir, {
      mcpServers: { context7: buildClineEntry(context7) },
    });

    const installed = await clineAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await clineAdapter.readInstalled(userCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    const path = userMcpPath(homeDir);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{ broken');
    expect((await clineAdapter.readInstalled(userCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = userMcpPath(homeDir);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildClineEntry(context7) } }),
    );
    expect(await clineAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (installs create it on demand)', async () => {
    expect(await clineAdapter.validateConfig(userMcpPath(homeDir))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = userMcpPath(homeDir);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await clineAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = userMcpPath(homeDir);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await clineAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
