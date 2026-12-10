import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  antigravityAdapter,
  buildAntigravityEntry,
  mergeAntigravityMcpJson,
  removeAntigravityMcpEntry,
} from '../src/adapters/antigravity.js';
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

function actionPaths(actions: PlanAction[]): string[] {
  return actions.flatMap((a) =>
    a.type === 'write-file' || a.type === 'delete-dir' ? [a.path] : [],
  );
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-antigravity-test-'));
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
    expect(antigravityAdapter.skillsDir(userCtx)).toBe(
      join(homeDir, '.gemini', 'config', 'skills'),
    );
    expect(antigravityAdapter.skillsDir(projectCtx)).toBe(
      join(projectRoot, '.agents', 'skills'),
    );
    expect(antigravityAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    );
    expect(antigravityAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.agents', 'mcp_config.json'),
    );
  });

  it('reports id antigravity and displayName Antigravity CLI', () => {
    expect(antigravityAdapter.id).toBe('antigravity');
    expect(antigravityAdapter.displayName).toBe('Antigravity CLI');
  });

  it('is not detected in a fresh home', async () => {
    expect((await antigravityAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.gemini/antigravity-cli or ~/.gemini/config directories alone', async () => {
    mkdirSync(join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true });
    expect((await antigravityAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects via ~/.gemini/config/skills and names it in the detail', async () => {
    const skillsDir = join(homeDir, '.gemini', 'config', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await antigravityAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects via ~/.gemini/config/mcp_config.json and names it in the detail', async () => {
    const configPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
    mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true });
    writeFileSync(configPath, '{}\n');
    const result = await antigravityAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('buildAntigravityEntry', () => {
  it('maps a remote entry (context7) to { serverUrl } only — no url/httpUrl/type/transport keys', () => {
    const entry = buildAntigravityEntry(context7);
    expect(entry).toEqual({ serverUrl: 'https://mcp.context7.com/mcp' });
    const keys = Object.keys(entry);
    expect(keys).toContain('serverUrl');
    expect(keys).not.toContain('url');
    expect(keys).not.toContain('httpUrl');
    expect(keys).not.toContain('type');
    expect(keys).not.toContain('transport');
  });

  it('maps a stdio entry (playwright) to { command, args } only — no type/transport/serverUrl keys', () => {
    const entry = buildAntigravityEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    const keys = Object.keys(entry);
    expect(keys).not.toContain('type');
    expect(keys).not.toContain('transport');
    expect(keys).not.toContain('serverUrl');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildAntigravityEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeAntigravityMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildAntigravityEntry(context7);
    const { content, changed } = mergeAntigravityMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildAntigravityEntry(playwright),
          'user-added': { serverUrl: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildAntigravityEntry(context7);
    const { content, changed } = mergeAntigravityMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildAntigravityEntry(playwright));
    expect(servers['user-added']).toEqual({ serverUrl: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildAntigravityEntry(context7);
    const first = mergeAntigravityMcpJson(null, 'context7', entry);
    const second = mergeAntigravityMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { playwright: { args: ['@playwright/mcp@0.0.86'], command: 'npx' } },
    });
    const { changed } = mergeAntigravityMcpJson(
      existingText,
      'playwright',
      buildAntigravityEntry(playwright),
    );
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { serverUrl: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeAntigravityMcpJson(
      existingText,
      'context7',
      buildAntigravityEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildAntigravityEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeAntigravityMcpJson(
      '{"other": 1}\n',
      'context7',
      buildAntigravityEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildAntigravityEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeAntigravityMcpJson('{ not json', 'context7', buildAntigravityEntry(context7)),
    ).toThrow('Existing mcp_config.json is not valid JSON; refusing to plan an overwrite');
  });
});

describe('removeAntigravityMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildAntigravityEntry(context7),
          playwright: buildAntigravityEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeAntigravityMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildAntigravityEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeAntigravityMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"other":1}\n';
    const { content, removed } = removeAntigravityMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeAntigravityMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  it('writes a fresh .agents/mcp_config.json for a remote entry with a redacted diff', () => {
    const actions = antigravityAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.agents', 'mcp_config.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { serverUrl: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    const entry = (JSON.parse(action.content) as { mcpServers: Record<string, Record<string, unknown>> })
      .mcpServers['context7'];
    if (!entry) throw new Error('Expected a context7 entry in planned content');
    expect(Object.keys(entry)).not.toContain('url');
    expect(Object.keys(entry)).not.toContain('httpUrl');
  });

  it('writes the stdio shape for playwright', () => {
    const actions = antigravityAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildAntigravityEntry(context7) } }, null, 2)}\n`,
    );
    const actions = antigravityAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([
      expect.stringContaining('already up to date'),
    ]);
  });

  it('throws when the existing mcp_config.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(join(projectRoot, '.agents', 'mcp_config.json'), '{ broken');
    expect(() => antigravityAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing mcp_config.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = antigravityAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planMcpInstall user scope', () => {
  it('writes ~/.gemini/config/mcp_config.json as a file (never a run-command)', () => {
    const actions = antigravityAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.gemini', 'config', 'mcp_config.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { serverUrl: 'https://mcp.context7.com/mcp' } },
    });
  });

  it('writes the stdio shape at user scope too', () => {
    const actions = antigravityAdapter.planMcpInstall(userCtx, playwright);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.gemini', 'config', 'mcp_config.json'));
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('still warns (no write) for roadmap entries at user scope', () => {
    const actions = antigravityAdapter.planMcpInstall(userCtx, stripe);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('overlay chaining', () => {
  it('chains installs through the overlay so both servers land in one document', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    const first = antigravityAdapter.planMcpInstall(projectCtx, context7);
    const overlay = new Map<string, string>([
      [configPath, writeFileAction(first, configPath).content],
    ]);
    const second = antigravityAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const action = writeFileAction(second, configPath);
    const parsed = JSON.parse(action.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildAntigravityEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildAntigravityEntry(playwright));
  });

  it('reports unchanged when re-planning the same entry against the overlay', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    const first = antigravityAdapter.planMcpInstall(projectCtx, context7);
    const overlay = new Map<string, string>([
      [configPath, writeFileAction(first, configPath).content],
    ]);
    const second = antigravityAdapter.planMcpInstall(projectCtx, context7, overlay);
    expect(second.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(second)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('chains removals through the overlay down to an empty mcpServers object', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildAntigravityEntry(context7),
          playwright: buildAntigravityEntry(playwright),
        },
      }),
    );
    const first = antigravityAdapter.planRemoveMcp(projectCtx, context7);
    const overlay = new Map<string, string>([
      [configPath, writeFileAction(first, configPath).content],
    ]);
    const second = antigravityAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const action = writeFileAction(second, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = antigravityAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(
      join(projectRoot, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('writes user-scope skills under the primary ~/.gemini/config/skills root', () => {
    const actions = antigravityAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    const action = writeFileAction(actions);
    expect(action.path).toBe(
      join(homeDir, '.gemini', 'config', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.gemini', 'config', 'skills', 'demo-skill');
    expect(antigravityAdapter.planRemoveSkill(userCtx, 'demo-skill')).toHaveLength(1);
    expect(antigravityAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(antigravityAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Antigravity CLI skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project mcp_config.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildAntigravityEntry(context7),
            playwright: buildAntigravityEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = antigravityAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildAntigravityEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('removes the entry from the user-scope mcp_config.json when unmodified', () => {
    const configPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
    mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildAntigravityEntry(context7) } }),
    );
    const actions = antigravityAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
    expect(warnMessages(actions)).toEqual([]);
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { context7: { serverUrl: 'https://user-edited.example.com/mcp' } },
      }),
    );
    const actions = antigravityAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when mcp_config.json is missing', () => {
    const actions = antigravityAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { playwright: buildAntigravityEntry(playwright) } }),
    );
    const actions = antigravityAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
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

    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildAntigravityEntry(context7),
          playwright: buildAntigravityEntry(playwright),
        },
      }),
    );

    const installed = await antigravityAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills from the primary root and mcp keys from the user config', async () => {
    mkdirSync(join(homeDir, '.gemini', 'config', 'skills', 'gamma'), { recursive: true });
    writeFileSync(
      join(homeDir, '.gemini', 'config', 'skills', 'gamma', 'SKILL.md'),
      '# Gamma',
    );
    // Documented limitation: the other user roots are not scanned, so a skill
    // living only under ~/.gemini/skills is not reported as installed.
    mkdirSync(join(homeDir, '.gemini', 'skills', 'delta'), { recursive: true });
    writeFileSync(join(homeDir, '.gemini', 'skills', 'delta', 'SKILL.md'), '# Delta');

    mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { context7: buildAntigravityEntry(context7) } }),
    );

    const installed = await antigravityAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await antigravityAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(join(projectRoot, '.agents', 'mcp_config.json'), '{ broken');
    expect((await antigravityAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildAntigravityEntry(context7) } }),
    );
    expect(await antigravityAdapter.validateConfig(configPath)).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('treats an absent file as valid (no servers configured)', async () => {
    expect(
      await antigravityAdapter.validateConfig(
        join(projectRoot, '.agents', 'mcp_config.json'),
      ),
    ).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await antigravityAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.agents', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.agents'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await antigravityAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});

describe('never writes settings.json', () => {
  it('plans no settings.json path (and no ~/.gemini/skills path) in any scope', () => {
    const plans: PlanAction[][] = [
      antigravityAdapter.planMcpInstall(projectCtx, context7),
      antigravityAdapter.planMcpInstall(userCtx, playwright),
      antigravityAdapter.planSkillInstall(userCtx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]),
      antigravityAdapter.planSkillInstall(projectCtx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]),
      antigravityAdapter.planRemoveMcp(projectCtx, context7),
      antigravityAdapter.planRemoveMcp(userCtx, playwright),
      antigravityAdapter.planRemoveSkill(userCtx, 'demo-skill'),
    ];
    const neverSkillsRoot = join(homeDir, '.gemini', 'skills');
    for (const actions of plans) {
      for (const path of actionPaths(actions)) {
        expect(path).not.toContain('settings.json');
        expect(path.startsWith(neverSkillsRoot)).toBe(false);
      }
    }
  });
});
