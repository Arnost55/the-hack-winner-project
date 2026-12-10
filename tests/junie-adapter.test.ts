import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildJunieEntry,
  junieAdapter,
  mergeJunieMcpJson,
  removeJunieMcpEntry,
} from '../src/adapters/junie.js';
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
  work = mkdtempSync(join(tmpdir(), 'hackkit-junie-test-'));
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
  it('has the Junie id and display name', () => {
    expect(junieAdapter.id).toBe('junie');
    expect(junieAdapter.displayName).toBe('Junie');
  });

  it('maps skillsDir and mcpConfigPath per scope', () => {
    expect(junieAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.junie', 'skills'));
    expect(junieAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.junie', 'skills'));
    expect(junieAdapter.mcpConfigPath(userCtx)).toBe(
      join(homeDir, '.junie', 'mcp', 'mcp.json'),
    );
    expect(junieAdapter.mcpConfigPath(projectCtx)).toBe(
      join(projectRoot, '.junie', 'mcp', 'mcp.json'),
    );
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await junieAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.junie config directory alone', async () => {
    mkdirSync(join(homeDir, '.junie'), { recursive: true });
    expect((await junieAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact ~/.junie/skills path', async () => {
    const path = join(homeDir, '.junie', 'skills');
    mkdirSync(path, { recursive: true });
    const result = await junieAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });

  it('detects the exact ~/.junie/mcp/mcp.json path', async () => {
    const path = join(homeDir, '.junie', 'mcp', 'mcp.json');
    mkdirSync(join(homeDir, '.junie', 'mcp'), { recursive: true });
    writeFileSync(path, '{"mcpServers":{}}\n');
    const result = await junieAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });
});

describe('buildJunieEntry', () => {
  it('maps a remote entry (context7) to { url } only, without a type key', () => {
    const entry = buildJunieEntry(context7);
    expect(entry).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(Object.keys(entry)).toEqual(['url']);
    expect('type' in entry).toBe(false);
    expect(JSON.stringify(entry)).not.toContain('streamable');
  });

  it('maps a stdio entry (playwright) to { command, args } with no extra keys', () => {
    const entry = buildJunieEntry(playwright);
    expect(entry).toEqual({ command: 'npx', args: ['@playwright/mcp@0.0.86'] });
    expect(Object.keys(entry)).toEqual(['command', 'args']);
    expect('env' in entry).toBe(false);
    expect('headers' in entry).toBe(false);
    expect('timeout' in entry).toBe(false);
  });

  it('throws for roadmap entries', () => {
    expect(() => buildJunieEntry(stripe)).toThrow(/roadmap-only/);
  });
});

describe('mergeJunieMcpJson', () => {
  it('creates a fresh document when no file exists', () => {
    const entry = buildJunieEntry(context7);
    const { content, changed } = mergeJunieMcpJson(null, 'context7', entry);
    expect(changed).toBe(true);
    expect(JSON.parse(content)).toEqual({ mcpServers: { context7: entry } });
    expect(content.endsWith('\n')).toBe(true);
  });

  it('preserves unrelated top-level keys and other mcpServers entries', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: { keep: true },
        mcpServers: {
          playwright: buildJunieEntry(playwright),
          'user-added': { url: 'https://example.com/mcp' },
        },
      },
      null,
      2,
    )}\n`;
    const entry = buildJunieEntry(context7);
    const { content, changed } = mergeJunieMcpJson(existingText, 'context7', entry);
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toEqual({ keep: true });
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(servers['playwright']).toEqual(buildJunieEntry(playwright));
    expect(servers['user-added']).toEqual({ url: 'https://example.com/mcp' });
    expect(servers['context7']).toEqual(entry);
  });

  it('reports changed=false on an identical re-merge and keeps the text untouched', () => {
    const entry = buildJunieEntry(context7);
    const first = mergeJunieMcpJson(null, 'context7', entry);
    const second = mergeJunieMcpJson(first.content, 'context7', entry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('treats a deep-equal entry with different key order as unchanged', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    const { changed, content } = mergeJunieMcpJson(
      existingText,
      'context7',
      buildJunieEntry(context7),
    );
    expect(changed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('replaces a stale entry in place', () => {
    const existingText = JSON.stringify({
      mcpServers: { context7: { url: 'https://old.example.com/mcp' } },
    });
    const { content, changed } = mergeJunieMcpJson(existingText, 'context7', buildJunieEntry(context7));
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildJunieEntry(context7));
  });

  it('adds an mcpServers object when the document has none', () => {
    const { content, changed } = mergeJunieMcpJson(
      '{"other": 1}\n',
      'context7',
      buildJunieEntry(context7),
    );
    expect(changed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['other']).toBe(1);
    expect((parsed['mcpServers'] as Record<string, unknown>)['context7']).toEqual(
      buildJunieEntry(context7),
    );
  });

  it('throws on invalid existing JSON instead of planning an overwrite', () => {
    expect(() => mergeJunieMcpJson('{ not json', 'context7', buildJunieEntry(context7))).toThrow(
      'Existing Junie mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('throws when mcpServers is not an object', () => {
    expect(() =>
      mergeJunieMcpJson('{"mcpServers": ["context7"]}', 'context7', buildJunieEntry(context7)),
    ).toThrow(/non-object "mcpServers"/);
  });
});

describe('removeJunieMcpEntry', () => {
  it('removes only the target entry and preserves everything else', () => {
    const existingText = `${JSON.stringify(
      {
        someOtherTopLevelKey: 'keep',
        mcpServers: {
          context7: buildJunieEntry(context7),
          playwright: buildJunieEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    const { content, removed } = removeJunieMcpEntry(existingText, 'context7');
    expect(removed).toBe(true);
    const parsed = JSON.parse(content) as Record<string, unknown>;
    expect(parsed['someOtherTopLevelKey']).toBe('keep');
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);
    expect(servers['playwright']).toEqual(buildJunieEntry(playwright));
  });

  it('reports removed=false and leaves text untouched when the entry is absent', () => {
    const existingText = '{"mcpServers":{"playwright":{"command":"npx","args":[]}}}\n';
    const { content, removed } = removeJunieMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('reports removed=false when there is no mcpServers object', () => {
    const existingText = '{"other":1}\n';
    const { content, removed } = removeJunieMcpEntry(existingText, 'context7');
    expect(removed).toBe(false);
    expect(content).toBe(existingText);
  });

  it('throws on invalid existing JSON', () => {
    expect(() => removeJunieMcpEntry('{ nope', 'context7')).toThrow(/not valid JSON/);
  });
});

describe('planMcpInstall', () => {
  it('writes a fresh project mcp.json for a remote entry with a redacted diff', () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    const actions = junieAdapter.planMcpInstall(projectCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(configPath);
    expect(action.baseHash).toBeNull();
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } },
    });
    expect(action.redactedDiff).toContain('context7');
    expect(action.redactedDiff).toContain('https://mcp.context7.com/mcp');
    expect(action.content).not.toContain('${');
    expect(action.content).not.toContain('"type"');
  });

  it('writes the stdio shape for playwright', () => {
    const actions = junieAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
    });
    expect(action.content).not.toContain('"env"');
  });

  it('writes to the user-scope ~/.junie/mcp/mcp.json', () => {
    const configPath = join(homeDir, '.junie', 'mcp', 'mcp.json');
    const actions = junieAdapter.planMcpInstall(userCtx, context7);
    const action = writeFileAction(actions);
    expect(action.path).toBe(configPath);
    expect(action.baseHash).toBeNull();
    expect(action.description).toContain('user');
  });

  it('returns a warn-only plan when the entry is already up to date', () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify({ mcpServers: { context7: buildJunieEntry(context7) } }, null, 2)}\n`,
    );
    const actions = junieAdapter.planMcpInstall(projectCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('already up to date')]);
  });

  it('throws when the existing mcp.json is invalid JSON', () => {
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(join(projectRoot, '.junie', 'mcp', 'mcp.json'), '{ broken');
    expect(() => junieAdapter.planMcpInstall(projectCtx, context7)).toThrow(
      'Existing Junie mcp.json is not valid JSON; refusing to plan an overwrite',
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = junieAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('chains through the overlay: the second plan merges into pending content', () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    const first = writeFileAction(junieAdapter.planMcpInstall(projectCtx, context7));
    expect(first.baseHash).toBeNull();
    const overlay = new Map<string, string>([[configPath, first.content]]);
    const second = writeFileAction(
      junieAdapter.planMcpInstall(projectCtx, playwright, overlay),
    );
    const parsed = JSON.parse(second.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers['context7']).toEqual(buildJunieEntry(context7));
    expect(parsed.mcpServers['playwright']).toEqual(buildJunieEntry(playwright));
    // baseHash hashes the overlay content it merged against, not the disk file.
    expect(second.baseHash).toBe(sha256Text(first.content));
  });
});

describe('planSkillInstall and planRemoveSkill', () => {
  it('writes each file under skillsDir/<id>/ with null baseHash when absent', () => {
    const actions = junieAdapter.planSkillInstall(projectCtx, skill, [
      { relativePath: 'SKILL.md', content: '# Demo\n' },
      { relativePath: 'scripts/run.txt', content: 'hi' },
    ]);
    expect(actions).toHaveLength(2);
    const first = writeFileAction(actions);
    expect(first.path).toBe(join(projectRoot, '.junie', 'skills', 'demo-skill', 'SKILL.md'));
    expect(first.content).toBe('# Demo\n');
    expect(first.baseHash).toBeNull();
    expect(first.description).toContain('demo-skill');
  });

  it('uses the home skills directory for user scope and hashes existing files', () => {
    const file = join(homeDir, '.junie', 'skills', 'demo-skill', 'SKILL.md');
    mkdirSync(join(homeDir, '.junie', 'skills', 'demo-skill'), { recursive: true });
    writeFileSync(file, '# Old\n');
    const actions = junieAdapter.planSkillInstall(userCtx, skill, [
      { relativePath: 'SKILL.md', content: '# New\n' },
    ]);
    const action = writeFileAction(actions);
    expect(action.path).toBe(file);
    expect(action.baseHash).toBe(sha256Text('# Old\n'));
  });

  it('removes a skill dir that has SKILL.md and warns otherwise', () => {
    const dir = join(homeDir, '.junie', 'skills', 'demo-skill');
    expect(junieAdapter.planRemoveSkill(userCtx, 'demo-skill')).toHaveLength(1);
    expect(junieAdapter.planRemoveSkill(userCtx, 'demo-skill')[0]?.type).toBe('warn');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# Demo');
    expect(junieAdapter.planRemoveSkill(userCtx, 'demo-skill')).toEqual([
      {
        type: 'delete-dir',
        path: dir,
        description: 'Remove skill "demo-skill" from Junie skills directory',
      },
    ]);
  });
});

describe('planRemoveMcp', () => {
  it('removes the entry from project mcp.json without warning when unmodified', () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            context7: buildJunieEntry(context7),
            playwright: buildJunieEntry(playwright),
          },
        },
        null,
        2,
      )}\n`,
    );
    const actions = junieAdapter.planRemoveMcp(projectCtx, context7);
    const action = writeFileAction(actions, configPath);
    expect(JSON.parse(action.content)).toEqual({
      mcpServers: { playwright: buildJunieEntry(playwright) },
    });
    expect(warnMessages(actions)).toEqual([]);
    expect(action.baseHash).not.toBeNull();
  });

  it('prepends a modified-after-installation warning when the entry differs', () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { context7: { url: 'https://user-edited.example.com/mcp' } } }),
    );
    const actions = junieAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain(
      'modified after installation; removal will delete the current version',
    );
    expect(actions.some((a) => a.type === 'write-file')).toBe(true);
  });

  it('warns only when mcp.json is missing', () => {
    const actions = junieAdapter.planRemoveMcp(projectCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('warns only when the entry is absent', () => {
    mkdirSync(join(homeDir, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      join(homeDir, '.junie', 'mcp', 'mcp.json'),
      JSON.stringify({ mcpServers: { playwright: buildJunieEntry(playwright) } }),
    );
    const actions = junieAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('chains removals through the overlay', () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    const seed = `${JSON.stringify(
      {
        mcpServers: {
          context7: buildJunieEntry(context7),
          playwright: buildJunieEntry(playwright),
        },
      },
      null,
      2,
    )}\n`;
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(configPath, seed);
    const first = writeFileAction(junieAdapter.planRemoveMcp(projectCtx, context7));
    const overlay = new Map<string, string>([[configPath, first.content]]);
    const second = writeFileAction(junieAdapter.planRemoveMcp(projectCtx, playwright, overlay));
    const parsed = JSON.parse(second.content) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers).toEqual({});
    expect(second.baseHash).toBe(sha256Text(first.content));
  });
});

describe('readInstalled', () => {
  it('finds seeded skill dirs with SKILL.md and project mcp keys', async () => {
    const skillsBase = join(projectRoot, '.junie', 'skills');
    mkdirSync(join(skillsBase, 'alpha'), { recursive: true });
    writeFileSync(join(skillsBase, 'alpha', 'SKILL.md'), '# Alpha');
    mkdirSync(join(skillsBase, 'beta-no-skill'), { recursive: true });
    writeFileSync(join(skillsBase, 'beta-no-skill', 'README.md'), 'x');
    writeFileSync(join(skillsBase, 'stray.txt'), 'x');

    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.junie', 'mcp', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: buildJunieEntry(context7),
          playwright: buildJunieEntry(playwright),
        },
      }),
    );

    const installed = await junieAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha']);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reads user-scope state from ~/.junie', async () => {
    mkdirSync(join(homeDir, '.junie', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.junie', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    mkdirSync(join(homeDir, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      join(homeDir, '.junie', 'mcp', 'mcp.json'),
      JSON.stringify({ mcpServers: { context7: buildJunieEntry(context7) } }),
    );
    const installed = await junieAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual(['context7']);
  });

  it('reports empty state on missing/broken config instead of throwing', async () => {
    expect(await junieAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(join(projectRoot, '.junie', 'mcp', 'mcp.json'), '{ broken');
    expect((await junieAdapter.readInstalled(projectCtx)).mcpServers).toEqual([]);
  });
});

describe('validateConfig', () => {
  it('accepts valid JSON with an mcpServers object', async () => {
    const configPath = join(projectRoot, '.junie', 'mcp', 'mcp.json');
    mkdirSync(join(projectRoot, '.junie', 'mcp'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { context7: buildJunieEntry(context7) } }));
    expect(await junieAdapter.validateConfig(configPath)).toEqual({ valid: true, errors: [] });
  });

  it('treats an absent file as valid', async () => {
    expect(await junieAdapter.validateConfig(join(projectRoot, '.junie', 'mcp', 'mcp.json'))).toEqual(
      { valid: true, errors: [] },
    );
  });

  it('rejects invalid JSON', async () => {
    const configPath = join(projectRoot, 'mcp.json');
    writeFileSync(configPath, '{ not json');
    const result = await junieAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-object mcpServers value', async () => {
    const configPath = join(projectRoot, 'mcp.json');
    writeFileSync(configPath, JSON.stringify({ mcpServers: ['context7'] }));
    const result = await junieAdapter.validateConfig(configPath);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('mcpServers');
  });
});
