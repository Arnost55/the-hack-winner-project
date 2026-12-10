import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildCursorEntry,
  cursorAdapter,
  mergeCursorMcpJson,
  removeCursorMcpEntry,
} from '../src/adapters/cursor.js';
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

/** v1 emits no env/headers values: no `${env:...}` interpolation, no envFile, ever. */
function expectNoEnvRefs(content: string): void {
  expect(content).not.toContain('${env:');
  expect(content).not.toContain('envFile');
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-cursor-test-'));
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
  it('maps skillsDir and mcpConfigPath per scope (both scopes are files)', () => {
    expect(cursorAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.cursor', 'skills'));
    expect(cursorAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.cursor', 'skills'));
    expect(cursorAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.cursor', 'mcp.json'),
    );
    expect(cursorAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.cursor', 'mcp.json'));
  });

  it('detects only when ~/.cursor/skills exists, not from ~/.cursor alone', async () => {
    expect((await cursorAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.cursor'), { recursive: true });
    expect((await cursorAdapter.detect(userCtx)).detected).toBe(false);
    const skillsDir = join(homeDir, '.cursor', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await cursorAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('exposes id "cursor" and displayName "Cursor"', () => {
    expect(cursorAdapter.id).toBe('cursor');
    expect(cursorAdapter.displayName).toBe('Cursor');
  });
});

describe('buildCursorEntry', () => {
  it('maps a remote entry (context7) to { url } with NO type key', () => {
    const entry = buildCursorEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(entry).not.toHaveProperty('type');
    expect('type' in entry).toBe(false);
    expect(entry).not.toHaveProperty('envFile');
    expectNoEnvRefs(JSON.stringify(entry));
  });

  it('maps a stdio entry (playwright) to { type: "stdio", command: "npx", args }', () => {
    const entry = buildCursorEntry(playwright);
    expect(entry).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
    expect(entry['type']).toBe('stdio');
    expect(entry).not.toHaveProperty('envFile');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildCursorEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeCursorMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildCursorEntry(context7);
    const { content, changed } = mergeCursorMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
    expectNoEnvRefs(content);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildCursorEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildCursorEntry(context7);
    const { content, changed } = mergeCursorMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildCursorEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
    expectNoEnvRefs(content);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildCursorEntry(context7);
    const first = mergeCursorMcpJson(null, 'context7', entry);
    const second = mergeCursorMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    const { changed } = mergeCursorMcpJson(existingText, 'context7', buildCursorEntry(context7));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeCursorMcpJson(existingText, 'context7', buildCursorEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildCursorEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeCursorMcpJson(
      '{"other": 1}\n',
      'context7',
      buildCursorEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildCursorEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeCursorMcpJson('{ not json', 'context7', buildCursorEntry(context7)),
    ).toThrow('Existing .cursor/mcp.json is not valid JSON; refusing to plan an overwrite');
  });
});

describe('removeCursorMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildCursorEntry(context7),
          playwright: buildCursorEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeCursorMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildCursorEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"type":"stdio"}}}\n';
    const { content, removed } = removeCursorMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"other":1}\n';
    const { content, removed } = removeCursorMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeCursorMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project .cursor/mcp.json for a remote entry, url only, no type/envFile', () => {
    const actions = cursorAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.cursor', 'mcp.json'));
    expect(action.baseHash).toBeNull();
    const parsed = JSON.parse(action.content) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(parsed.mcpServers['context7']).not.toHaveProperty('type');
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expectNoEnvRefs(action.content);
  });

  it('writes the stdio shape (type: "stdio") for playwright', () => {
    const actions = cursorAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
    expectNoEnvRefs(action.content);
  });

  it('writes a fresh user-scope ~/.cursor/mcp.json (file write, never a run-command)', () => {
    const actions = cursorAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.cursor', 'mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildCursorEntry(context7) } }, null, 2)}\n`,
    );
    const actions = cursorAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing .cursor/mcp.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(join(projectRoot, '.cursor', 'mcp.json'), '{ broken');
    expect(() => cursorAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing .cursor/mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries (both scopes)', () => {
    for (const ctx of [projectCtx, userCtx]) {
      const actions = cursorAdapter.planMcpInstall(ctx, stripe);
      expect(actions).toHaveLength(1);
      expect(actions[0]?.type).toBe('warn');
      expect(warnMessages(actions)[0]).toContain('roadmap');
    }
  });

  it('chains installs through the overlay: second plan merges pending content, baseHash hashes the overlay', () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    const first = writeFileAction(cursorAdapter.planMcpInstall(projectCtx, context7));
    expect(first.baseHash).toBeNull();

    // Caller accumulates the not-yet-written content and re-plans against it.
    const overlay = new Map<string, string>([[configPath, first.content]]);
    const second = writeFileAction(cursorAdapter.planMcpInstall(projectCtx, playwright, overlay));
    expect(second.path).toBe(configPath);
    // Overlay-based plan's baseHash hashes the overlay content, not disk
    // (nothing is on disk yet) — callers restoring the disk baseHash rely on
    // this documented semantic.
    expect(second.baseHash).toBe(sha256Text(first.content));
    const parsed = JSON.parse(second.content) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed.mcpServers).sort()).toEqual(['context7', 'playwright']);
    expect(parsed.mcpServers['context7']).toEqual(buildCursorEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildCursorEntry(playwright));

    // Re-planning the same entry against the overlay is warn-only.
    const overlay2 = new Map<string, string>([[configPath, second.content]]);
    const again = cursorAdapter.planMcpInstall(projectCtx, context7, overlay2);
    expect(again.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(again)[0]).toContain('already up to date');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = cursorAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.cursor', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');

    const userActions = cursorAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(writeFileAction(userActions).path).toBe(
      join(homeDir, '.cursor', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.cursor', 'skills', 'demo-skill');
    expect(cursorAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(cursorAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Cursor skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project config without warning when unmodified', () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildCursorEntry(context7),
            playwright: buildCursorEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = cursorAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildCursorEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
    expectNoEnvRefs(action.content);
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { context7: { url: 'https://user-edited.example.com/mcp' } },
      }),
    );
    const actions = cursorAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when mcp.json is missing or the entry is absent', () => {
    expect(cursorAdapter.planRemoveMcp(projectCtx, context7)).toHaveLength(1);
    expect(cursorAdapter.planRemoveMcp(projectCtx, context7)[0]?.type).toBe('warn');

    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { playwright: buildCursorEntry(playwright) } }),
    );
    const actions = cursorAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('removes from the user-scope ~/.cursor/mcp.json as a file write', () => {
    const configPath = join(homeDir, '.cursor', 'mcp.json');
    mkdirSync(join(homeDir, '.cursor'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildCursorEntry(context7) } }),
    );
    const actions = cursorAdapter.planRemoveMcp(userCtx, context7);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
  });

  it('chains removals through the overlay', () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildCursorEntry(context7),
          playwright: buildCursorEntry(playwright),
        },
      }),
    );
    const first = writeFileAction(cursorAdapter.planRemoveMcp(projectCtx, context7));
    const overlay = new Map<string, string>([[configPath, first.content]]);
    const second = writeFileAction(cursorAdapter.planRemoveMcp(projectCtx, playwright, overlay));
    expect(second.baseHash).toBe(sha256Text(first.content));
    expect(JSON.parse(second.content)).toEqual({ mcpServers: {} });
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.cursor', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildCursorEntry(context7),
          playwright: buildCursorEntry(playwright),
        },
      }),
    );

    const installed = await cursorAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and servers from ~/.cursor', async () => {
    mkdirSync(join(homeDir, '.cursor', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.cursor', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { context7: buildCursorEntry(context7) } }),
    );
    const installed = await cursorAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await cursorAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(join(projectRoot, '.cursor', 'mcp.json'), '{ broken');
    expect((await cursorAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildCursorEntry(context7) } }),
    );
    expect(await cursorAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no servers configured)', async () => {
    expect(await cursorAdapter.validateConfig(join(projectRoot, '.cursor', 'mcp.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await cursorAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.cursor', 'mcp.json');
    mkdirSync(join(projectRoot, '.cursor'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await cursorAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
