import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  augmentAdapter,
  buildAugmentEntry,
  mergeAugmentSettings,
  removeAugmentEntry,
} from '../src/adapters/augment.js';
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

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-augment-test-'));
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
  it('declares the augment id and display name', () => {
    expect(augmentAdapter.id).toBe('augment');
    expect(augmentAdapter.displayName).toBe('Augment Code');
  });

  it('maps skillsDir per scope', () => {
    expect(augmentAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.augment', 'skills'));
    expect(augmentAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.augment', 'skills'));
  });

  it('targets settings.json, never the settings.local.json sibling', () => {
    const projectPath = augmentAdapter.mcpConfigPath(projectCtx);
    const userPath = augmentAdapter.mcpConfigPath(userCtx);
    expect(projectPath).toBe(join(projectRoot, '.augment', 'settings.json'));
    expect(userPath).toBe(join(homeDir, '.augment', 'settings.json'));
    expect(projectPath).not.toContain('settings.local.json');
    expect(userPath).not.toContain('settings.local.json');
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await augmentAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.augment config directory alone', async () => {
    mkdirSync(join(homeDir, '.augment'), { recursive: true });
    expect((await augmentAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact ~/.augment/skills path', async () => {
    const path = join(homeDir, '.augment', 'skills');
    mkdirSync(path, { recursive: true });
    const result = await augmentAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });
});

describe('buildAugmentEntry', () => {
  it('maps a stdio entry to { command, args } with no type key', () => {
    const entry = buildAugmentEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.prototype.hasOwnProperty.call(entry, 'type')).toBe(false);
    expect(Object.keys(entry)).not.toContain('env');
  });

  it('maps a remote entry to type exactly "http" plus url', () => {
    const entry = buildAugmentEntry(context7);
    expect(entry).toEqual({ type: 'http', url: 'https://mcp.context7.com/mcp' });
    expect(entry['type']).toBe('http');
  });

  it('never serializes "sse" for a remote entry', () => {
    const serialized = JSON.stringify(buildAugmentEntry(context7));
    expect(serialized).not.toContain('sse');
    expect(serialized).toContain('"type":"http"');
  });

  it('emits no env or headers keys', () => {
    expect(Object.keys(buildAugmentEntry(context7))).toEqual(['type', 'url']);
    expect(Object.keys(buildAugmentEntry(playwright))).toEqual(['command', 'args']);
  });

  it('throws for roadmap entries', () => {
    expect(() => buildAugmentEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeAugmentSettings', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildAugmentEntry(context7);
    const { content, changed } = mergeAugmentSettings(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildAugmentEntry(playwright),
          'user-added': { type: 'http', url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildAugmentEntry(context7);
    const { content, changed } = mergeAugmentSettings(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildAugmentEntry(playwright));
    expect(servers['user-added']).toEqual({ type: 'http', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildAugmentEntry(context7);
    const first = mergeAugmentSettings(null, 'context7', entry);
    const second = mergeAugmentSettings(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp', type: 'http' } },
    });
    const { changed } = mergeAugmentSettings(existingText, 'context7', buildAugmentEntry(context7));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { type: 'http', url: 'https://old.example.com/mcp' } },
    });
    const { content } = mergeAugmentSettings(existingText, 'context7', buildAugmentEntry(context7));
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildAugmentEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content } = mergeAugmentSettings('{"other":1}\n', 'context7', buildAugmentEntry(context7));
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildAugmentEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeAugmentSettings('{ not json', 'context7', buildAugmentEntry(context7))).toThrow(
      'Existing .augment/settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('throws on a non-object mcpServers value', () => {
    expect(() =>
      mergeAugmentSettings('{"mcpServers":["context7"]}', 'context7', buildAugmentEntry(context7)),
    ).toThrow(/non-object "mcpServers"/);
  });
});

describe('removeAugmentEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildAugmentEntry(context7),
          playwright: buildAugmentEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeAugmentEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildAugmentEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeAugmentEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeAugmentEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes project settings.json for a remote entry', () => {
    const actions = augmentAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.augment', 'settings.json'));
    expect(action.path).not.toContain('settings.local.json');
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { type: 'http', url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.content).not.toContain('sse');
    expect(action.content).not.toContain('${');
    expect(action.redactedDiff).toContain('context7');
  });

  it('writes the stdio shape with no type key for playwright', () => {
    const actions = augmentAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
    expect(action.content).not.toContain('"type"');
  });

  it('writes user-scope settings.json under ~/.augment', () => {
    const actions = augmentAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.augment', 'settings.json'));
    expect(action.path).not.toContain('settings.local.json');
  });

  it('warns only (no write) when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.augment', 'settings.json');
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildAugmentEntry(context7) } }, null, 2)}\n`,
    );
    const actions = augmentAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing settings.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(join(projectRoot, '.augment', 'settings.json'), '{ broken');
    expect(() => augmentAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing .augment/settings.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = augmentAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('leaves the settings.local.json sibling untouched', () => {
    const localPath = join(projectRoot, '.augment', 'settings.local.json');
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(localPath, '{"mcpServers":{"local-only":{}}}\n');
    const action = writeFileAction(augmentAdapter.planMcpInstall(projectCtx, context7));
    expect(action.path).toBe(join(projectRoot, '.augment', 'settings.json'));
    expect(action.content).not.toContain('local-only');
  });

  it('chains plans through the overlay of pending contents', () => {
    const configPath = join(projectRoot, '.augment', 'settings.json');
    const first = writeFileAction(augmentAdapter.planMcpInstall(projectCtx, context7));
    expect(first.baseHash).toBeNull();

    const overlay = new Map<string, string>([[configPath, first.content]]);
    const second = writeFileAction(augmentAdapter.planMcpInstall(projectCtx, playwright, overlay));
    expect(second.path).toBe(configPath);
    // baseHash hashes the overlay content, not the (absent) disk file.
    expect(second.baseHash).toBe(sha256Text(first.content));
    const parsed = JSON.parse(second.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildAugmentEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildAugmentEntry(playwright));

    // A chained removal plans against the chained overlay content too.
    const removeOverlay = new Map<string, string>([[configPath, second.content]]);
    const removal = writeFileAction(augmentAdapter.planRemoveMcp(projectCtx, context7, removeOverlay));
    const afterRemoval = JSON.parse(removal.content) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(afterRemoval.mcpServers)).toEqual(['playwright']);
    expect(removal.baseHash).toBe(sha256Text(second.content));
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = augmentAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.augment', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.augment', 'skills', 'demo-skill');
    expect(augmentAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(augmentAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Augment Code skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project settings.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.augment', 'settings.json');
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildAugmentEntry(context7),
            playwright: buildAugmentEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = augmentAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildAugmentEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.augment', 'settings.json'),
      JSON.stringify({
        mcpServers: { context7: { type: 'http', url: 'https://user-edited.example.com/mcp' } },
      }),
    );
    const actions = augmentAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when settings.json is missing or the entry is absent', () => {
    expect(augmentAdapter.planRemoveMcp(projectCtx, context7)).toHaveLength(1);
    expect(augmentAdapter.planRemoveMcp(projectCtx, context7)[0]?.type).toBe('warn');

    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.augment', 'settings.json'),
      JSON.stringify({ mcpServers: { playwright: buildAugmentEntry(playwright) } }),
    );
    expect(augmentAdapter.planRemoveMcp(projectCtx, context7)).toHaveLength(1);
    expect(augmentAdapter.planRemoveMcp(projectCtx, context7)[0]?.type).toBe('warn');
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and mcp keys per scope', async () => {
    const projectSkills = join(projectRoot, '.augment', 'skills');
    mkdirSync(join(projectSkills, 'alpha'), { recursive: true });
    writeFileSync(join(projectSkills, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(projectSkills, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(projectSkills, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(projectSkills, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.augment', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildAugmentEntry(context7),
          playwright: buildAugmentEntry(playwright),
        },
      }),
    );

    const projectInstalled = await augmentAdapter.readInstalled(projectCtx);
    expect(projectInstalled.skills).toEqual(['alpha']);
    expect(projectInstalled.mcpServers).toEqual(['context7', 'playwright']);

    mkdirSync(join(homeDir, '.augment', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.augment', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.augment', 'settings.json'),
      JSON.stringify({ mcpServers: { 'user-only': { type: 'http', url: 'https://e.example/mcp' } } }),
    );
    const userInstalled = await augmentAdapter.readInstalled(userCtx);
    expect(userInstalled.skills).toEqual(['gamma']);
    expect(userInstalled.mcpServers).toEqual(['user-only']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await augmentAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(join(projectRoot, '.augment', 'settings.json'), '{ broken');
    expect((await augmentAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object and an absent file', async () => {
    const configPath = join(projectRoot, '.augment', 'settings.json');
    expect(await augmentAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildAugmentEntry(context7) } }),
    );
    expect(await augmentAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON and a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.augment', 'settings.json');
    mkdirSync(join(projectRoot, '.augment'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const invalid = await augmentAdapter.validateConfig(configPath);
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.length).toBeGreaterThan(0);

    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const badServers = await augmentAdapter.validateConfig(configPath);
    expect(badServers.valid).toBe(false);
    expect(badServers.errors[0]).toContain('mcpServers');
  });
});
