import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import { agentsAdapter } from '../src/adapters/agents.js';
import type { InstallContext } from '../src/adapters/types.js';
import { sha256Text, type PlanAction } from '../src/planner/plan.js';

const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7') as McpEntry;
const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright') as McpEntry;
const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe') as McpEntry;

const FILES = [
  { relativePath: 'SKILL.md', content: '---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n' },
  { relativePath: 'scripts/run.txt', content: 'hello\n' },
];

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

function assertWarnOnly(actions: PlanAction[]): void {
  expect(actions.length).toBeGreaterThan(0);
  expect(actions.some((a) => a.type === 'write-file')).toBe(false);
  expect(actions.some((a) => a.type === 'delete-dir')).toBe(false);
  expect(actions.some((a) => a.type === 'delete-file')).toBe(false);
  expect(actions.some((a) => a.type === 'run-command')).toBe(false);
  expect(actions.every((a) => a.type === 'warn')).toBe(true);
}

let work: string;
let homeDir: string;
let projectRoot: string;
let userCtx: InstallContext;
let projectCtx: InstallContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-agents-test-'));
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
  it('exposes the generic .agents id and display name', () => {
    expect(agentsAdapter.id).toBe('agents');
    expect(agentsAdapter.displayName).toBe('Generic .agents');
  });

  it('maps the shared .agents/skills dir for both scopes', () => {
    expect(agentsAdapter.skillsDir(userCtx)).toBe(join(homeDir, '.agents', 'skills'));
    expect(agentsAdapter.skillsDir(projectCtx)).toBe(join(projectRoot, '.agents', 'skills'));
  });

  it('mcpConfigPath is null in both scopes (no generic .agents MCP file)', () => {
    expect(agentsAdapter.mcpConfigPath(userCtx)).toBeNull();
    expect(agentsAdapter.mcpConfigPath(projectCtx)).toBeNull();
  });

  it('detects only when its own .agents/skills path exists', async () => {
    expect((await agentsAdapter.detect(userCtx)).detected).toBe(false);
    expect((await agentsAdapter.detect(projectCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.agents'), { recursive: true });
    expect((await agentsAdapter.detect(userCtx)).detected).toBe(false);
    mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true });
    const result = await agentsAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(join('.agents', 'skills'));
  });

  it('also detects the project-scope .agents/skills path', async () => {
    mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });
    const result = await agentsAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(join(projectRoot, '.agents', 'skills'));
  });
});

