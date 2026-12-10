import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildCopilotEntry,
  copilotAdapter,
  mergeCopilotMcpJson,
  removeCopilotMcpEntry,
} from '../src/adapters/copilot.js';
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

function actionPaths(actions: PlanAction[]): string[] {
  return actions.flatMap((a) => ('path' in a ? [a.path] : []));
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-copilot-test-'));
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
  it('maps skillsDir per scope: .github/skills project, .copilot/skills user', () => {
    expect(copilotAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.github', 'skills'));
    expect(copilotAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.copilot', 'skills'));
  });

  it('maps mcpConfigPath per scope: project .mcp.json, user .copilot/mcp-config.json', () => {
    expect(copilotAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, '.mcp.json'));
    expect(copilotAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.copilot', 'mcp-config.json'),
    );
  });

  it('detects only when a managed path exists, not from ~/.copilot alone', async () => {
    expect((await copilotAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.copilot'), { recursive: true });
    expect((await copilotAdapter.detect(userCtx)).detected).toBe(false);
    const mcpConfigPath = join(homeDir, '.copilot', 'mcp-config.json');
    writeFileSync(mcpConfigPath, '{}\n');
    const result = await copilotAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(mcpConfigPath);
  });

  it('exposes id and displayName', () => {
    expect(copilotAdapter.id).toBe('copilot');
    expect(copilotAdapter.displayName).toBe('GitHub Copilot');
  });
});

describe('buildCopilotEntry', () => {
  it('maps a stdio entry (playwright) to exactly type/command/args/tools', () => {
    expect(buildCopilotEntry(playwright)).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['@playwright/mcp@0.0.86'],
      tools: ['*'],
    });
  });

  it('maps a remote entry (context7) to type http + url + tools', () => {
    expect(buildCopilotEntry(context7)).toEqual({
      type: 'http',
      url: 'https://mcp.context7.com/mcp',
      tools: ['*'],
    });
  });

  it('never emits "local", env, headers, or cwd', () => {
    for (const entry of [buildCopilotEntry(playwright), buildCopilotEntry(context7)]) {
      expect(Object.values(entry)).not.toContain('local');
      expect(entry).not.toHaveProperty('env');
      expect(entry).not.toHaveProperty('headers');
      expect(entry).not.toHaveProperty('cwd');
    }
  });

  it('throws for roadmap entries', () => {
    expect(() => buildCopilotEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeCopilotMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildCopilotEntry(context7);
    const { content, changed } = mergeCopilotMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildCopilotEntry(playwright),
          'user-added': { type: 'http', url: 'https://example.com/mcp', tools: ['*'] },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildCopilotEntry(context7);
    const { content, changed } = mergeCopilotMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildCopilotEntry(playwright));
    expect(servers['user-added']).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      tools: ['*'],
    });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildCopilotEntry(context7);
    const first = mergeCopilotMcpJson(null, 'context7', entry);
    const second = mergeCopilotMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: {
        context7: { tools: ['*'], url: 'https://mcp.context7.com/mcp', type: 'http' },
      },
    });
    const { changed } = mergeCopilotMcpJson(existingText, 'context7', buildCopilotEntry(context7));
    expect(changed).toBe(false);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeCopilotMcpJson('{ not json', 'context7', buildCopilotEntry(context7)),
    ).toThrow('Existing MCP config is not valid JSON; refusing to plan an overwrite');
    expect(() =>
      mergeCopilotMcpJson('{"mcpServers": []}', 'context7', buildCopilotEntry(context7)),
    ).toThrow(/non-object "mcpServers"/);
  });
});

