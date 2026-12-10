import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  assertValidServerName,
  buildT3Entry,
  mergeT3Settings,
  removeT3Entry,
  t3codeAdapter,
} from '../src/adapters/t3code.js';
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
  mkdirSync(join(homeDir, '.t3', 'userdata'), { recursive: true });
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  writeFileSync(settingsPath, text);
  return text;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-t3code-test-'));
  homeDir = join(work, 'home');
  projectRoot = join(work, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  userCtx = { homeDir, projectRoot, scope: 'user' };
  projectCtx = { homeDir, projectRoot, scope: 'project' };
  settingsPath = join(homeDir, '.t3', 'userdata', 'settings.json');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('paths and detection', () => {
  it('exposes id/displayName and the placeholder skillsDir for both scopes', () => {
    expect(t3codeAdapter.id).toBe('t3code');
    expect(t3codeAdapter.displayName).toBe('T3 Code');
    expect(t3codeAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.t3', 'skills'));
    expect(t3codeAdapter.skillsDir(projectCtx)).toBe(join(homeDir, '.t3', 'skills'));
  });

  it('maps mcpConfigPath: user -> userdata/settings.json, project -> null', () => {
    expect(t3codeAdapter.mcpConfigPath(userCtx)).toBe(settingsPath);
    expect(t3codeAdapter.mcpConfigPath(projectCtx)).toBeNull();
  });

  it('detects only when ~/.t3/userdata/settings.json exists, not from ~/.t3 alone', async () => {
    expect((await t3codeAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.t3'), { recursive: true });
    expect((await t3codeAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.t3', 'userdata'), { recursive: true });
    writeFileSync(settingsPath, '{}\n');
    const result = await t3codeAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(settingsPath);
  });
});

describe('assertValidServerName', () => {
  it('rejects the reserved names t3-code and t3-code-direct', () => {
    expect(() => assertValidServerName('t3-code')).toThrow(/reserved/);
    expect(() => assertValidServerName('t3-code-direct')).toThrow(/reserved/);
  });

  it('rejects non-lowercase-start, invalid chars, and >48 chars', () => {
    expect(() => assertValidServerName('Context7')).toThrow(/Invalid T3 Code MCP server name/);
    expect(() => assertValidServerName('9lives')).toThrow(/Invalid T3 Code MCP server name/);
    expect(() => assertValidServerName('bad.name')).toThrow(/Invalid T3 Code MCP server name/);
    expect(() => assertValidServerName('a'.repeat(49))).toThrow(/at most 48/);
  });

  it('accepts ordinary catalog-style ids', () => {
    expect(() => assertValidServerName('context7')).not.toThrow();
    expect(() => assertValidServerName('my_server-1')).not.toThrow();
  });
});

describe('buildT3Entry', () => {
  it('maps a stdio entry to { command, args } with no type key', () => {
    const entry = buildT3Entry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(entry).not.toHaveProperty('type');
  });

  it('maps a remote entry to { url } only (no headers, no type)', () => {
    const entry = buildT3Entry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
  });

  it('throws for roadmap entries', () => {
    expect(() => buildT3Entry(stripe)).toThrow(/roadmap-only/);
  });

  it('throws for a reserved-name entry', () => {
    const reserved: McpEntry = { ...context7, id: 't3-code' };
    expect(() => buildT3Entry(reserved)).toThrow(/reserved/);
  });
});

describe('mergeT3Settings', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildT3Entry(context7);
    const { content, changed } = mergeT3Settings(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated settings keys deeply (nested objects untouched)', () => {
    const settings = {
      theme: 'dark',
      editor: { fontSize: 14, tabSize: 2, nested: { deeply: ['a', { b: 1 }] } },
      disabledSkills: ['some-skill'],
      projectSettingsOverrides: { 'proj-1': { mcpServers: { other: { url: 'https://x' } } } },
      mcpServers: {
        playwright: buildT3Entry(playwright),
        'user-added': { command: 'node', args: ['server.js'] },
      },
    };
    const existingText = `${JSON.stringify(settings, null, 2)}\n`;
    const entry = buildT3Entry(context7);
    const { content, changed } = mergeT3Settings(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('dark');
    expect(parsed['editor']).toEqual(settings.editor);
    expect(parsed['disabledSkills']).toEqual(['some-skill']);
    expect(parsed['projectSettingsOverrides']).toEqual(settings.projectSettingsOverrides);
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildT3Entry(playwright));
    expect(servers['user-added']).toEqual({ command: 'node', args: ['server.js'] });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildT3Entry(context7);
    const first = mergeT3Settings(null, 'context7', entry);
    const second = mergeT3Settings(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
      other: true,
    });
    const { changed } = mergeT3Settings(existingText, 'context7', buildT3Entry(context7));
    expect(changed).toBe(false);
  });

  it('adds an mcpServers object when the document has none, preserving other keys', () => {
    const { content, changed } = mergeT3Settings(
      '{"other":1}\n',
      'context7',
      buildT3Entry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildT3Entry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeT3Settings('{ not json', 'context7', buildT3Entry(context7)),
    ).toThrow('Existing settings.json is not valid JSON; refusing to plan an overwrite');
  });

  it('throws for a reserved server name', () => {
    expect(() => mergeT3Settings(null, 't3-code', buildT3Entry(context7))).toThrow(/reserved/);
    expect(() => mergeT3Settings(null, 't3-code-direct', buildT3Entry(context7))).toThrow(
      /reserved/,
    );
  });
});

describe('removeT3Entry', () => {
  it('removes only the target entry and preserves everything else deeply', () => {
    const settings = {
      theme: 'dark',
      preferences: { nested: { keep: [1, 2, { three: true }] } },
      mcpServers: {
        context7: buildT3Entry(context7),
        playwright: buildT3Entry(playwright),
      },
    };
    const existingText = `${JSON.stringify(settings, null, 2)}\n`;
    const { content, removed } = removeT3Entry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('dark');
    expect(parsed['preferences']).toEqual(settings.preferences);
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeT3Entry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeT3Entry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall user scope', () => {
  it('writes settings.json for a fresh remote entry with url-only shape and redacted diff', () => {
    const actions = t3codeAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    expect(action.content).not.toContain('clientSecret');
  });

  it('writes the stdio shape (command/args, no type) for playwright', () => {
    const actions = t3codeAdapter.planMcpInstall(userCtx, playwright);
    const action = writeFileAction(actions, settingsPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
  });

  it('merges into existing settings preserving unrelated keys and uses its baseHash', () => {
    const existingText = seedSettings({
      theme: 'dark',
      mcpServers: { playwright: buildT3Entry(playwright) },
    });
    const actions = t3codeAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    expect(action.baseHash).toBe(sha256Text(existingText));
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('dark');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildT3Entry(playwright));
    expect(servers['context7']).toEqual(buildT3Entry(context7));
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    seedSettings({ mcpServers: { context7: buildT3Entry(context7) } });
    const actions = t3codeAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings.json is invalid JSON', () => {
    seedSettings({ theme: 'dark' });
    writeFileSync(settingsPath, '{ broken');
    expect(() => t3codeAdapter.planMcpInstall(userCtx, context7)).toThrow(
      'Existing settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = t3codeAdapter.planMcpInstall(userCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains through the overlay when planning a second server', () => {
    seedSettings({ theme: 'dark' });
    const first = writeFileAction(t3codeAdapter.planMcpInstall(userCtx, context7), settingsPath);
    const overlay = new Map<string, string>([[settingsPath, first.content]]);
    const secondActions = t3codeAdapter.planMcpInstall(userCtx, playwright, overlay);
    const second = writeFileAction(secondActions, settingsPath);
    const parsed = JSON.parse(second.content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('dark');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['context7']).toEqual(buildT3Entry(context7));
    expect(servers['playwright']).toEqual(buildT3Entry(playwright));
    // Overlay-based baseHash hashes the overlay content; the caller restores
    // the on-disk baseHash when coalescing (see types.ts contract).
    expect(second.baseHash).toBe(sha256Text(first.content));
  });
});

describe('planMcpInstall project scope', () => {
  it('is warn-only with zero write-file actions', () => {
    const actions = t3codeAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('no project-scope MCP file');
    expect(warnMessages(actions)[0]).toContain('user scope');
  });

  it('still warns for roadmap entries at project scope', () => {
    const actions = t3codeAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('planSkillInstall is warn-only with zero writes at both scopes', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = t3codeAdapter.planSkillInstall(ctx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]);
      expect(actions.some((a) => a.type === 'write-file')).toBe(false);
      expect(actions).toHaveLength(1);
      expect(actions[0]?.type).toBe('warn');
      expect(warnMessages(actions)[0]).toContain('no skill surface');
      expect(warnMessages(actions)[0]).toContain('Claude Code');
    }
  });

  it('planRemoveSkill is warn-only at both scopes', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = t3codeAdapter.planRemoveSkill(ctx, 'demo-skill');
      expect(actions).toHaveLength(1);
      expect(actions[0]?.type).toBe('warn');
      expect(warnMessages(actions)[0]).toContain('no skill surface');
    }
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from user settings.json preserving unrelated keys', () => {
    const existingText = seedSettings({
      theme: 'dark',
      preferences: { nested: { keep: true } },
      mcpServers: {
        context7: buildT3Entry(context7),
        playwright: buildT3Entry(playwright),
      },
    });
    const actions = t3codeAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, settingsPath);
    const parsed = JSON.parse(action.content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('dark');
    expect(parsed['preferences']).toEqual({ nested: { keep: true } });
    expect(Object.keys(parsed['mcpServers'] as Record<string, unknown>)).toEqual(['playwright']);
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).toBe(sha256Text(existingText));
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    seedSettings({
      mcpServers: { context7: { url: 'https://user-edited.example.com/mcp' } },
    });
    const actions = t3codeAdapter.planRemoveMcp(userCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when settings.json is missing', () => {
    const actions = t3codeAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    seedSettings({ mcpServers: { playwright: buildT3Entry(playwright) } });
    const actions = t3codeAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('is warn-only with zero writes at project scope', () => {
    seedSettings({ mcpServers: { context7: buildT3Entry(context7) } });
    const actions = t3codeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(warnMessages(actions)[0]).toContain('no project-scope MCP file');
  });

  it('chains removals through the overlay', () => {
    seedSettings({
      theme: 'dark',
      mcpServers: {
        context7: buildT3Entry(context7),
        playwright: buildT3Entry(playwright),
      },
    });
    const first = writeFileAction(t3codeAdapter.planRemoveMcp(userCtx, context7), settingsPath);
    const overlay = new Map<string, string>([[settingsPath, first.content]]);
    const second = writeFileAction(
      t3codeAdapter.planRemoveMcp(userCtx, playwright, overlay),
      settingsPath,
    );
    const parsed = JSON.parse(second.content) as Record<string, unknown>;
    expect(parsed['theme']).toBe('dark');
    expect(parsed['mcpServers']).toEqual({});
  });
});

describe('readInstalled', () => {
  it('returns skills [] always and mcp keys from seeded settings', async () => {
    seedSettings({
      mcpServers: {
        context7: buildT3Entry(context7),
        playwright: buildT3Entry(playwright),
      },
    });
    const installed = await t3codeAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual([]);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await t3codeAdapter.readInstalled(userCtx)).toEqual({ skills: [], mcpServers: [] });
    seedSettings({ theme: 'dark' });
    writeFileSync(settingsPath, '{ broken');
    expect(await t3codeAdapter.readInstalled(userCtx)).toEqual({ skills: [], mcpServers: [] });
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object (other settings keys allowed)', async () => {
    mkdirSync(join(homeDir, '.t3', 'userdata'), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ theme: 'dark', mcpServers: { context7: buildT3Entry(context7) } }),
    );
    expect(await t3codeAdapter.validateConfig(settingsPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no user servers configured)', async () => {
    expect(await t3codeAdapter.validateConfig(settingsPath)).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON', async () => {
    mkdirSync(join(homeDir, '.t3', 'userdata'), { recursive: true });
    writeFileSync(settingsPath, '{ not json');
    const result = await t3codeAdapter.validateConfig(settingsPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    mkdirSync(join(homeDir, '.t3', 'userdata'), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await t3codeAdapter.validateConfig(settingsPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
