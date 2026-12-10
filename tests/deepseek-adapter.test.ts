import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import { buildDeepSeekPatchSnippet, deepseekAdapter } from '../src/adapters/deepseek.js';
import type { InstallContext } from '../src/adapters/types.js';
import { sha256Text, type PlanAction } from '../src/planner/plan.js';

const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7') as McpEntry;
const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright') as McpEntry;
const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe') as McpEntry;

function makeSkill(id: string): SkillEntry {
  return {
    id,
    name: 'Demo Skill',
    description: 'Demo',
    categories: [],
    tags: [],
    author: 'Example',
    provenance: 'community',
    upstream: { kind: 'local', path: `skills/${id}` },
    verifiedAt: '2026-01-01',
    license: null,
    licenseVerified: false,
    requiresBinaries: [],
    dependencies: [],
  };
}

const FILES = [
  { relativePath: 'SKILL.md', content: '---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n' },
  { relativePath: 'scripts/run.txt', content: 'hello\n' },
];

function writeFileActions(actions: PlanAction[]): Extract<PlanAction, { type: 'write-file' }>[] {
  return actions.filter(
    (a): a is Extract<PlanAction, { type: 'write-file' }> => a.type === 'write-file',
  );
}

function warnMessages(actions: PlanAction[]): string[] {
  return actions
    .filter((a): a is Extract<PlanAction, { type: 'warn' }> => a.type === 'warn')
    .map((a) => a.message);
}

/** Every path an action plan touches (warn/run-command actions have none). */
function actionPaths(actions: PlanAction[]): string[] {
  const paths: string[] = [];
  for (const a of actions) {
    if (a.type === 'write-file' || a.type === 'delete-dir' || a.type === 'delete-file') {
      paths.push(a.path);
    }
  }
  return paths;
}