describe('planSkillInstall', () => {
  it('writes each file under .agents/skills/<id> with null baseHash when absent', () => {
    const actions = agentsAdapter.planSkillInstall(projectCtx, skill, FILES);
    const writes = writeFileActions(actions);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.path).toBe(
      join(projectRoot, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(writes[0]?.content).toBe(FILES[0]?.content);
    expect(writes[0]?.baseHash).toBeNull();
    expect(writes[0]?.description).toContain('demo-skill');
    expect(writes[1]?.path).toBe(
      join(projectRoot, '.agents', 'skills', 'demo-skill', 'scripts', 'run.txt'),
    );
    expect(writes[1]?.baseHash).toBeNull();
  });

  it('writes under the user-scope .agents/skills dir', () => {
    const writes = writeFileActions(agentsAdapter.planSkillInstall(userCtx, skill, FILES));
    expect(writes).toHaveLength(2);
    expect(writes[0]?.path).toBe(join(homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'));
  });

  it('uses the on-disk sha256 as baseHash when the file already exists', () => {
    const dir = join(projectRoot, '.agents', 'skills', 'demo-skill');
    mkdirSync(dir, { recursive: true });
    const existing = '---\nname: demo-skill\ndescription: Old\n---\n';
    writeFileSync(join(dir, 'SKILL.md'), existing);
    const writes = writeFileActions(agentsAdapter.planSkillInstall(projectCtx, skill, FILES));
    expect(writes[0]?.baseHash).toBe(sha256Text(existing));
    // The sibling file is still absent -> null baseHash.
    expect(writes[1]?.baseHash).toBeNull();
  });
});

describe('planRemoveSkill', () => {
  it('plans delete-dir for an installed skill (both scopes)', () => {
    for (const ctx of [projectCtx, userCtx]) {
      const dir = join(agentsAdapter.skillsDir(ctx), skill.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), '# Demo');
      expect(agentsAdapter.planRemoveSkill(ctx, skill.id)).toEqual([
        {
          type: 'delete-dir',
          path: dir,
          description: 'Remove skill "demo-skill" from .agents skills directory',
        },
      ]);
    }
  });

  it('warns when the skill is absent (no SKILL.md) and touches nothing', () => {
    const actions = agentsAdapter.planRemoveSkill(projectCtx, 'demo-skill');
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('nothing to remove');
    expect(existsSync(join(projectRoot, '.agents'))).toBe(false);
  });
});

describe('planMcpInstall / planRemoveMcp (warn-only, both scopes)', () => {
  it('planMcpInstall returns only a warn action for stdio entries', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = agentsAdapter.planMcpInstall(ctx, playwright);
      assertWarnOnly(actions);
      expect(actions).toHaveLength(1);
      const message = warnMessages(actions)[0] ?? '';
      expect(message).toContain('not auto-configured');
      expect(message).toContain('no generic .agents MCP config file is verified');
      expect(message).toContain("agent's own config file");
      expect(message).toContain(`${ctx.scope} scope`);
    }
  });

  it('planMcpInstall returns only a warn action for remote and roadmap entries too', () => {
    assertWarnOnly(agentsAdapter.planMcpInstall(userCtx, context7));
    assertWarnOnly(agentsAdapter.planMcpInstall(userCtx, stripe));
  });

  it('planMcpInstall ignores the overlay and writes nothing to disk', () => {
    const overlay = new Map<string, string>([
      [join(projectRoot, '.agents', 'mcp_config.json'), '{"mcpServers":{}}'],
    ]);
    assertWarnOnly(agentsAdapter.planMcpInstall(projectCtx, context7, overlay));
    expect(existsSync(join(projectRoot, '.agents'))).toBe(false);
    expect(existsSync(join(homeDir, '.agents'))).toBe(false);
  });

  it('planRemoveMcp returns only a warn action pointing at the agent config', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = agentsAdapter.planRemoveMcp(ctx, context7);
      assertWarnOnly(actions);
      expect(actions).toHaveLength(1);
      const message = warnMessages(actions)[0] ?? '';
      expect(message).toContain('not removed');
      expect(message).toContain('context7');
      expect(message).toContain('manually');
      expect(message).toContain(`${ctx.scope} scope`);
    }
  });

  it('never writes an Antigravity-style .agents/mcp_config.json', () => {
    agentsAdapter.planMcpInstall(projectCtx, context7);
    agentsAdapter.planRemoveMcp(projectCtx, context7);
    expect(existsSync(join(projectRoot, '.agents', 'mcp_config.json'))).toBe(false);
  });
});

describe('readInstalled', () => {
  it('lists child directories of .agents/skills and always returns mcpServers []', async () => {
    const base = join(projectRoot, '.agents', 'skills');
    mkdirSync(join(base, 'beta'), { recursive: true });
    writeFileSync(join(base, 'beta', 'SKILL.md'), '# Beta');
    mkdirSync(join(base, 'alpha'), { recursive: true });
    writeFileSync(join(base, 'alpha', 'SKILL.md'), '# Alpha');
    writeFileSync(join(base, 'stray.txt'), 'not a skill dir');
    const installed = await agentsAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual(['alpha', 'beta']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reads user-scope skills from homeDir and ignores any MCP file present', async () => {
    mkdirSync(join(homeDir, '.agents', 'skills', 'gamma'), { recursive: true });
    writeFileSync(join(homeDir, '.agents', 'skills', 'gamma', 'SKILL.md'), '# Gamma');
    mkdirSync(join(homeDir, '.agents'), { recursive: true });
    writeFileSync(
      join(homeDir, '.agents', 'mcp_config.json'),
      '{"mcpServers":{"context7":{}}}',
    );
    const installed = await agentsAdapter.readInstalled(userCtx);
    expect(installed.skills).toEqual(['gamma']);
    expect(installed.mcpServers).toEqual([]);
  });

  it('reports empty state on a missing skills dir instead of throwing', async () => {
    expect(await agentsAdapter.readInstalled(userCtx)).toEqual({ skills: [], mcpServers: [] });
    expect(await agentsAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
  });
});

describe('validateConfig', () => {
  it('always returns valid (missing and existing files alike)', async () => {
    const path = join(homeDir, '.agents', 'mcp_config.json');
    expect(await agentsAdapter.validateConfig(path)).toEqual({ valid: true, errors: [] });
    mkdirSync(join(homeDir, '.agents'), { recursive: true });
    writeFileSync(path, '{ not json');
    expect(await agentsAdapter.validateConfig(path)).toEqual({ valid: true, errors: [] });
  });
});
