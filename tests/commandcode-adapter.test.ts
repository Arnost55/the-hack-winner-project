import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildCommandCodeEntry,
  commandCodeAdapter,
  mergeCommandCodeMcpJson,
  removeCommandCodeMcpEntry,
} from '../src/adapters/commandcode.js';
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-commandcode-test-'));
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
    expect(commandCodeAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.commandcode', 'skills'));
    expect(commandCodeAdapter.skillsDir(projectCtx)).toBe(
      join(projectRoot, '.commandcode', 'skills'),
    );
    expect(commandCodeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.mcp.json'));
    expect(commandCodeAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.commandcode', 'mcp.json'),
    );
  });

  it('detects only when ~/.commandcode/mcp.json exists, not from ~/.commandcode alone', async () => {
    expect((await commandCodeAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.commandcode'), { recursive: true });
    expect((await commandCodeAdapter.detect(userCtx)).detected).toBe(false);
    const mcpConfigPath = join(homeDir, '.commandcode', 'mcp.json');
    writeFileSync(mcpConfigPath, '{}\n');
    const result = await commandCodeAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(mcpConfigPath);
  });
});

describe('buildCommandCodeEntry', () => {
  it('maps a remote entry (context7) to { transport: "http", url } with no type key and no sse', () => {
    const entry = buildCommandCodeEntry(context7);
    expect(entry).toEqual({ transport: 'http', url: 'https://mcp.context7.com/mcp' });
    expect(entry).not.toHaveProperty('type');
    expect(JSON.stringify(entry)).not.toContain('sse');
  });

  it('maps a stdio entry (playwright) to { transport: "stdio", command: "npx", args } with no type key and no sse', () => {
    const entry = buildCommandCodeEntry(playwright);
    expect(entry).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
    });
    expect(entry).not.toHaveProperty('type');
    expect(JSON.stringify(entry)).not.toContain('sse');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildCommandCodeEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeCommandCodeMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildCommandCodeEntry(context7);
    const { content, changed } = mergeCommandCodeMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildCommandCodeEntry(playwright),
          'user-added': { transport: 'http', url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildCommandCodeEntry(context7);
    const { content, changed } = mergeCommandCodeMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildCommandCodeEntry(playwright));
    expect(servers['user-added']).toEqual({ transport: 'http', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildCommandCodeEntry(context7);
    const first = mergeCommandCodeMcpJson(null, 'context7', entry);
    const second = mergeCommandCodeMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeCommandCodeMcpJson('{ not json', 'context7', buildCommandCodeEntry(context7)),
    ).toThrow(/not valid JSON/);
  });
});