function seedSkill(ctx: InstallContext, id: string): string {
  const dir = join(deepseekAdapter.skillsDir(ctx), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: seeded\ndescription: Seeded\n---\n');
  return dir;
}

function assertNoMutatingActions(actions: PlanAction[]): void {
  expect(actions.some((a) => a.type === 'write-file')).toBe(false);
  expect(actions.some((a) => a.type === 'delete-dir')).toBe(false);
  expect(actions.some((a) => a.type === 'delete-file')).toBe(false);
  expect(actions.some((a) => a.type === 'run-command')).toBe(false);
  expect(actions.every((a) => a.type === 'warn')).toBe(true);
}

function assertNoYamlPaths(actions: PlanAction[]): void {
  for (const p of actionPaths(actions)) {
    expect(p.endsWith('.yml')).toBe(false);
    expect(p.endsWith('.yaml')).toBe(false);
  }
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-deepseek-test-'));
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
  it('exposes id/displayName and the real skillsDir for both scopes', () => {
    expect(deepseekAdapter.id).toBe('deepseek');
    expect(deepseekAdapter.displayName).toBe('DeepSeek Harness');
    expect(deepseekAdapter.skillsDir(projectCtx)).toBe(
      join(projectRoot, '.dsh', 'skills'),
    );
    expect(deepseekAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.dsh', 'skills'));
  });

  it('mcpConfigPath is null in both scopes', () => {
    expect(deepseekAdapter.mcpConfigPath(userCtx)).toBeNull();
    expect(deepseekAdapter.mcpConfigPath(projectCtx)).toBeNull();
  });

  it('does not detect from the ~/.dsh directory alone', async () => {
    expect((await deepseekAdapter.detect(userCtx)).detected).toBe(false);
    expect((await deepseekAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.dsh'), { recursive: true });
    expect((await deepseekAdapter.detect(userCtx)).detected).toBe(false);
    expect((await deepseekAdapter.detect(projectCtx)).detected).toBe(false);
  });

  it('detects the exact user-scope skills directory', async () => {
    const skillsDir = join(homeDir, '.dsh', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await deepseekAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });

  it('detects the exact project-scope skills directory', async () => {
    const skillsDir = join(projectRoot, '.dsh', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const result = await deepseekAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(skillsDir);
  });
});

describe('planSkillInstall', () => {
  it('writes one write-file action per file under the project skills root', () => {
    const skill = makeSkill('demo-skill');
    const actions = deepseekAdapter.planSkillInstall(projectCtx, skill, FILES);
    assertNoYamlPaths(actions);
    const writes = writeFileActions(actions);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.path).toBe(
      join(projectRoot, '.dsh', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(writes[0]?.content).toBe(FILES[0]?.content);
    expect(writes[0]?.baseHash).toBeNull();
    expect(writes[1]?.path).toBe(
      join(projectRoot, '.dsh', 'skills', 'demo-skill', 'scripts', 'run.txt'),
    );
  });

  it('writes under the user skills root at user scope', () => {
    const skill = makeSkill('demo-skill');
    const actions = deepseekAdapter.planSkillInstall(userCtx, skill, FILES);
    const writes = writeFileActions(actions);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.path).toBe(join(homeDir, '.dsh', 'skills', 'demo-skill', 'SKILL.md'));
    assertNoYamlPaths(actions);
  });

  it('uses the on-disk baseHash when the skill file already exists', () => {
    const dir = join(projectRoot, '.dsh', 'skills', 'demo-skill');
    mkdirSync(dir, { recursive: true });
    const existing = '---\nname: demo-skill\ndescription: Old\n---\n';
    writeFileSync(join(dir, 'SKILL.md'), existing);
    const actions = deepseekAdapter.planSkillInstall(projectCtx, makeSkill('demo-skill'), FILES);
    expect(writeFileActions(actions)[0]?.baseHash).toBe(sha256Text(existing));
  });

  it('throws for an invalid skill id (kebab-case assert)', () => {
    const bad = makeSkill('Bad_ID');
    expect(() =>
      deepseekAdapter.planSkillInstall(projectCtx, bad, FILES),
    ).toThrow(/kebab-case/);
    expect(() => deepseekAdapter.planSkillInstall(userCtx, bad, FILES)).toThrow(/Bad_ID/);
  });

  it('throws for other non-kebab ids', () => {
    for (const id of ['-leading-dash', 'trailing-', 'double--dash', 'UPPER', 'has space', '../escape', 'dot.name']) {
      expect(() => deepseekAdapter.planSkillInstall(projectCtx, makeSkill(id), FILES)).toThrow(
        /kebab-case/,
      );
    }
  });
});

describe('planRemoveSkill', () => {
  it('plans delete-dir for an installed skill (both scopes)', () => {
    for (const ctx of [projectCtx, userCtx]) {
      const skill = makeSkill('demo-skill');
      const dir = seedSkill(ctx, skill.id);
      const actions = deepseekAdapter.planRemoveSkill(ctx, skill.id);
      assertNoYamlPaths(actions);
      expect(actions).toEqual([
        {
          type: 'delete-dir',
          path: dir,
          description: `Remove skill "${skill.id}" from DeepSeek Harness skills directory`,
        },
      ]);
    }
  });

  it('warns when the skill is absent (no SKILL.md)', () => {
    const actions = deepseekAdapter.planRemoveSkill(projectCtx, 'demo-skill');
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('nothing to remove');
  });

  it('throws for an invalid skill id', () => {
    expect(() => deepseekAdapter.planRemoveSkill(userCtx, 'Bad_ID')).toThrow(/kebab-case/);
  });
});

describe('buildDeepSeekPatchSnippet', () => {
  it('builds the stdio snippet with quoted args and no env/url', () => {
    const snippet = buildDeepSeekPatchSnippet(playwright);
    expect(snippet).toContain('- insert:');
    expect(snippet).toContain('id: mcp-playwright');
    expect(snippet).toContain(`name: '@deepseek-ai/dsh-mcp-client'`);
    expect(snippet).toContain('serverName: playwright');
    expect(snippet).toContain('transport: stdio');
    expect(snippet).toContain('command: npx');
    expect(snippet).toContain(`args: ['@playwright/mcp@0.0.86']`);
    expect(snippet).not.toContain('url:');
    expect(snippet).not.toContain('env');
  });

  it('builds the remote snippet with streamable-http transport and url, no command/args', () => {
    const snippet = buildDeepSeekPatchSnippet(context7);
    expect(snippet).toContain('id: mcp-context7');
    expect(snippet).toContain('serverName: context7');
    expect(snippet).toContain('transport: streamable-http');
    expect(snippet).toContain('url: https://mcp.context7.com/mcp');
    expect(snippet).not.toContain('command:');
    expect(snippet).not.toContain('args:');
  });

  it('escapes single quotes in args by doubling (YAML single-quoted scalars)', () => {
    const tricky: McpEntry = {
      ...playwright,
      install: { kind: 'stdio', command: 'npx', args: ["it's", 'a-b_c'], packageName: 'x' },
    };
    const snippet = buildDeepSeekPatchSnippet(tricky);
    expect(snippet).toContain(`args: ['it''s', 'a-b_c']`);
  });

  it('emits an empty flow list for a stdio entry with no args', () => {
    const bare: McpEntry = {
      ...playwright,
      install: { kind: 'stdio', command: 'npx', args: [], packageName: 'x' },
    };
    expect(buildDeepSeekPatchSnippet(bare)).toContain('args: []');
  });

  it('throws for roadmap entries', () => {
    expect(() => buildDeepSeekPatchSnippet(stripe)).toThrow(/roadmap-only/);
  });

  it('throws for an invalid serverName', () => {
    const badDot: McpEntry = { ...context7, id: 'bad.name' };
    expect(() => buildDeepSeekPatchSnippet(badDot)).toThrow(/serverName/);
    const tooLong: McpEntry = { ...context7, id: 'a'.repeat(33) };
    expect(() => buildDeepSeekPatchSnippet(tooLong)).toThrow(/serverName/);
  });
});

describe('planMcpInstall (warn-only, both scopes)', () => {
  it('returns only warns, zero mutating actions, with cordis.patch.yml + snippet (remote)', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = deepseekAdapter.planMcpInstall(ctx, context7);
      assertNoMutatingActions(actions);
      assertNoYamlPaths(actions);
      expect(actions).toHaveLength(2);
      const messages = warnMessages(actions);
      expect(messages[0]).toContain('not auto-configured');
      expect(messages[0]).toContain('cordis.patch.yml');
      const all = messages.join('\n');
      expect(all).toContain('id: mcp-context7');
      expect(all).toContain('transport: streamable-http');
      expect(all).toContain('serverName: context7');
      expect(all).toContain('!!js process.env.NAME');
    }
  });

  it('embeds the stdio snippet with command and quoted args; no url/env/headers lines', () => {
    const actions = deepseekAdapter.planMcpInstall(userCtx, playwright);
    assertNoMutatingActions(actions);
    const all = warnMessages(actions).join('\n');
    expect(all).toContain('id: mcp-playwright');
    expect(all).toContain('transport: stdio');
    expect(all).toContain('command: npx');
    expect(all).toContain(`args: ['@playwright/mcp@0.0.86']`);
    expect(all).not.toContain('url:');
    expect(all).not.toContain('headers');
    // env appears only in the !!js process.env.NAME guidance, never as a config block
    expect(all).not.toContain('env:');
  });

  it('names the scope in the first warning', () => {
    expect(warnMessages(deepseekAdapter.planMcpInstall(projectCtx, context7))[0]).toContain(
      'project scope',
    );
    expect(warnMessages(deepseekAdapter.planMcpInstall(userCtx, context7))[0]).toContain(
      'user scope',
    );
  });

  it('roadmap entries are warn-only WITHOUT a snippet (single warn, no insert block)', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = deepseekAdapter.planMcpInstall(ctx, stripe);
      assertNoMutatingActions(actions);
      expect(actions).toHaveLength(1);
      const message = warnMessages(actions)[0] ?? '';
      expect(message).toContain('roadmap');
      expect(message).not.toContain('- insert:');
      expect(message).not.toContain('id: mcp-stripe');
    }
  });

  it('never touches files on disk: plans leave the tmp tree unchanged', () => {
    deepseekAdapter.planMcpInstall(userCtx, context7);
    deepseekAdapter.planMcpInstall(projectCtx, playwright);
    const patchP = join(projectRoot, 'cordis.patch.yml');
    const patchH = join(homeDir, '.dsh', 'cordis.patch.yml');
    expect(existsSync(patchP)).toBe(false);
    expect(existsSync(patchH)).toBe(false);
    expect(existsSync(join(projectRoot, '.dsh'))).toBe(false);
    expect(existsSync(join(homeDir, '.dsh'))).toBe(false);
  });

  it('ignores the overlay (no chained writes) and still warns only', () => {
    const overlay = new Map<string, string>([[join(homeDir, '.dsh', 'cordis.patch.yml'), 'x']]);
    const actions = deepseekAdapter.planMcpInstall(userCtx, context7, overlay);
    assertNoMutatingActions(actions);
    expect(existsSync(join(homeDir, '.dsh', 'cordis.patch.yml'))).toBe(false);
  });

  it('throws for an invalid serverName before producing any warn', () => {
    const bad: McpEntry = { ...context7, id: 'bad.name' };
    expect(() => deepseekAdapter.planMcpInstall(userCtx, bad)).toThrow(/serverName/);
  });
});

describe('planRemoveMcp (warn-only, both scopes)', () => {
  it('returns a single warn with manual-removal guidance and the mcp-<id> reference', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = deepseekAdapter.planRemoveMcp(ctx, context7);
      assertNoMutatingActions(actions);
      assertNoYamlPaths(actions);
      expect(actions).toHaveLength(1);
      const message = warnMessages(actions)[0] ?? '';
      expect(message).toContain('hackkit never edited dsh patch files');
      expect(message).toContain('mcp-context7');
      expect(message).toContain('cordis.patch.yml');
      expect(message).toContain('manually');
    }
  });

  it('warns for roadmap ids too, still referencing the mcp-<id> block', () => {
    const actions = deepseekAdapter.planRemoveMcp(userCtx, stripe);
    assertNoMutatingActions(actions);
    expect(warnMessages(actions)[0]).toContain('mcp-stripe');
  });

  it('never touches files on disk', () => {
    deepseekAdapter.planRemoveMcp(userCtx, context7);
    deepseekAdapter.planRemoveMcp(projectCtx, playwright);
    expect(existsSync(join(homeDir, '.dsh'))).toBe(false);
    expect(existsSync(join(projectRoot, '.dsh'))).toBe(false);
  });
});

