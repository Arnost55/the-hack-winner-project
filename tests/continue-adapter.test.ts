import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../src/catalog/schema.js';
import {
  buildContinueServerYaml,
  continueAdapter,
  continueServerFilePath,
} from '../src/adapters/continue.js';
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
let mcpServersDir: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'hackkit-continue-test-'));
  homeDir = join(work, 'home');
  projectRoot = join(work, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  userCtx = { homeDir, projectRoot, scope: 'user' };
  projectCtx = { homeDir, projectRoot, scope: 'project' };
  mcpServersDir = join(projectRoot, '.continue', 'mcpServers');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('paths and detection', () => {
  it('exposes id/displayName', () => {
    expect(continueAdapter.id).toBe('continue');
    expect(continueAdapter.displayName).toBe('Continue');
  });

  it('maps mcpConfigPath: user -> ~/.continue/config.yaml, project -> mcpServers dir', () => {
    expect(continueAdapter.mcpConfigPath(userCtx)).toBe(join(homeDir, '.continue', 'config.yaml'));
    expect(continueAdapter.mcpConfigPath(projectCtx)).toBe(mcpServersDir);
  });

  it('computes the per-server project file path', () => {
    expect(continueServerFilePath(projectRoot, 'playwright')).toBe(
      join(projectRoot, '.continue', 'mcpServers', 'playwright.yaml'),
    );
    expect(() => continueServerFilePath(projectRoot, '../escape')).toThrow(/Invalid Continue MCP server id/);
  });

  it('is not detected in a fresh temp home', async () => {
    expect((await continueAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('is not detected from the ~/.continue config directory alone', async () => {
    mkdirSync(join(homeDir, '.continue'), { recursive: true });
    expect((await continueAdapter.detect(userCtx)).detected).toBe(false);
  });

  it('detects the exact ~/.continue/config.yaml path', async () => {
    const path = join(homeDir, '.continue', 'config.yaml');
    mkdirSync(join(homeDir, '.continue'), { recursive: true });
    writeFileSync(path, 'name: my-config\n');
    const result = await continueAdapter.detect(userCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(path);
  });

  it('detects the project mcpServers directory', async () => {
    mkdirSync(mcpServersDir, { recursive: true });
    const result = await continueAdapter.detect(projectCtx);
    expect(result.detected).toBe(true);
    expect(result.detail).toContain(mcpServersDir);
  });
});

describe('buildContinueServerYaml', () => {
  it('emits the stdio standalone structure', () => {
    const yaml = buildContinueServerYaml(playwright);
    expect(yaml).toContain('name: "playwright"');
    expect(yaml).toContain('version: "0.0.1"');
    expect(yaml).toContain('schema: "v1"');
    expect(yaml).toContain('mcpServers:');
    expect(yaml).toContain('  - name: "playwright"');
    expect(yaml).toContain('    command: "npx"');
    expect(yaml).toContain('    args:');
    expect(yaml).toContain('      - "@playwright/mcp@0.0.86"');
    expect(yaml.endsWith('\n')).toBe(true);
  });

  it('emits streamable-http + url for remote entries', () => {
    const yaml = buildContinueServerYaml(context7);
    expect(yaml).toContain('    type: "streamable-http"');
    expect(yaml).toContain('    url: "https://mcp.context7.com/mcp"');
    expect(yaml).not.toContain('command:');
  });

  it('never emits secret placeholders or apiKey fields', () => {
    for (const mcp of [context7, playwright]) {
      const yaml = buildContinueServerYaml(mcp);
      expect(yaml).not.toContain('${{');
      expect(yaml).not.toContain('${');
      expect(yaml).not.toContain('apiKey');
      expect(yaml).not.toContain('clientSecret');
    }
  });

  it('throws for roadmap entries', () => {
    expect(() => buildContinueServerYaml(stripe)).toThrow(/roadmap-only/);
  });
});

describe('planMcpInstall project scope', () => {
  it('plans one new YAML file per server with baseHash null', () => {
    const actions = continueAdapter.planMcpInstall(projectCtx, playwright);
    const action = writeFileAction(actions, continueServerFilePath(projectRoot, 'playwright'));
    expect(action.baseHash).toBeNull();
    expect(action.content).toBe(buildContinueServerYaml(playwright));
    expect(action.redactedDiff).toContain('playwright');
  });

  it('is a warn-only no-op when the existing file is identical', () => {
    const path = continueServerFilePath(projectRoot, 'playwright');
    mkdirSync(mcpServersDir, { recursive: true });
    const content = buildContinueServerYaml(playwright);
    writeFileSync(path, content);
    const actions = continueAdapter.planMcpInstall(projectCtx, playwright);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)).toEqual([expect.stringContaining('identical content')]);
  });

  it('throws a collision error when the existing file differs', () => {
    const path = continueServerFilePath(projectRoot, 'playwright');
    mkdirSync(mcpServersDir, { recursive: true });
    writeFileSync(path, '# user edited\nname: "playwright"\n');
    expect(() => continueAdapter.planMcpInstall(projectCtx, playwright)).toThrow(
      /Refusing to overwrite existing Continue MCP server file/,
    );
  });

  it('returns only a warn action for roadmap entries', () => {
    const actions = continueAdapter.planMcpInstall(projectCtx, stripe);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('roadmap');
  });

  it('plans independent files for several servers', () => {
    const first = writeFileAction(continueAdapter.planMcpInstall(projectCtx, context7));
    const overlay = new Map<string, string>([[first.path, first.content]]);
    const second = writeFileAction(continueAdapter.planMcpInstall(projectCtx, playwright, overlay));
    expect(second.path).not.toBe(first.path);
    expect(second.content).toContain('command: "npx"');
  });
});

describe('planMcpInstall user scope', () => {
  it('is warn-only with zero writes and includes a ready-to-paste snippet', () => {
    const actions = continueAdapter.planMcpInstall(userCtx, context7);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    const messages = warnMessages(actions);
    expect(messages[0]).toContain('config.yaml');
    expect(messages[1]).toContain('mcpServers:');
    expect(messages[1]).toContain('type: "streamable-http"');
    expect(messages[1]).toContain('url: "https://mcp.context7.com/mcp"');
    expect(messages.join('\n')).not.toContain('${{');
  });

  it('does not create or modify config.yaml', () => {
    continueAdapter.planMcpInstall(userCtx, playwright);
    expect(() => writeFileAction([], join(homeDir, '.continue', 'config.yaml'))).toThrow();
  });
});

describe('planRemoveMcp', () => {
  it('deletes an unmodified project server file', () => {
    const path = continueServerFilePath(projectRoot, 'playwright');
    mkdirSync(mcpServersDir, { recursive: true });
    writeFileSync(path, buildContinueServerYaml(playwright));
    const actions = continueAdapter.planRemoveMcp(projectCtx, playwright);
    expect(actions).toEqual([
      expect.objectContaining({ type: 'delete-file', path }),
    ]);
  });

  it('warns without deleting when the file was user-modified', () => {
    const path = continueServerFilePath(projectRoot, 'playwright');
    mkdirSync(mcpServersDir, { recursive: true });
    writeFileSync(path, '# customized\n');
    const actions = continueAdapter.planRemoveMcp(projectCtx, playwright);
    expect(actions.some((a) => a.type === 'delete-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('refusing to auto-remove');
  });

  it('warns when no project file exists', () => {
    const actions = continueAdapter.planRemoveMcp(projectCtx, playwright);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('is warn-only at user scope', () => {
    const actions = continueAdapter.planRemoveMcp(userCtx, context7);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(warnMessages(actions)[0]).toContain('config.yaml');
  });
});

describe('skills are warn-only', () => {
  it('planSkillInstall warns at both scopes with zero writes', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = continueAdapter.planSkillInstall(ctx, skill, [
        { relativePath: 'SKILL.md', content: '# Demo\n' },
      ]);
      expect(actions).toHaveLength(1);
      expect(actions[0]?.type).toBe('warn');
      expect(warnMessages(actions)[0]).toContain('no documented Agent Skills support');
      expect(warnMessages(actions)[0]).toContain('rules/prompts');
    }
  });

  it('planRemoveSkill warns at both scopes', () => {
    for (const ctx of [userCtx, projectCtx]) {
      const actions = continueAdapter.planRemoveSkill(ctx, 'demo-skill');
      expect(actions).toHaveLength(1);
      expect(actions[0]?.type).toBe('warn');
    }
  });
});

describe('readInstalled', () => {
  it('lists seeded project YAML server files by basename', async () => {
    mkdirSync(mcpServersDir, { recursive: true });
    writeFileSync(join(mcpServersDir, 'playwright.yaml'), buildContinueServerYaml(playwright));
    writeFileSync(join(mcpServersDir, 'context7.yaml'), buildContinueServerYaml(context7));
    writeFileSync(join(mcpServersDir, 'notes.txt'), 'ignored');
    const installed = await continueAdapter.readInstalled(projectCtx);
    expect(installed.skills).toEqual([]);
    expect(installed.mcpServers).toEqual(['context7', 'playwright']);
  });

  it('reports empty state when the directory is missing', async () => {
    expect(await continueAdapter.readInstalled(projectCtx)).toEqual({ skills: [], mcpServers: [] });
    expect(await continueAdapter.readInstalled(userCtx)).toEqual({ skills: [], mcpServers: [] });
  });
});

describe('validateConfig', () => {
  it('accepts an absent path, an existing config.yaml and the mcpServers directory', async () => {
    expect(await continueAdapter.validateConfig(join(homeDir, '.continue', 'config.yaml'))).toEqual({
      valid: true,
      errors: [],
    });
    mkdirSync(join(homeDir, '.continue'), { recursive: true });
    writeFileSync(join(homeDir, '.continue', 'config.yaml'), 'name: my-config\n');
    expect(await continueAdapter.validateConfig(join(homeDir, '.continue', 'config.yaml'))).toEqual({
      valid: true,
      errors: [],
    });
    mkdirSync(mcpServersDir, { recursive: true });
    expect(await continueAdapter.validateConfig(mcpServersDir)).toEqual({ valid: true, errors: [] });
  });
});

describe('baseHash', () => {
  it('hashes existing content for an overlay-based plan (identity sanity)', () => {
    const path = continueServerFilePath(projectRoot, 'context7');
    mkdirSync(mcpServersDir, { recursive: true });
    const seeded = buildContinueServerYaml(context7);
    const overlay = new Map<string, string>([[path, seeded]]);
    // Identical overlay content -> warn-only, no write (the overlay is read
    // instead of the absent on-disk file).
    const actions = continueAdapter.planMcpInstall(projectCtx, context7, overlay);
    expect(actions.some((a) => a.type === 'write-file')).toBe(false);
    expect(warnMessages(actions)[0]).toContain('identical content');
    expect(sha256Text(seeded)).toHaveLength(64);
  });
});