describe('removeCopilotMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildCopilotEntry(context7),
          playwright: buildCopilotEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeCopilotMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildCopilotEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"type":"stdio"}}}\n';
    const { content, removed } = removeCopilotMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeCopilotMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project .mcp.json for a remote entry with a redacted diff', () => {
    const actions = copilotAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(projectRoot, '.mcp.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        context7: { type: 'http', url: 'https://mcp.context7.com/mcp', tools: ['*'] },
      },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.content).not.toContain('${');
  });

  it('writes the stdio shape (type "stdio", tools ["*"]) for playwright', () => {
    const actions = copilotAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        playwright: {
          type: 'stdio',
          command: 'npx',
          args: ['@playwright/mcp@0.0.86'],
          tools: ['*'],
        },
      },
    });
  });

  it('project plan includes a trust warn action mentioning trusted folders', () => {
    const actions = copilotAdapter.planMcpInstall(projectCtx, context7);
    const warns = warnMessages(actions);
    expect(warns.some((m) => m.includes('trusted'))).toBe(true);
    expect(warns.some((m) => m.includes('trust this folder'))).toBe(true);
  });

  it('user plan writes ~/.copilot/mcp-config.json and carries no trust warn', () => {
    const actions = copilotAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(join(homeDir, '.copilot', 'mcp-config.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: {
        context7: { type: 'http', url: 'https://mcp.context7.com/mcp', tools: ['*'] },
      },
    });
    expect(warnMessages(actions)).toEqual([]);
  });

  it('returns a warn-only plan (plus trust warn at project scope) when already up to date', () => {
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      `${JSON.stringify({ mcpServers: { context7: buildCopilotEntry(context7) } }, null, 2)}\n`,
    );
    const actions = copilotAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([
      expect.stringContaining('already up to date'),
      expect.stringContaining('trusted'),
    ]);
  });

  it('throws when the existing config is invalid JSON', () => {
    writeFileSync(join(projectRoot, '.mcp.json'), '{ broken');
    expect(() => copilotAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing MCP config is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries, at both scopes', () => {
    for (const ctx of [projectCtx, userCtx]) {
      const actions = copilotAdapter.planMcpInstall(ctx, stripe);
      expect(actions).toHaveLength(1);
      expect(actions[0]?.type).toBe('warn');
      expect(warnMessages(actions)[0]).toContain('roadmap');
    }
  });

  it('chains through the overlay: second plan merges against pending content with overlay baseHash', () => {
    const configPath = join(projectRoot, '.mcp.json');
    const first = copilotAdapter.planMcpInstall(projectCtx, playwright);
    const firstWrite = writeFileAction(first, configPath);
    expect(firstWrite.baseHash).toBeNull();

    const overlay = new Map<string, string>([[configPath, firstWrite.content]]);
    const second = copilotAdapter.planMcpInstall(projectCtx, context7, overlay);
    const secondWrite = writeFileAction(second, configPath);
    // baseHash hashes the overlay content (the caller restores the disk
    // baseHash when coalescing — same contract as the Claude adapter).
    expect(secondWrite.baseHash).toBe(sha256Text(firstWrite.content));
    const parsed = JSON.parse(secondWrite.content) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers['playwright']).toEqual(buildCopilotEntry(playwright));
    expect(parsed.mcpServers['context7']).toEqual(buildCopilotEntry(context7));
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under .github/skills/<id>/ at project scope with null baseHash', () => {
    const actions = copilotAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(
      join(projectRoot, '.github', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('writes under ~/.copilot/skills/<id>/ at user scope', () => {
    const actions = copilotAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
    ]);
    expect(writeFileAction(actions).path).toBe(
      join(homeDir, '.copilot', 'skills', 'demo-skill', 'SKILL.md'),
    );
  });

  it('removes a skill dir that has SKILL.md (user scope) and warns otherwise', () => {
    const dir = join(homeDir, '.copilot', 'skills', 'demo-skill');
    expect(copilotAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(copilotAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from GitHub Copilot skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project .mcp.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildCopilotEntry(context7),
            playwright: buildCopilotEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = copilotAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildCopilotEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('removes from the user mcp-config.json at user scope', () => {
    const configPath = join(homeDir, '.copilot', 'mcp-config.json');
    mkdirSync(join(homeDir, '.copilot'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildCopilotEntry(context7) } }),
    );
    const actions = copilotAdapter.planRemoveMcp(userCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({ mcpServers: {} });
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: { type: 'http', url: 'https://user-edited.example.com/mcp', tools: ['*'] },
        },
      }),
    );
    const actions = copilotAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when the config file is missing or the entry is absent', () => {
    expect(copilotAdapter.planRemoveMcp(projectCtx, context7)).toHaveLength(1);
    expect(copilotAdapter.planRemoveMcp(projectCtx, context7)[0]?.type).toBe('warn');

    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({ mcpServers: { playwright: buildCopilotEntry(playwright) } }),
    );
    const actions = copilotAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('reads through the overlay for chained removals', () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          context7: buildCopilotEntry(context7),
          playwright: buildCopilotEntry(playwright),
        },
      }),
    );
    const first = copilotAdapter.planRemoveMcp(projectCtx, context7);
    const overlay = new Map<string, string>([
      [configPath, writeFileAction(first, configPath).content],
    ]);
    const second = copilotAdapter.planRemoveMcp(projectCtx, playwright, overlay);
    const secondWrite = writeFileAction(second, configPath);
    expect(JSON.parse(secondWrite.content)).toEqual({ mcpServers: {} });
  });
});