describe('removeCommandCodeMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildCommandCodeEntry(context7),
          playwright: buildCommandCodeEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeCommandCodeMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildCommandCodeEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"transport":"stdio"}}}\n';
    const { content, removed } = removeCommandCodeMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
    const noServers = removeCommandCodeMcpEntry('{"other":1}\n', 'context7');
    expect(noServers.removed).toBe(false);
    expect(noServers.content).toBe('{"other":1}\n');
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeCommandCodeMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes project .mcp.json with transport shape and a trust warn', () => {
    const actions = commandCodeAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, join(projectRoot, '.mcp.json'));
    expect(action.path).toBe(join(projectRoot, '.mcp.json'));
    expect(action.baseHash).toBeNull();
    const parsed = JSON.parse(action.content) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed).toEqual({
      mcpServers: { context7: { transport: 'http', url: 'https://mcp.context7.com/mcp' } },
    });
    expect(parsed.mcpServers['context7']).not.toHaveProperty('type');
    expect(action.content).not.toContain('sse');
    expect(action.content).not.toContain('${');
    expect(action.redactedDiff).toContain('context7');
    expect(warnMessages(actions).some((m) => m.toLowerCase().includes('trust'))).toBe(true);
  });

  it('writes user ~/.commandcode/mcp.json with no trust warn', () => {
    const actions = commandCodeAdapter.planMcpInstall(userCtx, playwright);
    const action = writeFileAction(actions, join(homeDir, '.commandcode', 'mcp.json'));
    expect(action.path).toBe(join(homeDir, '.commandcode', 'mcp.json'));
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { transport: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
    expect(warnMessages(actions).some((m) => m.toLowerCase().includes('trust'))).toBe(false);
  });

  it('returns a warn-only plan (plus trust warn) when already up to date', () => {
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      `${JSON.stringify({ mcpServers: { context7: buildCommandCodeEntry(context7) } }, null, 2)}\n`,
    );
    const actions = commandCodeAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('already up to date');
  });

  it('throws when the existing config is invalid JSON', () => {
    writeFileSync(join(projectRoot, '.mcp.json'), '{ broken');
    expect(() => commandCodeAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      /not valid JSON/,
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = commandCodeAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains two installs through the overlay: second merges against first content', () => {
    const configPath = join(projectRoot, '.mcp.json');
    const first = writeFileAction(
      commandCodeAdapter.planMcpInstall(projectCtx, context7),
      configPath,
    );
    expect(first.baseHash).toBeNull();
    const overlay = new Map<string, string>([[configPath, first.content]]);
    const second = writeFileAction(
      commandCodeAdapter.planMcpInstall(projectCtx, playwright, overlay),
      configPath,
    );
    expect(second.baseHash).toBe(sha256Text(first.content));
    const parsed = JSON.parse(second.content) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers['context7']).toEqual(buildCommandCodeEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildCommandCodeEntry(playwright));
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = commandCodeAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(
      join(projectRoot, '.commandcode', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.commandcode', 'skills', 'demo-skill');
    expect(commandCodeAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(commandCodeAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Command Code skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes from project .mcp.json preserving others, without warning when unmodified', () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildCommandCodeEntry(context7),
            playwright: buildCommandCodeEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = commandCodeAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildCommandCodeEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('removes from user ~/.commandcode/mcp.json preserving others', () => {
    const configPath = join(homeDir, '.commandcode', 'mcp.json');
    mkdirSync(join(homeDir, '.commandcode'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildCommandCodeEntry(context7),
          playwright: buildCommandCodeEntry(playwright),
        },
      }),
    );
    const actions = commandCodeAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(action.path).toBe(configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildCommandCodeEntry(playwright) },
    });
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: { transport: 'http', url: 'https://user-edited.example.com/mcp' },
        },
      }),
    );
    const actions = commandCodeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warn-only no-op when file missing or entry absent (both scopes)', () => {
    expect(commandCodeAdapter.planRemoveMcp(projectCtx, context7)).toHaveLength(1);
    expect(commandCodeAdapter.planRemoveMcp(projectCtx, context7)[0]?.type).toBe('warn');
    expect(commandCodeAdapter.planRemoveMcp(userCtx, context7)[0]?.type).toBe('warn');
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({ mcpServers: { playwright: buildCommandCodeEntry(playwright) } }),
    );
    const actions = commandCodeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.commandcode', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildCommandCodeEntry(context7),
          playwright: buildCommandCodeEntry(playwright),
        },
      }),
    );
    const installed = await commandCodeAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and ~/.commandcode/mcp.json keys', async () => {
    mkdirSync(join(homeDir, '.commandcode', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.commandcode', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.commandcode', 'mcp.json'),
      JSON.stringify({ mcpServers: { context7: buildCommandCodeEntry(context7) } }),
    );
    const installed = await commandCodeAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await commandCodeAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    writeFileSync(join(projectRoot, '.mcp.json'), '{ broken');
    expect((await commandCodeAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildCommandCodeEntry(context7) } }),
    );
    expect(await commandCodeAdapter.validateConfig(configPath)).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('treats an absent file as valid', async () => {
    expect(await commandCodeAdapter.validateConfig(join(projectRoot, '.mcp.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON and non-object mcpServers', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(configPath, '{ not json');
    expect((await commandCodeAdapter.validateConfig(configPath)).valid).toBe(false);
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await commandCodeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
