import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry } from '../src/catalog/schema.js';
import {
  buildOpenCodeEntry,
  mergeOpenCodeJson,
  opencodeAdapter,
  removeOpenCodeEntry,
} from '../src/adapters/opencode.js';
import type { InstallContext } from '../src/adapters/types.js';
import type { PlanAction } from '../src/planner/plan.js';

const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7') as McpEntry;
const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright') as McpEntry;
const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe') as McpEntry;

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

function mcpServersOf(content: string): Record<string, unknown> {
  const parsed = JSON.parse(content) as { mcp: { servers: Record<string, unknown> } };
  return parsed.mcp.servers;
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-opencode-test-'));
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
    expect(opencodeAdapter.skillsDir(projectCtx)).toBe(
      join(projectRoot, '.opencode', 'skills'),
    );
    expect(opencodeAdapter.skillsDir(userCtx)).toBe(
      join(homeDir, '.config', 'opencode', 'skills'),
    );
  });

  it('defaults mcpConfigPath to <root>/opencode.json (project) and <home>/.config/opencode/opencode.json (user) when none exists', () => {
    expect(opencodeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, 'opencode.json'));
    expect(opencodeAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.config', 'opencode', 'opencode.json'),
    );
  });

  it('resolves a seeded opencode.jsonc when opencode.json is absent', () => {
    writeFileSync(join(projectRoot, 'opencode.jsonc'), '{"mcp":{"servers":{}}}\n');
    expect(opencodeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, 'opencode.jsonc'));
  });

  it('prefers opencode.json over opencode.jsonc', () => {
    writeFileSync(join(projectRoot, 'opencode.jsonc'), '{"mcp":{"servers":{}}}\n');
    writeFileSync(join(projectRoot, 'opencode.json'), '{"mcp":{"servers":{}}}\n');
    expect(opencodeAdapter.mcpConfigPath(projectCtx)).toBe(join(projectRoot, 'opencode.json'));
  });

  it('uses a seeded .opencode/opencode.json when no root config exists', () => {
    mkdirSync(join(projectRoot, '.opencode'), { recursive: true });
    writeFileSync(join(projectRoot, '.opencode', 'opencode.json'), '{"mcp":{"servers":{}}}\n');
    expect(opencodeAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.opencode', 'opencode.json'),
    );
  });

  it('detects only when a managed path exists, not from ~/.config/opencode alone', async () => {
    expect((await opencodeAdapter.detect(userCtx)).detected).toBe(false);
    expect((await opencodeAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });
    expect((await opencodeAdapter.detect(userCtx)).detected).toBe(false);
    const configPath = join(homeDir, '.config', 'opencode', 'opencode.json');
    writeFileSync(configPath, '{"mcp":{"servers":{}}}\n');
    const result = await opencodeAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(configPath);
  });
});