describe('readInstalled', () => {
  it('lists seeded skills (SKILL.md dirs only) and always returns mcpServers []', async () => {
    seedSkill(userCtx, 'alpha-skill');
    seedSkill(userCtx, 'beta');
    const notASkill = join(deepseekAdapter.skillsDir(userCtx), 'no-skill-md');
    mkdirSync(notASkill, { recursive: true });
    // Even with a hand-authored patch file present, mcpServers stays [].
    mkdirSync(join(homeDir, '.dsh'), { recursive: true });
    writeFileSync(
      join(homeDir, '.dsh', 'cordis.patch.yml'),
      '- insert:\n    - id: mcp-context7\n',
    );
    const installed = await deepseekAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['alpha-skill', 'beta']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reads project-scope skills from the project root', async () => {
    seedSkill(projectCtx, 'proj-skill');
    const installed = await deepseekAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['proj-skill']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reports empty state on missing skills dir instead of throwing', async () => {
    expect(await deepseekAdapter.readInstalled(userCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
    expect(await deepseekAdapter.readInstalled(projectCtx)).toEqual({
      skills: [],
      mcpServers: [],
    });
  });
});

describe('validateConfig', () => {
  it('always returns valid (missing and existing files alike)', async () => {
    const missing = join(homeDir, '.dsh', 'cordis.patch.yml');
    expect(await deepseekAdapter.validateConfig(missing)).toEqual({
      valid: true,
      errors: [],
    });
    mkdirSync(join(homeDir, '.dsh'), { recursive: true });
    writeFileSync(missing, '- insert:\n    - id: mcp-context7\n');
    expect(await deepseekAdapter.validateConfig(missing)).toEqual({
      valid: true,
      errors: [],
    });
  });
});

describe('no plan touches a YAML path', () => {
  it('asserts across every plan method and both scopes', () => {
    const skill = makeSkill('demo-skill');
    seedSkill(userCtx, 'demo-skill');
    const plans: PlanAction[][] = [
      deepseekAdapter.planSkillInstall(userCtx, skill, FILES),
      deepseekAdapter.planSkillInstall(projectCtx, skill, FILES),
      deepseekAdapter.planRemoveSkill(userCtx, 'demo-skill'),
      deepseekAdapter.planRemoveSkill(projectCtx, 'demo-skill'),
      deepseekAdapter.planMcpInstall(userCtx, context7),
      deepseekAdapter.planMcpInstall(projectCtx, context7),
      deepseekAdapter.planMcpInstall(userCtx, playwright),
      deepseekAdapter.planMcpInstall(projectCtx, playwright),
      deepseekAdapter.planMcpInstall(userCtx, stripe),
      deepseekAdapter.planRemoveMcp(userCtx, context7),
      deepseekAdapter.planRemoveMcp(projectCtx, playwright),
    ];
    for (const plan of plans) {
      assertNoYamlPaths(plan);
    }
    // Only the skill install/remove methods may mutate anything at all.
    for (const plan of plans.slice(4)) {
      assertNoMutatingActions(plan);
    }
  });
});