describe('readInstalled', () => {
  it('finds seeded project skill dirs (.github/skills) with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.github', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    writeFileSync(
      join(projectRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildCopilotEntry(context7),
          playwright: buildCopilotEntry(playwright),
        },
      }),
    );

    const installed = await copilotAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('finds user skills (~/.copilot/skills) and user mcp keys (~/.copilot/mcp-config.json)', async () => {
    mkdirSync(join(homeDir, '.copilot', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.copilot', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    writeFileSync(
      join(homeDir, '.copilot', 'mcp-config.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildCopilotEntry(context7),
          playwright: buildCopilotEntry(playwright),
        },
      }),
    );
    const installed = await copilotAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await copilotAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    writeFileSync(join(projectRoot, '.mcp.json'), '{ broken');
    expect((await copilotAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: buildCopilotEntry(context7) } }),
    );
    expect(await copilotAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid (no servers configured)', async () => {
    expect(await copilotAdapter.validateConfig(join(projectRoot, '.mcp.json'))).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(configPath, '{ not json');
    const result = await copilotAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, '.mcp.json');
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await copilotAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});

describe('legacy .vscode surface exclusion', () => {
  it('never produces a .vscode path in any plan action', () => {
    const plans: PlanAction[][] = [
      copilotAdapter.planSkillInstall(projectCtx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]),
      copilotAdapter.planSkillInstall(userCtx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]),
      copilotAdapter.planMcpInstall(projectCtx, context7),
      copilotAdapter.planMcpInstall(userCtx, playwright),
      copilotAdapter.planMcpInstall(projectCtx, stripe),
      copilotAdapter.planRemoveSkill(projectCtx, 'demo-skill'),
      copilotAdapter.planRemoveSkill(userCtx, 'demo-skill'),
      copilotAdapter.planRemoveMcp(projectCtx, context7),
      copilotAdapter.planRemoveMcp(userCtx, context7),
    ];
    for (const actions of plans) {
      for (const path of actionPaths(actions)) {
        expect(path.split(/[\\/]/)).not.toContain('.vscode');
        expect(path).not.toContain('.vscode');
      }
    }
    expect(copilotAdapter.mcpConfigPath(projectCtx)).not.toContain('.vscode');
    expect(copilotAdapter.mcpConfigPath(userCtx)).not.toContain('.vscode');
    expect(copilotAdapter.skillsDir(projectCtx)).not.toContain('.vscode');
    expect(copilotAdapter.skillsDir(userCtx)).not.toContain('.vscode');
  });
});
