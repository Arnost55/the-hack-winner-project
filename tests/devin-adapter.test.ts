import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildDevinEntry,
  devinAdapter,
  mergeDevinMcpJson,
  removeDevinMcpEntry,
} from '../src/adapters/devin.js';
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-devin-test-'));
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
  it('maps skillsDir per scope', () => {
    expect(devinAdapter.skillsDir(userCtx)).toBe(
      join(homeDir, '.config', 'devin', 'skills'),
    );
    expect(devinAdapter.skillsDir(projectCtx)).toBe(
      join(projectRoot, '.devin', 'skills'),
    );
  });

  it('maps mcpConfigPath per scope, never a .local.json override', () => {
    expect(devinAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.devin', 'mcp_config.json'),
    );
    expect(devinAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.config', 'devin', 'mcp_config.json'),
    );
    expect(devinAdapter.mcpConfigPath(projectCtx)).not.toContain('.local.json');
    expect(devinAdapter.mcpConfigPath(userCtx)).not.toContain('.local.json');
  });

  it('does not detect from the ~/.config/devin directory alone', async () => {
    expect((await devinAdapter.detect(userCtx)).detected).toBe(false);
    expect((await devinAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.config', 'devin'), { recursive: true });
    expect((await devinAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.config', 'devin', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await devinAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects the exact project-scope MCP config file', async () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(configPath, '');
    const result = await devinAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('buildDevinEntry', () => {
  it('maps a remote entry (context7) to exactly { url, transport: "http" }', () => {
    const entry = buildDevinEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp', transport: 'http' });
    expect(Object.keys(entry).sort()).toEqual(['transport', 'url']);
  });

  it('maps a stdio entry (playwright) to exactly { command: "npx", args }', () => {
    const entry = buildDevinEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry).sort()).toEqual(['args', 'command']);
  });

  it('never emits oauth, headers, env, sse, or ${...} placeholders', () => {
    for (const entry of [buildDevinEntry(context7), buildDevinEntry(playwright)]) {
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain('oauth');
      expect(serialized).not.toContain('"sse"');
      expect(serialized).not.toContain('${');
      expect(Object.prototype.hasOwnProperty.call(entry, 'headers')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(entry, 'env')).toBe(false);
    }
  });

  it('throws for roadmap entries', () => {
    expect(() => buildDevinEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeDevinMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildDevinEntry(context7);
    const { content, changed } = mergeDevinMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildDevinEntry(playwright),
          'user-added': { url: 'https://example.com/mcp', transport: 'http' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildDevinEntry(context7);
    const { content, changed } = mergeDevinMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildDevinEntry(playwright));
    expect(servers['user-added']).toEqual({
      url: 'https://example.com/mcp',
      transport: 'http',
    });
    expect(servers['context7']).toEqual(entry);
  });

  it('serialized merged content contains no oauth/sse/${ substrings', () => {
    const existingText = `${JSON.stringify(
      { mcpServers: { playwright: buildDevinEntry(playwright) } },
      null,
      2,
    )}\n`;
    const { content } = mergeDevinMcpJson(existingText, 'context7', buildDevinEntry(context7));
    expect(content).not.toContain('oauth');
    expect(content).not.toContain('"sse"');
    expect(content).not.toContain('${');
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildDevinEntry(context7);
    const first = mergeDevinMcpJson(null, 'context7', entry);
    const second = mergeDevinMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { transport: 'http', url: 'https://mcp.context7.com/mcp' } },
    });
    const { changed } = mergeDevinMcpJson(existingText, 'context7', buildDevinEntry(context7));
    expect(changed).toBe(false);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://old.example.com/mcp', transport: 'http' } },
    });
    const { content, changed } = mergeDevinMcpJson(existingText, 'context7', buildDevinEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildDevinEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeDevinMcpJson(
      '{"other": 1}\n',
      'context7',
      buildDevinEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildDevinEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeDevinMcpJson('{ not json', 'context7', buildDevinEntry(context7)),
    ).toThrow('Existing mcp_config.json is not valid JSON; refusing to plan an overwrite');
  });
});

describe('removeDevinMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildDevinEntry(context7),
          playwright: buildDevinEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeDevinMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildDevinEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx"}}}\n';
    const { content, removed } = removeDevinMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"other":1}\n';
    const { content, removed } = removeDevinMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeDevinMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  it('writes a fresh .devin/mcp_config.json for a remote entry with a redacted diff', () => {
    const actions = devinAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.devin', 'mcp_config.json'));
    expect(action.path).not.toContain('.local.json');
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        context7: { url: 'https://mcp.context7.com/mcp', transport: 'http' },
      },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    expect(action.content).not.toContain('oauth');
    expect(action.content).not.toContain('"sse"');
  });

  it('writes the stdio shape for playwright', () => {
    const actions = devinAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] },
      },
    });
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildDevinEntry(context7) } }, null, 2)}\n`,
    );
    const actions = devinAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([
      expect.stringContaining('already up to date'),
    ]);
  });

  it('throws when the existing mcp_config.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(join(projectRoot, '.devin', 'mcp_config.json'), '{ broken');
    expect(() => devinAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing mcp_config.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = devinAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planMcpInstall user scope', () => {
  it('writes ~/.config/devin/mcp_config.json (not a .local.json path)', () => {
    const actions = devinAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.config', 'devin', 'mcp_config.json'));
    expect(action.path).not.toContain('.local.json');
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        context7: { url: 'https://mcp.context7.com/mcp', transport: 'http' },
      },
    });
  });

  it('still warns (no write) for roadmap entries at user scope', () => {
    const actions = devinAdapter.planMcpInstall(userCtx, stripe);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });
});

describe('planMcpInstall overlay chaining', () => {
  it('merges a second install against the first plan\'s overlay content, preserving both entries', () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');

    const first = devinAdapter.planMcpInstall(projectCtx, context7);
    const firstAction = writeFileAction(first, configPath);

    const overlay = new Map<string, string>([[configPath, firstAction.content]]);
    const second = devinAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const secondAction = writeFileAction(second, configPath);

    const parsed = JSON.parse(secondAction.content) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers['context7']).toEqual(buildDevinEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildDevinEntry(playwright));
    // baseHash hashes the overlay (pending) content, per the adapter contract.
    expect(secondAction.baseHash).not.toBeNull();
  });

  it('reports already-up-to-date when the overlay already carries the entry', () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    const pending = `${JSON.stringify(
      { mcpServers: { context7: buildDevinEntry(context7) } },
      null,
      2,
    )}\n`;
    const overlay = new Map<string, string>([[configPath, pending]]);
    const actions = devinAdapter.planMcpInstall(projectCtx, context7, overlay);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('already up to date');
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = devinAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(
      join(projectRoot, '.devin', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('writes user-scope skills under ~/.config/devin/skills/<id>/', () => {
    const actions = devinAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    const first = writeFileAction(actions);
    expect(first.path).toBe(
      join(homeDir, '.config', 'devin', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.config', 'devin', 'skills', 'demo-skill');
    expect(devinAdapter.planRemoveSkill(userCtx, 'demo-skill')).toHaveLength(1);
    expect(devinAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(devinAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Devin Local skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project mcp_config.json, preserving others, without warning when unmodified', () => {
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildDevinEntry(context7),
            playwright: buildDevinEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = devinAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildDevinEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: { url: 'https://user-edited.example.com/mcp', transport: 'http' },
        },
      }),
    );
    const actions = devinAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when mcp_config.json is missing', () => {
    const actions = devinAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.devin', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { playwright: buildDevinEntry(playwright) } }),
    );
    const actions = devinAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('removes from the overlay-pending content when chaining removals', () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    const pending = `${JSON.stringify(
      {
        mcpServers: {
          context7: buildDevinEntry(context7),
          playwright: buildDevinEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const overlay = new Map<string, string>([[configPath, pending]]);
    const actions = devinAdapter.planRemoveMcp(projectCtx, context7, overlay);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildDevinEntry(playwright) },
    });
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.devin', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.devin', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildDevinEntry(context7),
          playwright: buildDevinEntry(playwright),
        },
      }),
    );

    const installed = await devinAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope skills and servers from ~/.config/devin', async () => {
    mkdirSync(join(homeDir, '.config', 'devin', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.config', 'devin', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.config', 'devin', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildDevinEntry(context7),
          playwright: buildDevinEntry(playwright),
        },
      }),
    );
    const installed = await devinAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await devinAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(join(projectRoot, '.devin', 'mcp_config.json'), '{ broken');
    expect((await devinAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildDevinEntry(context7) } }),
    );
    expect(await devinAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no project servers configured)', async () => {
    expect(
      await devinAdapter.validateConfig(join(projectRoot, '.devin', 'mcp_config.json')),
    ).toEqual({ valid: true, errors: [] });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(configPath, '{ not json');
    const result = await devinAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.devin', 'mcp_config.json');
    mkdirSync(join(projectRoot, '.devin'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await devinAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
