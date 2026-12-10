import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildMuseEntry,
  mergeMuseSettings,
  museAdapter,
  removeMuseEntry,
} from '../src/adapters/muse.js';
import type { InstallContext } from '../src/adapters/types.js';
import { sha256Text, type PlanAction } from '../src/planner/plan.js';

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
let settingsPath: string;

function seedSettings(doc: Record<string, unknown>): string {
  mkdirSync(join(homeDir, '.config', 'muse'), { recursive: true });
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  writeFileSync(settingsPath, text);
  return text;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-muse-test-'));
  homeDir = join(work, 'home');
  projectRoot = join(work, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  userCtx = { homeDir, projectRoot, scope: 'user' };
  projectCtx = { homeDir, projectRoot, scope: 'project' };
  settingsPath = join(homeDir, '.config', 'muse', 'settings.json');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('paths and detection', () => {
  it('exposes id/displayName', () => {
    expect(museAdapter.id).toBe('muse');
    expect(museAdapter.displayName).toBe('Muse Code');
  });

  it('maps skillsDir per scope: user -> ~/.config/muse/skills, project -> <root>/.agents/skills', () => {
    expect(museAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.config', 'muse', 'skills'));
    expect(museAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.agents', 'skills'));
  });

  it('maps mcpConfigPath: user -> ~/.config/muse/settings.json, project -> null', () => {
    expect(museAdapter.mcpConfigPath(userCtx)).toBe(settingsPath);
    expect(museAdapter.mcpConfigPath(projectCtx)).toBeNull();
  });

  it('does not detect from the ~/.config/muse directory alone', async () => {
    expect((await museAdapter.detect(userCtx)).detected).toBe(false);
    expect((await museAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.config', 'muse'), { recursive: true });
    expect((await museAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope settings file', async () => {
    mkdirSync(join(settingsPath, '..'), { recursive: true });
    writeFileSync(settingsPath, '{}\n');
    const result = await museAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(settingsPath);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.config', 'muse', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await museAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('does not detect from the shared .agents/skills tree alone', async () => {
    mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true });
    expect((await museAdapter.detect(projectCtx)).detected).toBe(false);
    expect((await museAdapter.detect(userCtx)).detected).toBe(false);
  });
});

describe('buildMuseEntry', () => {
  it('maps a stdio entry to exactly { transport: "stdio", command, args }', () => {
    const entry = buildMuseEntry(playwright);
    expect(entry).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
    expect(Object.keys(entry).sort()).toEqual(['args', 'command', 'transport']);
  });

  it('maps a remote entry to { transport: "streamable_http", url } with no sse/headers/env keys', () => {
    const entry = buildMuseEntry(context7);
    expect(entry).toEqual({
      transport: 'streamable_http',
      url: 'https://mcp.context7.com/mcp',
    });
    expect(Object.keys(entry).sort()).toEqual(['transport', 'url']);
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('sse');
    expect(serialized).not.toContain('headers');
    expect(serialized).not.toContain('env');
    expect(serialized).not.toContain('enabled');
    expect(serialized).not.toContain('framing');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildMuseEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeMuseSettings', () => {
  it('creates a fresh document with schema_version 1 and mcp_servers', () => {
    const entry = buildMuseEntry(context7);
    const { content, changed } = mergeMuseSettings(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({
      schema_version: 1,
      mcp_servers: { context7: entry },
    });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('merges into an existing file WITHOUT adding a missing schema_version', () => {
    const existingText = '{"theme":"dark","mcp_servers":{"other":{"transport":"stdio","command":"node","args":[]}}}\n';
    const { content, changed } = mergeMuseSettings(existingText, 'context7', buildMuseEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('schema_version');
    expect(parsed['theme']).toBe('dark');
    expect((parsed['mcp_servers'] as Record<string, unknown>)['context7']).toEqual(
      buildMuseEntry(context7),
    );
  });

  it('preserves unrelated settings keys deeply and existing mcp_servers entries', () => {
    const settings = {
      schema_version: 1,
      theme: 'dark',
      editor: { fontSize: 14, nested: { deeply: ['a', { b: 1 }] } },
      mcp_servers: {
        playwright: buildMuseEntry(playwright),
        'user-added': { transport: 'stdio', command: 'node', args: ['server.js'] },
      },
    };
    const existingText = `${JSON.stringify(settings, null, 2)}\n`;
    const { content, changed } = mergeMuseSettings(existingText, 'context7', buildMuseEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['schema_version']).toBe(1);
    expect(parsed['theme']).toBe('dark');
    expect(parsed['editor']).toEqual(settings.editor);
    const servers = parsed['mcp_servers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildMuseEntry(playwright));
    expect(servers['user-added']).toEqual({ transport: 'stdio', command: 'node', args: ['server.js'] });
    expect(servers['context7']).toEqual(buildMuseEntry(context7));
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildMuseEntry(context7);
    const first = mergeMuseSettings(null, 'context7', entry);
    const second = mergeMuseSettings(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      schema_version: 1,
      mcp_servers: { context7: { url: 'https://mcp.context7.com/mcp', transport: 'streamable_http' } },
    });
    const { changed } = mergeMuseSettings(existingText, 'context7', buildMuseEntry(context7));
    expect(changed).toBe(false);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeMuseSettings('{ not json', 'context7', buildMuseEntry(context7))).toThrow(
      'Existing settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('throws when mcp_servers is a non-object', () => {
    expect(() =>
      mergeMuseSettings('{"mcp_servers":[]}', 'context7', buildMuseEntry(context7)),
    ).toThrow(/non-object "mcp_servers"/);
  });
});

describe('removeMuseEntry', () => {
  it('removes only the target entry and preserves everything else deeply', () => {
    const settings = {
      schema_version: 1,
      theme: 'dark',
      preferences: { nested: { keep: [1, 2, { three: true }] } },
      mcp_servers: {
        context7: buildMuseEntry(context7),
        playwright: buildMuseEntry(playwright),
      },
    };
    const existingText = `${JSON.stringify(settings, null, 2)}\n`;
    const { content, removed } = removeMuseEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['schema_version']).toBe(1);
    expect(parsed['theme']).toBe('dark');
    expect(parsed['preferences']).toEqual(settings.preferences);
    expect(Object.keys(parsed['mcp_servers'] as Record<string, unknown>)).toEqual(['playwright']);
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"schema_version":1,"mcp_servers":{"playwright":{"transport":"stdio"}}}\n';
    const { content, removed } = removeMuseEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeMuseEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall user scope', () => {
  it('writes a fresh settings.json with schema_version 1 and the remote entry', () => {
    const actions = museAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      schema_version: 1,
      mcp_servers: {
        context7: { transport: 'streamable_http', url: 'https://mcp.context7.com/mcp' },
      },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.content).not.toContain('"sse"');
  });

  it('writes the stdio shape with transport stdio', () => {
    const actions = museAdapter.planMcpInstall(userCtx, playwright);
    const action = writeFileAction(actions, settingsPath);
    expect(JSON.parse(action.content)).toEqual({
      schema_version: 1,
      mcp_servers: {
        playwright: { transport: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('preserves an existing file without schema_version and warns about the missing field', () => {
    const existingText = seedSettings({
      theme: 'dark',
      mcp_servers: { playwright: buildMuseEntry(playwright) },
    });
    const actions = museAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    expect(action.baseHash).toBe(sha256Text(existingText));
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('schema_version');
    expect(parsed['theme']).toBe('dark');
    const servers = parsed['mcp_servers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildMuseEntry(playwright));
    expect(servers['context7']).toEqual(buildMuseEntry(context7));
    const warns = warnMessages(actions);
    expect(warns.some((m) => m.includes('schema_version'))).toBe(true);
  });

  it('preserves unrelated settings keys including an existing schema_version', () => {
    const existingText = seedSettings({ schema_version: 1, theme: 'dark' });
    const actions = museAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    expect(action.baseHash).toBe(sha256Text(existingText));
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['schema_version']).toBe(1);
    expect(parsed['theme']).toBe('dark');
    expect(warnMessages(actions)).toEqual([]);
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    seedSettings({ schema_version: 1, mcp_servers: { context7: buildMuseEntry(context7) } });
    const actions = museAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings.json is invalid JSON', () => {
    seedSettings({ theme: 'dark' });
    writeFileSync(settingsPath, '{ broken');
    expect(() => museAdapter.planMcpInstall(userCtx, context7)).toThrow(
      'Existing settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = museAdapter.planMcpInstall(userCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains through the overlay when planning a second server', () => {
    seedSettings({ schema_version: 1, theme: 'dark' });
    const first = writeFileAction(museAdapter.planMcpInstall(userCtx, context7), settingsPath);
    const overlay = new Map<string, string>([[settingsPath, first.content]]);
    const secondActions = museAdapter.planMcpInstall(userCtx, playwright, overlay);
    const second = writeFileAction(secondActions, settingsPath);
    const parsed = JSON.parse(second.content) as Record<string, unknown>;
    expect(parsed['schema_version']).toBe(1);
    expect(parsed['theme']).toBe('dark');
    const servers = parsed['mcp_servers'] as Record<string, unknown>;
    expect(servers['context7']).toEqual(buildMuseEntry(context7));
    expect(servers['playwright']).toEqual(buildMuseEntry(playwright));
    // Overlay-based baseHash hashes the overlay content; the caller restores
    // the on-disk baseHash when coalescing (see types.ts contract).
    expect(second.baseHash).toBe(sha256Text(first.content));
  });
});

describe('planMcpInstall project scope', () => {
  it('is warn-only with zero write-file actions', () => {
    const actions = museAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('no project-scope MCP file');
    expect(warnMessages(actions)[0]).toContain('user scope');
  });

  it('still warns for roadmap entries at project scope', () => {
    const actions = museAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes skill files under ~/.config/muse/skills/<id> at user scope', () => {
    const actions = museAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.config', 'muse', 'skills', 'demo-skill', 'SKILL.md'));
    expect(action.baseHash).toBeNull();
  });

  it('writes skill files under <projectRoot>/.agents/skills/<id> at project scope', () => {
    const actions = museAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.agents', 'skills', 'demo-skill', 'SKILL.md'));
  });

  it('plans delete-dir for an installed skill and a warn otherwise', () => {
    const skillDir = join(homeDir, '.config', 'muse', 'skills', 'demo-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# Demo\n');
    const actions = museAdapter.planRemoveSkill(userCtx, 'demo-skill');
    expect(actions).toEqual([
      expect.objectContaining({ type: 'delete-dir', path: skillDir }),
    ]);
    const missing = museAdapter.planRemoveSkill(userCtx, 'not-installed');
    expect(missing[0]?.type).toBe('warn');
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from user settings.json preserving unrelated keys', () => {
    const existingText = seedSettings({
      schema_version: 1,
      theme: 'dark',
      preferences: { nested: { keep: true } },
      mcp_servers: {
        context7: buildMuseEntry(context7),
        playwright: buildMuseEntry(playwright),
      },
    });
    const actions = museAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['schema_version']).toBe(1);
    expect(parsed['theme']).toBe('dark');
    expect(parsed['preferences']).toEqual({ nested: { keep: true } });
    expect(Object.keys(parsed['mcp_servers'] as Record<string, unknown>)).toEqual(['playwright']);
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).toBe(sha256Text(existingText));
    expect(action.redactedDiff).toContain('mcp_servers.context7');
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    seedSettings({
      schema_version: 1,
      mcp_servers: { context7: { transport: 'streamable_http', url: 'https://user-edited.example.com/mcp' } },
    });
    const actions = museAdapter.planRemoveMcp(userCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when settings.json is missing', () => {
    const actions = museAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    seedSettings({ schema_version: 1, mcp_servers: { playwright: buildMuseEntry(playwright) } });
    const actions = museAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('is warn-only with zero writes at project scope', () => {
    seedSettings({ schema_version: 1, mcp_servers: { context7: buildMuseEntry(context7) } });
    const actions = museAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(warnMessages(actions)[0]).toContain('no project-scope MCP file');
  });

  it('chains removals through the overlay', () => {
    seedSettings({
      schema_version: 1,
      theme: 'dark',
      mcp_servers: {
        context7: buildMuseEntry(context7),
        playwright: buildMuseEntry(playwright),
      },
    });
    const first = writeFileAction(museAdapter.planRemoveMcp(userCtx, context7), settingsPath);
    const overlay = new Map<string, string>([[settingsPath, first.content]]);
    const second = writeFileAction(
      museAdapter.planRemoveMcp(userCtx, playwright, overlay),
      settingsPath,
    );
    const parsed = JSON.parse(second.content) as Record<string, unknown>;
    expect(parsed['schema_version']).toBe(1);
    expect(parsed['theme']).toBe('dark');
    expect(parsed['mcp_servers']).toEqual({});
  });
});

describe('readInstalled', () => {
  it('reads skills from the scope skillsDir and MCP keys from user settings', async () => {
    const skillsBase = join(homeDir, '.config', 'muse', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha\n');
    mkdirSync(join(skillsBase, 'no-manifest'), { recursive: true });
    seedSettings({
      schema_version: 1,
      mcp_servers: {
        context7: buildMuseEntry(context7),
        playwright: buildMuseEntry(playwright),
      },
    });
    const installed = await museAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads project skills from <root>/.agents/skills and reports no project MCP servers', async () => {
    const skillsBase = join(projectRoot, '.agents', 'skills');
    mkdirSync(join(skillsBase, 'beta'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta', 'SKILL.md'), '# Beta\n');
    seedSettings({ schema_version: 1, mcp_servers: { context7: buildMuseEntry(context7) } });
    const installed = await museAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['beta']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await museAdapter.readInstalled(userCtx)).toEqual({ skills: [], mcpServers: [] });
    seedSettings({ theme: 'dark' });
    writeFileSync(settingsPath, '{ broken');
    expect(await museAdapter.readInstalled(userCtx)).toEqual({ skills: [], mcpServers: [] });
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcp_servers object (other settings keys allowed)', async () => {
    mkdirSync(join(homeDir, '.config', 'muse'), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ schema_version: 1, theme: 'dark', mcp_servers: { context7: buildMuseEntry(context7) } }),
    );
    expect(await museAdapter.validateConfig(settingsPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no user servers configured)', async () => {
    expect(await museAdapter.validateConfig(settingsPath)).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON', async () => {
    mkdirSync(join(homeDir, '.config', 'muse'), { recursive: true });
    writeFileSync(settingsPath, '{ not json');
    const result = await museAdapter.validateConfig(settingsPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcp_servers value', async () => {
    mkdirSync(join(homeDir, '.config', 'muse'), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ mcp_servers: ['context7'] }));
    const result = await museAdapter.validateConfig(settingsPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcp_servers');
  });
});