describe('buildOpenCodeEntry', () => {
  it('maps a remote entry (context7) to { type: "remote", url } with no headers/oauth keys', () => {
    const entry = buildOpenCodeEntry(context7);
    expect(entry).toEqual({ type: 'remote', url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry).sort()).toEqual(['type', 'url']);
    expect(entry).not.toHaveProperty('headers');
    expect(entry).not.toHaveProperty('oauth');
  });

  it('maps a stdio entry (playwright) to { type: "local", command: ["npx", "@playwright/mcp@0.0.86"] }', () => {
    expect(buildOpenCodeEntry(playwright)).toEqual({
      type: 'local',
      command: ['npx', '@playwright/mcp@0.0.86'],
    });
  });

  it('throws for roadmap entries', () => {
    expect(() => buildOpenCodeEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeOpenCodeJson', () => {
  it('creates mcp.servers.<name> when no file exists (null)', () => {
    const entry = buildOpenCodeEntry(context7);
    const { content, changed } = mergeOpenCodeJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcp: { servers: { context7: entry } } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('creates mcp.servers.<name> in an empty {} document', () => {
    const entry = buildOpenCodeEntry(playwright);
    const { content, changed } = mergeOpenCodeJson('{}', 'playwright', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcp: { servers: { playwright: entry } } });
  });

  it('preserves unrelated top-level keys, other mcp keys, and existing other servers', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcp: {
          otherMcpKey: 'keep',
          servers: {
            playwright: buildOpenCodeEntry(playwright),
            'user-added': { type: 'remote', url: 'https://example.com/mcp' },
          },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildOpenCodeEntry(context7);
    const { content, changed } = mergeOpenCodeJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, any>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    expect(parsed['mcp']['otherMcpKey']).toBe('keep');
    const servers = parsed['mcp']['servers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildOpenCodeEntry(playwright));
    expect(servers['user-added']).toEqual({ type: 'remote', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildOpenCodeEntry(context7);
    const first = mergeOpenCodeJson(null, 'context7', entry);
    const second = mergeOpenCodeJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcp: { servers: { context7: { url: 'https://mcp.context7.com/mcp', type: 'remote' } } },
    });
    const { changed } = mergeOpenCodeJson(existingText, 'context7', buildOpenCodeEntry(context7));
    expect(changed).toBe(false);
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() =>
      mergeOpenCodeJson('{ not json', 'context7', buildOpenCodeEntry(context7)),
    ).toThrow(/not valid JSON/);
  });
});

describe('removeOpenCodeEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcp: {
          servers: {
            context7: buildOpenCodeEntry(context7),
            playwright: buildOpenCodeEntry(playwright),
          },
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeOpenCodeEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, any>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcp']['servers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildOpenCodeEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcp":{"servers":{"playwright":{"type":"local"}}}}\n';
    const { content, removed } = removeOpenCodeEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeOpenCodeEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall project scope', () => {
  it('writes merged content (incl. pre-existing unrelated server) to the resolved path', () => {
    const configPath = join(projectRoot, 'opencode.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          theme: 'keep',
          mcp: {
            servers: {
              'user-added': { type: 'remote', url: 'https://example.com/mcp' },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = opencodeAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(action.baseHash).not.toBeNull();
    const parsed = JSON.parse(action.content) as Record<string, any>;
    expect(parsed['theme']).toBe('keep');
    const servers = parsed['mcp']['servers'] as Record<string, unknown>;
    expect(servers['user-added']).toEqual({ type: 'remote', url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(buildOpenCodeEntry(context7));
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
  });

  it('writes a fresh opencode.json for a stdio entry (playwright)', () => {
    const actions = opencodeAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions, join(projectRoot, 'opencode.json'));
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcp: {
        servers: {
          playwright: { type: 'local', command: ['npx', '@playwright/mcp@0.0.86'] },
        },
      },
    });
  });

  it('writes to a seeded opencode.jsonc resolved path', () => {
    const configPath = join(projectRoot, 'opencode.jsonc');
    writeFileSync(configPath, '{"mcp":{"servers":{}}}\n');
    const actions = opencodeAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(mcpServersOf(action.content)['context7']).toEqual(buildOpenCodeEntry(context7));
  });

  it('throws when the existing config is invalid JSON', () => {
    writeFileSync(join(projectRoot, 'opencode.json'), '{ broken');
    expect(() => opencodeAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      /not valid JSON/,
    );
  });

  it('returns only a warn action (no write-file) for roadmap entries', () => {
    const actions = opencodeAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('roadmap');
    expect(warnMessages(actions)[0]).toContain('stripe');
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry and preserves other servers, without warning when unmodified', () => {
    const configPath = join(projectRoot, 'opencode.json');
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcp: {
            servers: {
              context7: buildOpenCodeEntry(context7),
              playwright: buildOpenCodeEntry(playwright),
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = opencodeAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcp: { servers: { playwright: buildOpenCodeEntry(playwright) } },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
    expect(action.redactedDiff).toContain('- mcp.servers.context7');
  });

  it('warns only when the config is missing', () => {
    const actions = opencodeAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
  });
});

describe('overlay chaining', () => {
  it('second plan (playwright) against first plan overlay (context7) contains BOTH servers', () => {
    const firstActions = opencodeAdapter.planMcpInstall(projectCtx, context7);
    const first = writeFileAction(firstActions);
    expect(mcpServersOf(first.content)).toEqual({ context7: buildOpenCodeEntry(context7) });

    const overlay = new Map<string, string>([[first.path, first.content]]);
    const secondActions = opencodeAdapter.planMcpInstall(projectCtx, playwright, overlay);
    const second = writeFileAction(secondActions, first.path);
    const servers = mcpServersOf(second.content);
    expect(Object.keys(servers).sort()).toEqual(['context7', 'playwright']);
    expect(servers['context7']).toEqual(buildOpenCodeEntry(context7));
    expect(servers['playwright']).toEqual(buildOpenCodeEntry(playwright));
  });
});

describe('readInstalled', () => {
  it('lists seeded skills with SKILL.md and mcp.servers keys', async () => {
    const skillsBase = join(projectRoot, '.opencode', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    writeFileSync(
      join(projectRoot, 'opencode.json'),
      JSON.stringify({
        mcp: {
          servers: {
            context7: buildOpenCodeEntry(context7),
            playwright: buildOpenCodeEntry(playwright),
          },
        },
      }),
    );

    const installed = await opencodeAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state when nothing is installed', async () => {
    expect(await opencodeAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
      subagents: [],
    });
  });
});
