import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildTraeEntry,
  mergeTraeMcpJson,
  removeTraeMcpEntry,
  traeAdapter,
} from '../src/adapters/trae.js';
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

function projectMcpPath(projectRoot: string): string {
  return join(projectRoot, '.trae', 'mcp.json');
}

function seedProjectMcp(projectRoot: string, doc: unknown): string {
  const path = projectMcpPath(projectRoot);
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-trae-test-'));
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
  it('has id "trae" and displayName "Trae"', () => {
    expect(traeAdapter.id).toBe('trae');
    expect(traeAdapter.displayName).toBe('Trae');
  });

  it('maps skillsDir for both scopes', () => {
    expect(traeAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.trae', 'skills'));
    expect(traeAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.trae', 'skills'));
  });

  it('gives the project MCP path and null for user scope', () => {
    expect(traeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.trae', 'mcp.json'));
    expect(traeAdapter.mcpConfigPath(userCtx)).toBeNull();
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await traeAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.trae config directory alone', async () => {
    mkdirSync(join(homeDir, '.trae'), { recursive: true });
    expect((await traeAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact ~/.trae/skills path', async () => {
    const path = join(homeDir, '.trae', 'skills');
    mkdirSync(path, { recursive: true });
    const result = await traeAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });

  it('detects the project .trae/mcp.json path', async () => {
    const path = seedProjectMcp(projectRoot, { mcpServers: {} });
    const result = await traeAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });
});

describe('buildTraeEntry', () => {
  it('maps a stdio entry to the exact { command, args } shape', () => {
    const entry = buildTraeEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry)).toEqual(['command', 'args']);
    for (const forbidden of ['type', 'env', 'headers', 'timeout', 'url']) {
      expect(entry).not.toHaveProperty(forbidden);
    }
  });

  it('maps a remote entry to { url } only', () => {
    const entry = buildTraeEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
    for (const forbidden of ['type', 'env', 'headers', 'timeout', 'command', 'args']) {
      expect(entry).not.toHaveProperty(forbidden);
    }
    expect(JSON.stringify(entry)).not.toContain('${');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildTraeEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeTraeMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildTraeEntry(context7);
    const { content, changed } = mergeTraeMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildTraeEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildTraeEntry(context7);
    const { content, changed } = mergeTraeMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildTraeEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildTraeEntry(context7);
    const first = mergeTraeMcpJson(null, 'context7', entry);
    const second = mergeTraeMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(mergeTraeMcpJson(existingText, 'context7', buildTraeEntry(context7)).changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeTraeMcpJson(existingText, 'context7', buildTraeEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildTraeEntry(context7));
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeTraeMcpJson('{ not json', 'context7', buildTraeEntry(context7))).toThrow(
      'Existing Trae mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });
});

describe('removeTraeMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildTraeEntry(context7),
          playwright: buildTraeEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeTraeMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildTraeEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeTraeMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeTraeMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  it('writes a fresh .trae/mcp.json at the exact path for a remote entry', () => {
    const actions = traeAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.trae', 'mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
  });

  it('writes the stdio shape for playwright', () => {
    const action = writeFileAction(traeAdapter.planMcpInstall(projectCtx, playwright));
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
  });

  it('copies the on-disk baseHash when updating an existing file', () => {
    seedProjectMcp(projectRoot, { mcpServers: { 'other': { url: 'https://x.example/mcp' } } });
    const action = writeFileAction(traeAdapter.planMcpInstall(projectCtx, context7));
    expect(action.baseHash).toMatch(/^[0-9a-f]{64}$/);
    const parsed = JSON.parse(action.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['other']).toEqual({ url: 'https://x.example/mcp' });
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    seedProjectMcp(projectRoot, { mcpServers: { context7: buildTraeEntry(context7) } });
    const actions = traeAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing .trae/mcp.json is invalid JSON', () => {
    const path = projectMcpPath(projectRoot);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{ broken');
    expect(() => traeAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing Trae mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = traeAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains through the overlay when planning sequential project installs', () => {
    const path = projectMcpPath(projectRoot);
    const first = traeAdapter.planMcpInstall(projectCtx, context7);
    const firstAction = writeFileAction(first, path);
    const overlay = new Map<string, string>([[path, firstAction.content]]);

    const second = traeAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, path);
    const parsed = JSON.parse(secondAction.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildTraeEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildTraeEntry(playwright));
    // Overlay-based baseHash hashes the overlay content, not the (absent) disk file.
    expect(secondAction.baseHash).not.toBeNull();
    expect(secondAction.baseHash).not.toBe(firstAction.baseHash);
  });
});

describe('planMcpInstall user scope (warn-only)', () => {
  it('plans zero writes and warns that global MCP is Settings-UI managed', () => {
    const actions = traeAdapter.planMcpInstall(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    expect(warnMessages(actions)[0]).toContain(
      "global MCP is configured through Trae's Settings UI; hackkit cannot safely target it",
    );
    expect(traeAdapter.mcpConfigPath(userCtx)).toBeNull();
    // Nothing was written into the home tree.
    expect(existsSync(join(homeDir, '.trae'))).toBe(false);
  });

  it('also plans zero writes for stdio entries at user scope', () => {
    const actions = traeAdapter.planMcpInstall(userCtx, playwright);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain("Trae's Settings UI");
  });
});

describe('planSkillInstall (skills work at both scopes)', () => {
  it('writes files under the project skills dir', () => {
    const actions = traeAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.trae', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('still writes a user-scope skill install (skills are not MCP)', () => {
    const actions = traeAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.trae', 'skills', 'demo-skill', 'SKILL.md'));
    expect(action.baseHash).toBeNull();
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(projectRoot, '.trae', 'skills', 'demo-skill');
    expect(traeAdapter.planRemoveSkill(projectCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(traeAdapter.planRemoveSkill(projectCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Trae skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from the project file without warning when unmodified', () => {
    const configPath = seedProjectMcp(projectRoot, {
      mcpServers: {
        context7: buildTraeEntry(context7),
        playwright: buildTraeEntry(playwright),
      },
    });
    const actions = traeAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildTraeEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    seedProjectMcp(projectRoot, {
      mcpServers: { context7: { url: 'https://user-edited.example.com/mcp' } },
    });
    const actions = traeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when the project file is missing or the entry is absent', () => {
    expect(traeAdapter.planRemoveMcp(projectCtx, context7)).toHaveLength(1);
    expect(traeAdapter.planRemoveMcp(projectCtx, context7)[0]?.type).toBe('warn');

    seedProjectMcp(projectRoot, { mcpServers: { playwright: buildTraeEntry(playwright) } });
    const actions = traeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('is warn-only at user scope', () => {
    const actions = traeAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain("Trae's Settings UI");
  });
});

describe('readInstalled', () => {
  it('finds project-scope skill dirs and mcpServers keys', async () => {
    const skillsBase = join(projectRoot, '.trae', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    seedProjectMcp(projectRoot, {
      mcpServers: {
        context7: buildTraeEntry(context7),
        playwright: buildTraeEntry(playwright),
      },
    });

    const installed = await traeAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills while reporting no user-scope mcpServers', async () => {
    mkdirSync(join(homeDir, '.trae', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.trae', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    seedProjectMcp(projectRoot, { mcpServers: { context7: buildTraeEntry(context7) } });

    const installed = await traeAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await traeAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    const path = projectMcpPath(projectRoot);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{ broken');
    expect((await traeAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = seedProjectMcp(projectRoot, {
      mcpServers: { context7: buildTraeEntry(context7) },
    });
    expect(await traeAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid', async () => {
    expect(await traeAdapter.validateConfig(projectMcpPath(projectRoot))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = projectMcpPath(projectRoot);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await traeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = seedProjectMcp(projectRoot, { mcpServers: ['context7'] });
    const result = await traeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
