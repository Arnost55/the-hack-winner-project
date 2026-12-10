import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildRooEntry,
  mergeRooMcpJson,
  removeRooMcpEntry,
  rooCodeAdapter,
} from '../src/adapters/roocode.js';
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

/** Keys Roo Code entries must never carry in v1 (per verified facts). */
const FORBIDDEN_ENTRY_KEYS = [
  'env',
  'headers',
  'alwaysAllow',
  'disabled',
  'timeout',
  'watchPaths',
  'disabledTools',
] as const;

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
  work = mkdtempSync(join(tmpdir(), 'hackkit-roocode-test-'));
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

describe('paths, detection, and identity', () => {
  it('maps skillsDir per scope (.roo/skills) and mcpConfigPath project-only', () => {
    expect(rooCodeAdapter.id).toBe('roocode');
    expect(rooCodeAdapter.displayName).toBe('Roo Code');
    expect(rooCodeAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.roo', 'skills'));
    expect(rooCodeAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.roo', 'skills'));
    expect(rooCodeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.roo', 'mcp.json'));
    expect(rooCodeAdapter.mcpConfigPath(userCtx)).toBeNull();
  });

  it('does not detect from the ~/.roo directory alone', async () => {
    expect((await rooCodeAdapter.detect(userCtx)).detected).toBe(false);
    expect((await rooCodeAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.roo'), { recursive: true });
    expect((await rooCodeAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.roo', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await rooCodeAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects the exact project-scope MCP config file', async () => {
    const configPath = join(projectRoot, '.roo', 'mcp.json');
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(configPath, '');
    const result = await rooCodeAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('buildRooEntry', () => {
  it('maps a stdio entry (playwright) to { command, args } with NO type key', () => {
    const entry = buildRooEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(entry.command).toBe('npx');
    expect(entry.args).toEqual(['@playwright/mcp@0.0.86']);
    expect(Object.prototype.hasOwnProperty.call(entry, 'type')).toBe(false);
    expect(entry).not.toHaveProperty('type');
  });

  it('maps a remote entry (context7) to exactly { type: "streamable-http", url }', () => {
    const entry = buildRooEntry(context7);
    expect(entry).toEqual({ type: 'streamable-http', url: 'https://mcp.context7.com/mcp' });
    expect(entry.type).toBe('streamable-http');
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('sse');
    expect(serialized).not.toContain('"sse"');
    expect(serialized).not.toContain('${env:');
  });

  it('emits none of the forbidden keys on stdio or remote entries', () => {
    for (const entry of [buildRooEntry(playwright), buildRooEntry(context7)]) {
      for (const key of FORBIDDEN_ENTRY_KEYS) {
        expect(entry).not.toHaveProperty(key);
      }
      expect(JSON.stringify(entry)).not.toContain('${env:');
      expect(JSON.stringify(entry)).not.toContain('${');
    }
  });

  it('throws for roadmap entries', () => {
    expect(() => buildRooEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeRooMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildRooEntry(context7);
    const { content, changed } = mergeRooMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildRooEntry(playwright),
          'user-added': { type: 'streamable-http', url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildRooEntry(context7);
    const { content, changed } = mergeRooMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildRooEntry(playwright));
    expect(servers['user-added']).toEqual({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildRooEntry(context7);
    const first = mergeRooMcpJson(null, 'context7', entry);
    const second = mergeRooMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp', type: 'streamable-http' } },
    });
    const { changed } = mergeRooMcpJson(existingText, 'context7', buildRooEntry(context7));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { type: 'streamable-http', url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeRooMcpJson(existingText, 'context7', buildRooEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildRooEntry(context7));
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeRooMcpJson('{ not json', 'context7', buildRooEntry(context7)),
    ).toThrow('Existing .roo/mcp.json is not valid JSON; refusing to plan an overwrite');
  });
});

describe('removeRooMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildRooEntry(context7),
          playwright: buildRooEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeRooMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildRooEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeRooMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeRooMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  const configPathOf = () => join(projectRoot, '.roo', 'mcp.json');

  it('writes a fresh .roo/mcp.json for a remote entry with a redacted diff', () => {
    const actions = rooCodeAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(configPathOf());
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        context7: { type: 'streamable-http', url: 'https://mcp.context7.com/mcp' },
      },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('streamable-http');
    expect(action.content).not.toContain('${');
    expect(action.content).not.toContain('sse');
  });

  it('writes the stdio shape for playwright (command/args, no type key)', () => {
    const actions = rooCodeAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    const parsed = JSON.parse(action.content) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
    expect(parsed.mcpServers['playwright']).not.toHaveProperty('type');
  });

  it('returns a warn-only plan when the entry is already up to date (unchanged)', () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(
      configPathOf(),
      `${JSON.stringify({ mcpServers: { context7: buildRooEntry(context7) } }, null, 2)}\n`,
    );
    const actions = rooCodeAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing .roo/mcp.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(configPathOf(), '{ broken');
    expect(() => rooCodeAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing .roo/mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = rooCodeAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains project installs through the overlay (second plan merges pending first content)', () => {
    const configPath = configPathOf();
    // First install against an absent file; nothing is written to disk.
    const first = rooCodeAdapter.planMcpInstall(projectCtx, context7);
    const firstAction = writeFileAction(first, configPath);
    expect(existsSync(configPath)).toBe(false);

    // Caller accumulates the pending content in the overlay (per types.ts:
    // callers restore the on-disk baseHash onto the surviving write).
    const overlay = new Map<string, string>([[configPath, firstAction.content]]);
    const second = rooCodeAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);
    expect(JSON.parse(secondAction.content)).toEqual({
      mcpServers: {
        context7: buildRooEntry(context7),
        playwright: buildRooEntry(playwright),
      },
    });

    // Overlay-aware unchanged detection: re-planning the first entry against
    // the pending content is warn-only, not another write.
    const overlay2 = new Map<string, string>([[configPath, secondAction.content]]);
    const third = rooCodeAdapter.planMcpInstall(projectCtx, context7, overlay2);
    expect(third.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(third)[0]).toContain('already up to date');
    // Still nothing on disk: plans never write.
    expect(existsSync(configPath)).toBe(false);
  });
});

describe('user-scope MCP is warn-only (install and remove)', () => {
  it('planMcpInstall (remote) warns, writes nothing, and mcpConfigPath(user) is null', () => {
    expect(rooCodeAdapter.mcpConfigPath(userCtx)).toBeNull();
    const actions = rooCodeAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    const message = warnMessages(actions)[0] ?? '';
    expect(message).toContain('VS Code');
    expect(message).toContain('globalStorageUri/settings/mcp_settings.json');
    expect(message).toContain('project scope');
    expect(message).toContain("Roo Code's own settings UI");
    expect(actions.some((a) => a.type === 'run-command')).toBe(false);
  });

  it('planMcpInstall (stdio) is likewise warn-only with zero write-file actions', () => {
    const actions = rooCodeAdapter.planMcpInstall(userCtx, playwright);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions.every((a) => a.type === 'warn')).toBe(true);
  });

  it('planRemoveMcp at user scope is warn-only with zero write-file actions', () => {
    const actions = rooCodeAdapter.planRemoveMcp(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    const message = warnMessages(actions)[0] ?? '';
    expect(message).toContain('VS Code');
    expect(message).toContain('project scope');
  });

  it('still warns (no writes) for roadmap entries at user scope', () => {
    const actions = rooCodeAdapter.planMcpInstall(userCtx, stripe);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under .roo/skills/<id>/ with null baseHash when absent', () => {
    const actions = rooCodeAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.roo', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('user-scope SKILL install still plans writes under ~/.roo/skills', () => {
    const actions = rooCodeAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(actions).toHaveLength(1);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.roo', 'skills', 'demo-skill', 'SKILL.md'));
    expect(action.content).toBe('# Demo\n');
    expect(action.baseHash).toBeNull();
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.roo', 'skills', 'demo-skill');
    expect(rooCodeAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(rooCodeAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Roo Code skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp project scope', () => {
  const configPathOf = () => join(projectRoot, '.roo', 'mcp.json');

  it('removes the entry from project .roo/mcp.json without warning when unmodified', () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(
      configPathOf(),
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildRooEntry(context7),
            playwright: buildRooEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = rooCodeAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPathOf());
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildRooEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(
      configPathOf(),
      JSON.stringify({
        mcpServers: {
          context7: { type: 'streamable-http', url: 'https://user-edited.example.com/mcp' },
        },
      }),
    );
    const actions = rooCodeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when .roo/mcp.json is missing or the entry is absent', () => {
    const missing = rooCodeAdapter.planRemoveMcp(projectCtx, context7);
    expect(missing).toHaveLength(1);
    expect(missing[0]?.type).toBe('warn');

    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(
      configPathOf(),
      JSON.stringify({ mcpServers: { playwright: buildRooEntry(playwright) } }),
    );
    const absent = rooCodeAdapter.planRemoveMcp(projectCtx, context7);
    expect(absent).toHaveLength(1);
    expect(absent[0]?.type).toBe('warn');
  });
});

describe('readInstalled', () => {
  it('finds seeded project skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.roo', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(
      configPathOfFor(projectRoot),
      JSON.stringify({
        mcpServers: {
          context7: buildRooEntry(context7),
          playwright: buildRooEntry(playwright),
        },
      }),
    );

    const installed = await rooCodeAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills but reports no MCP servers (project file only)', async () => {
    mkdirSync(join(homeDir, '.roo', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.roo', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    // Even if a project config exists, user scope must not surface its keys.
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(
      configPathOfFor(projectRoot),
      JSON.stringify({ mcpServers: { context7: buildRooEntry(context7) } }),
    );
    const installed = await rooCodeAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await rooCodeAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    writeFileSync(configPathOfFor(projectRoot), '{ broken');
    expect((await rooCodeAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

function configPathOfFor(root: string): string {
  return join(root, '.roo', 'mcp.json');
}

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    const configPath = configPathOfFor(projectRoot);
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildRooEntry(context7) } }),
    );
    expect(await rooCodeAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no project servers configured)', async () => {
    expect(await rooCodeAdapter.validateConfig(configPathOfFor(projectRoot))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    const configPath = configPathOfFor(projectRoot);
    writeFileSync(configPath, '{ not json');
    const result = await rooCodeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    mkdirSync(join(projectRoot, '.roo'), { recursive: true });
    const configPath = configPathOfFor(projectRoot);
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await rooCodeAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
