import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildWarpEntry,
  mergeWarpMcpJson,
  removeWarpMcpEntry,
  warpAdapter,
} from '../src/adapters/warp.js';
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-warp-test-'));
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
  it('maps skillsDir to .agents/skills and mcpConfigPath to .warp/.mcp.json per scope', () => {
    expect(warpAdapter.id).toBe('warp');
    expect(warpAdapter.displayName).toBe('Warp');
    expect(warpAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.agents', 'skills'));
    expect(warpAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.agents', 'skills'));
    expect(warpAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.warp', '.mcp.json'));
    expect(warpAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.warp', '.mcp.json'));
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await warpAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.warp config directory alone', async () => {
    mkdirSync(join(homeDir, '.warp'), { recursive: true });
    expect((await warpAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the shared .agents/skills tree alone', async () => {
    mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });
    expect((await warpAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact .warp/.mcp.json path', async () => {
    const path = join(homeDir, '.warp', '.mcp.json');
    mkdirSync(join(homeDir, '.warp'), { recursive: true });
    writeFileSync(path, '{"mcpServers":{}}\n');
    const result = await warpAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });
});

describe('buildWarpEntry', () => {
  it('maps a remote entry (context7) to url only, with no type key', () => {
    expect(buildWarpEntry(context7)).toEqual({ url: 'https://mcp.context7.com/mcp' });
  });

  it('maps a stdio entry (playwright) to { command, args } with no type key', () => {
    expect(buildWarpEntry(playwright)).toEqual({
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
  });

  it('never emits type/env/working_directory/headers keys', () => {
    for (const mcp of [context7, playwright]) {
      const entry = buildWarpEntry(mcp);
      expect(Object.keys(entry).sort()).not.toContain('type');
      expect(entry).not.toHaveProperty('env');
      expect(entry).not.toHaveProperty('working_directory');
      expect(entry).not.toHaveProperty('headers');
      expect(JSON.stringify(entry)).not.toContain('${');
    }
  });

  it('throws for roadmap entries', () => {
    expect(() => buildWarpEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeWarpMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildWarpEntry(context7);
    const { content, changed } = mergeWarpMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildWarpEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildWarpEntry(context7);
    const { content, changed } = mergeWarpMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildWarpEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildWarpEntry(context7);
    const first = mergeWarpMcpJson(null, 'context7', entry);
    const second = mergeWarpMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    const { changed } = mergeWarpMcpJson(existingText, 'context7', buildWarpEntry(context7));
    expect(changed).toBe(false);
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeWarpMcpJson('{"other": 1}\n', 'context7', buildWarpEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildWarpEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeWarpMcpJson('{ not json', 'context7', buildWarpEntry(context7))).toThrow(
      'Existing Warp .mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });
});

describe('removeWarpMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildWarpEntry(context7),
          playwright: buildWarpEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeWarpMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildWarpEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx","args":[]}}}\n';
    const { content, removed } = removeWarpMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeWarpMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes .warp/.mcp.json at project scope and warns about manual approval', () => {
    const actions = warpAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.warp', '.mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    const warnings = warnMessages(actions);
    expect(warnings.some((m) => m.includes('manual approval'))).toBe(true);
    expect(warnings.some((m) => m.includes('project-scoped'))).toBe(true);
  });

  it('writes the stdio shape for playwright', () => {
    const actions = warpAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
  });

  it('writes .warp/.mcp.json at user scope without an approval warning', () => {
    const actions = warpAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.warp', '.mcp.json'));
    expect(warnMessages(actions)).toEqual([]);
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.warp', '.mcp.json');
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildWarpEntry(context7) } }, null, 2)}\n`,
    );
    const actions = warpAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('already up to date');
  });

  it('returns a warn-only plan (no approval warning) when up to date at user scope', () => {
    const configPath = join(homeDir, '.warp', '.mcp.json');
    mkdirSync(join(homeDir, '.warp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildWarpEntry(context7) } }, null, 2)}\n`,
    );
    const actions = warpAdapter.planMcpInstall(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('already up to date');
  });

  it('throws when the existing .mcp.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(join(projectRoot, '.warp', '.mcp.json'), '{ broken');
    expect(() => warpAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing Warp .mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = warpAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains plans through an overlay map instead of stale disk content', () => {
    const configPath = join(projectRoot, '.warp', '.mcp.json');
    const first = warpAdapter.planMcpInstall(projectCtx, context7);
    const firstWrite = writeFileAction(first);
    const overlay = new Map<string, string>([[configPath, firstWrite.content]]);

    const second = warpAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondWrite = writeFileAction(second);
    expect(secondWrite.path).toBe(configPath);
    expect(JSON.parse(secondWrite.content)).toEqual({
      mcpServers: {
        context7: buildWarpEntry(context7),
        playwright: buildWarpEntry(playwright),
      },
    });
    // baseHash is the overlay content's hash, per the overlay contract.
    expect(secondWrite.baseHash).not.toBeNull();
    expect(secondWrite.baseHash).not.toBe(firstWrite.baseHash);
    // Disk was never written: a fresh plan still sees an absent config.
    const fresh = writeFileAction(warpAdapter.planMcpInstall(projectCtx, context7));
    expect(fresh.baseHash).toBeNull();
    expect(JSON.parse(fresh.content)).toEqual({
      mcpServers: { context7: buildWarpEntry(context7) },
    });
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under .agents/skills/<id>/ with null baseHash when absent', () => {
    const actions = warpAdapter.planSkillInstall(projectCtx, skill, [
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

  it('writes user-scope skills under <homeDir>/.agents/skills', () => {
    const actions = warpAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(writeFileAction(actions).path).toBe(
      join(homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.agents', 'skills', 'demo-skill');
    expect(warpAdapter.planRemoveSkill(userCtx, 'demo-skill')).toHaveLength(1);
    expect(warpAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(warpAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Warp skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from the project .warp/.mcp.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.warp', '.mcp.json');
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildWarpEntry(context7),
            playwright: buildWarpEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = warpAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildWarpEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(homeDir, '.warp', '.mcp.json');
    mkdirSync(join(homeDir, '.warp'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { context7: { url: 'https://user-edited.example.com/mcp' } },
      }),
    );
    const actions = warpAdapter.planRemoveMcp(userCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when the config file is missing', () => {
    const actions = warpAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.warp', '.mcp.json'),
      JSON.stringify({ mcpServers: { playwright: buildWarpEntry(playwright) } }),
    );
    const actions = warpAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('chains removals through an overlay map', () => {
    const configPath = join(projectRoot, '.warp', '.mcp.json');
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildWarpEntry(context7),
            playwright: buildWarpEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const first = warpAdapter.planRemoveMcp(projectCtx, context7);
    const firstWrite = writeFileAction(first);
    const overlay = new Map<string, string>([[configPath, firstWrite.content]]);
    const second = warpAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const secondWrite = writeFileAction(second);
    expect(JSON.parse(secondWrite.content)).toEqual({ mcpServers: {} });
    expect(warnMessages(second)).toEqual([]);
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.agents', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.warp', '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildWarpEntry(context7),
          playwright: buildWarpEntry(playwright),
        },
      }),
    );

    const installed = await warpAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope state from <homeDir>/.warp/.mcp.json and .agents/skills', async () => {
    mkdirSync(join(homeDir, '.agents', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.agents', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    mkdirSync(join(homeDir, '.warp'), { recursive: true });
    writeFileSync(
      join(homeDir, '.warp', '.mcp.json'),
      JSON.stringify({ mcpServers: { context7: buildWarpEntry(context7) } }),
    );
    const installed = await warpAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await warpAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(join(projectRoot, '.warp', '.mcp.json'), '{ broken');
    expect((await warpAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.warp', '.mcp.json');
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildWarpEntry(context7) } }),
    );
    expect(await warpAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid', async () => {
    expect(await warpAdapter.validateConfig(join(projectRoot, '.warp', '.mcp.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON and a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.warp', '.mcp.json');
    mkdirSync(join(projectRoot, '.warp'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const invalid = await warpAdapter.validateConfig(configPath);
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.length).toBeGreaterThan(0);

    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const badShape = await warpAdapter.validateConfig(configPath);
    expect(badShape.valid).toBe(false);
    expect(badShape.errors[0]).toContain('mcpServers');
  });
});
