import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkFetchedSkillFiles } from '../src/cli/cli.js';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const distCli = join(root, 'dist', 'cli', 'index.js');
const srcCli = join(root, 'src', 'cli', 'index.ts');
const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const cliPrefix: string[] = existsSync(distCli) ? [distCli] : [tsxCli, srcCli];

const tempRoots: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function makeHomeProj(): { home: string; proj: string } {
  const home = makeTemp('hackkit-home-');
  const proj = makeTemp('hackkit-proj-');
  return { home, proj };
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], home: string, proj: string): RunResult {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), NO_COLOR: '1' };
  delete env['HACKKIT_HOME'];
  const fullArgs = [...cliPrefix, '--home', home, '--project-root', proj, ...args];
  const res = spawnSync(process.execPath, fullArgs, { cwd: proj, env, encoding: 'utf8', timeout: 55000 });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function seedKeepmeMcp(proj: string): void {
  const doc = {
    mcpServers: {
      keepme: { command: 'echo', args: ['keep'] },
    },
    extraTopKey: 'keep-me',
  };
  writeFileSync(join(proj, '.mcp.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function setupInstalled(): { home: string; proj: string; result: RunResult } {
  const { home, proj } = makeHomeProj();
  seedKeepmeMcp(proj);
  const result = runCli(
    [
      'init',
      '--scope',
      'project',
      '--agents',
      'claude-code,codex',
      '--skills',
      'scope-to-demo',
      '--mcp',
      'playwright,context7',
      '--yes',
    ],
    home,
    proj,
  );
  return { home, proj, result };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
});

describe('checkFetchedSkillFiles', () => {
  const skillMd = (name: string): { relativePath: string; content: string }[] => [
    {
      relativePath: 'SKILL.md',
      content: `---\nname: ${name}\ndescription: A demo skill for tests\n---\n\n# Demo\n`,
    },
  ];

  it('warns (does not throw) when a GitHub skill name differs from its upstream directory', () => {
    // Mirrors the production bug: vercel-labs ships skills/react-best-practices
    // whose frontmatter name is vercel-react-best-practices.
    const warnings = checkFetchedSkillFiles(
      { id: 'react-best-practices', upstream: { kind: 'github', path: 'skills/react-best-practices' } },
      skillMd('vercel-react-best-practices'),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('react-best-practices');
    expect(warnings[0]).toContain('vercel-react-best-practices');
  });

  it('returns no warnings for a GitHub skill whose name matches its directory', () => {
    const warnings = checkFetchedSkillFiles(
      { id: 'frontend-design', upstream: { kind: 'github', path: 'skills/frontend-design' } },
      skillMd('frontend-design'),
    );
    expect(warnings).toEqual([]);
  });

  it('still throws on other GitHub frontmatter errors', () => {
    const files = [{ relativePath: 'SKILL.md', content: '---\nname: demo\n---\n# Demo\n' }];
    expect(() =>
      checkFetchedSkillFiles({ id: 'x', upstream: { kind: 'github', path: 'skills/x' } }, files),
    ).toThrow(/description is required/);
  });

  it('keeps local skills strict about the directory name', () => {
    expect(() =>
      checkFetchedSkillFiles(
        { id: 'scope-to-demo', upstream: { kind: 'local', path: 'skills/scope-to-demo' } },
        skillMd('something-else'),
      ),
    ).toThrow(/name must match the skill directory/);
  });
});

describe('hackkit CLI', () => {
  it('list shows catalog entries', () => {
    const { home, proj } = makeHomeProj();
    const res = runCli(['list'], home, proj);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('frontend-design');
    expect(res.stdout).toContain('roadmap');
    expect(res.stdout).toContain('context7');
  }, 60000);

  it('init installs skill + mcp for both adapters and writes manifest/state', () => {
    const { home, proj, result } = setupInstalled();
    expect(result.status).toBe(0);

    expect(existsSync(join(proj, '.claude', 'skills', 'scope-to-demo', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(proj, '.agents', 'skills', 'scope-to-demo', 'SKILL.md'))).toBe(true);

    const mcpJson = JSON.parse(readFileSync(join(proj, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
      extraTopKey?: string;
    };
    expect(mcpJson.mcpServers['context7']).toBeDefined();
    expect(mcpJson.mcpServers['keepme']).toBeDefined();
    expect(mcpJson.extraTopKey).toBe('keep-me');

    const toml = readFileSync(join(proj, '.codex', 'config.toml'), 'utf8');
    expect(toml).toContain('[mcp_servers.playwright]');

    expect(existsSync(join(proj, 'hackkit.json'))).toBe(true);
    expect(existsSync(join(proj, 'hackkit.lock.json'))).toBe(true);
    expect(existsSync(join(home, '.hackkit', 'state.json'))).toBe(true);

    expect(result.stdout.toLowerCase()).toContain('does not complete authentication');
    expect(result.stdout).not.toContain('${');
  }, 60000);

  it('rerunning init leaves .mcp.json byte-identical', () => {
    const { home, proj, result } = setupInstalled();
    expect(result.status).toBe(0);
    const before = readFileSync(join(proj, '.mcp.json'));
    const rerun = runCli(
      [
        'init',
        '--scope',
        'project',
        '--agents',
        'claude-code,codex',
        '--skills',
        'scope-to-demo',
        '--mcp',
        'playwright,context7',
        '--yes',
      ],
      home,
      proj,
    );
    expect(rerun.status).toBe(0);
    const after = readFileSync(join(proj, '.mcp.json'));
    expect(after.equals(before)).toBe(true);
  }, 60000);

  it('dry-run writes nothing', () => {
    const { home, proj } = makeHomeProj();
    const res = runCli(
      [
        'init',
        '--scope',
        'project',
        '--agents',
        'claude-code,codex',
        '--skills',
        'scope-to-demo',
        '--mcp',
        'playwright,context7',
        '--dry-run',
        '--yes',
      ],
      home,
      proj,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Dry run: no files were written.');
    expect(readdirSync(proj)).toHaveLength(0);
    const hackkitHome = join(home, '.hackkit');
    const hasState = existsSync(join(hackkitHome, 'state.json'));
    expect(hasState).toBe(false);
  }, 60000);

  it('requires --yes for noninteractive writes', () => {
    const { home, proj } = makeHomeProj();
    const res = runCli(
      [
        'init',
        '--scope',
        'project',
        '--agents',
        'claude-code',
        '--skills',
        'scope-to-demo',
      ],
      home,
      proj,
    );
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/--yes/);
    expect(existsSync(join(proj, '.mcp.json'))).toBe(false);
  }, 60000);

  it('rejects unknown skill ids', () => {
    const { home, proj } = makeHomeProj();
    const res = runCli(
      [
        'init',
        '--scope',
        'project',
        '--agents',
        'claude-code',
        '--skills',
        'no-such-skill',
        '--yes',
      ],
      home,
      proj,
    );
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain('no-such-skill');
  }, 60000);

  it('doctor passes after install and fails on empty project', () => {
    const { home, proj, result } = setupInstalled();
    expect(result.status).toBe(0);
    const ok = runCli(['doctor'], home, proj);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/L1|L4|action-required/i);

    const empty = makeHomeProj();
    const bad = runCli(['doctor'], empty.home, empty.proj);
    expect(bad.status).not.toBe(0);
  }, 60000);

  it('remove deletes skill dirs and mcp entries but keeps unrelated servers', () => {
    const { home, proj, result } = setupInstalled();
    expect(result.status).toBe(0);
    const res = runCli(
      ['remove', '--skills', 'scope-to-demo', '--mcp', 'playwright', '--yes'],
      home,
      proj,
    );
    expect(res.status).toBe(0);
    expect(existsSync(join(proj, '.claude', 'skills', 'scope-to-demo'))).toBe(false);
    expect(existsSync(join(proj, '.agents', 'skills', 'scope-to-demo'))).toBe(false);

    const mcpJson = JSON.parse(readFileSync(join(proj, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpJson.mcpServers['keepme']).toBeDefined();

    const manifest = JSON.parse(readFileSync(join(proj, 'hackkit.json'), 'utf8')) as {
      skills: string[];
    };
    expect(manifest.skills).not.toContain('scope-to-demo');
  }, 60000);

  it('NO_COLOR output contains no ANSI escapes', () => {
    const { home, proj } = makeHomeProj();
    mkdirSync(proj, { recursive: true });
    const res = runCli(
      [
        'init',
        '--scope',
        'project',
        '--agents',
        'claude-code',
        '--skills',
        'scope-to-demo',
        '--yes',
      ],
      home,
      proj,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain('\x1b[');
    expect(res.stderr).not.toContain('\x1b[');
  }, 60000);

  it('re-running init preserves the lockfile installedAt (not a fresh install)', () => {
    const { home, proj, result } = setupInstalled();
    expect(result.status).toBe(0);
    const firstLock = JSON.parse(readFileSync(join(proj, 'hackkit.lock.json'), 'utf8')) as {
      installedAt: string;
    };
    const rerun = runCli(
      [
        'init',
        '--scope',
        'project',
        '--agents',
        'claude-code,codex',
        '--skills',
        'scope-to-demo',
        '--mcp',
        'playwright,context7',
        '--yes',
      ],
      home,
      proj,
    );
    expect(rerun.status).toBe(0);
    const secondLock = JSON.parse(readFileSync(join(proj, 'hackkit.lock.json'), 'utf8')) as {
      installedAt: string;
    };
    expect(secondLock.installedAt).toBe(firstLock.installedAt);
  }, 60000);

  it('install hydrates agent files + state.json on a fresh machine from manifest+lock', () => {
    // Machine A sets the setup up; "clone" copies the shareable files to a fresh
    // machine with a brand-new home and project (no state.json, no agent dirs).
    const source = setupInstalled();
    expect(source.result.status).toBe(0);
    const { proj: freshProj } = makeHomeProj();
    const home = makeTemp('hackkit-fresh-home-');
    writeFileSync(join(freshProj, 'hackkit.json'), readFileSync(join(source.proj, 'hackkit.json')), 'utf8');
    writeFileSync(
      join(freshProj, 'hackkit.lock.json'),
      readFileSync(join(source.proj, 'hackkit.lock.json')),
      'utf8',
    );

    const res = runCli(['install', '--scope', 'project', '--yes'], home, freshProj);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Installed');
    // Agent configs are hydrated.
    expect(existsSync(join(freshProj, '.claude', 'skills', 'scope-to-demo', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(freshProj, '.agents', 'skills', 'scope-to-demo', 'SKILL.md'))).toBe(true);
    const mcpJson = JSON.parse(readFileSync(join(freshProj, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpJson.mcpServers['context7']).toBeDefined();
    // Machine-local state now records content hashes so doctor L5 / remove work.
    const state = JSON.parse(readFileSync(join(home, '.hackkit', 'state.json'), 'utf8')) as {
      installs: Record<string, Record<string, { contentHashes?: Record<string, string> }>>;
    };
    const skillState = state.installs['claude-code']?.['scope-to-demo'];
    expect(skillState).toBeDefined();
    expect(skillState?.contentHashes?.['SKILL.md']).toMatch(/^[0-9a-f]{64}$/);
    // The shareable files are left untouched.
    expect(readFileSync(join(freshProj, 'hackkit.lock.json'), 'utf8')).toBe(
      readFileSync(join(source.proj, 'hackkit.lock.json'), 'utf8'),
    );
  }, 60000);

  it('install --dry-run previews and writes nothing', () => {
    const source = setupInstalled();
    expect(source.result.status).toBe(0);
    const { proj: freshProj } = makeHomeProj();
    const home = makeTemp('hackkit-dry-home-');
    writeFileSync(join(freshProj, 'hackkit.json'), readFileSync(join(source.proj, 'hackkit.json')), 'utf8');
    writeFileSync(
      join(freshProj, 'hackkit.lock.json'),
      readFileSync(join(source.proj, 'hackkit.lock.json')),
      'utf8',
    );

    const res = runCli(['install', '--scope', 'project', '--dry-run', '--yes'], home, freshProj);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Dry run: no files were written.');
    expect(existsSync(join(freshProj, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.hackkit', 'state.json'))).toBe(false);
  }, 60000);

  it('install fails with a clear CliError when no manifest/lock file exists', () => {
    const { home, proj } = makeHomeProj();
    const res = runCli(['install', '--scope', 'project', '--yes'], home, proj);
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/no hackkit\.json/i);
    expect(`${res.stdout}\n${res.stderr}`).toContain('install');
  }, 60000);

  it('init shows preset Notes in the plan preview', () => {
    const { home, proj } = makeHomeProj();
    const res = runCli(
      ['init', '--scope', 'project', '--agents', 'claude-code', '--preset', 'hackathon-core', '--yes'],
      home,
      proj,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Notes:');
    expect(res.stdout).toContain('Suggestion only');
  }, 60000);
});
