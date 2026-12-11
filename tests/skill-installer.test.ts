import { describe, expect, it } from 'vitest';
import {
  fetchGitHubSkillFiles,
  fetchLocalSkillFiles,
} from '../src/installers/skill-installer.js';
import { validateSkillFiles } from '../src/skills/validation.js';
import { CATALOG } from '../src/catalog/catalog.js';
import type { SkillEntry } from '../src/catalog/schema.js';
import { join, resolve } from 'node:path';

const VALID_SKILL_MD = ['---', 'name: demo', 'description: A demo skill for tests', '---', '', '# Demo', ''].join('\n');

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

function githubSkill(): SkillEntry {
  return CATALOG.skills.find((s) => s.id === 'frontend-design') as SkillEntry;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Mock GitHub contents API: root dir listing contains SKILL.md (file) and a
 * subdir "scripts" (dir); the subdir listing contains tool.py (file).
 */
function mockFetchImpl(overrides?: { rootEntries?: unknown; subEntries?: unknown }): typeof fetch {
  const rootEntries = overrides?.rootEntries ?? [
    { name: 'SKILL.md', path: 'skills/frontend-design/SKILL.md', type: 'file', size: VALID_SKILL_MD.length, content: b64(VALID_SKILL_MD), encoding: 'base64' },
    { name: 'scripts', path: 'skills/frontend-design/scripts', type: 'dir' },
  ];
  const subEntries = overrides?.subEntries ?? [
    { name: 'tool.py', path: 'skills/frontend-design/scripts/tool.py', type: 'file', size: 4, content: b64('pass'), encoding: 'base64' },
  ];
  return (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/contents/skills/frontend-design/scripts?')) return jsonResponse(subEntries);
    if (url.includes('/contents/skills/frontend-design?')) return jsonResponse(rootEntries);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('fetchGitHubSkillFiles', () => {
  it('walks dirs and decodes base64 file contents', async () => {
    const files = await fetchGitHubSkillFiles(githubSkill(), mockFetchImpl());
    expect(files).toHaveLength(2);
    expect(files.find((f) => f.relativePath === 'SKILL.md')?.content).toBe(VALID_SKILL_MD);
    expect(files.find((f) => f.relativePath === 'scripts/tool.py')?.content).toBe('pass');
    expect(() => validateSkillFiles(files)).not.toThrow();
  });

  it('rejects a traversal entry name', async () => {
    const fetchImpl = mockFetchImpl({
      rootEntries: [
        { name: '../evil', path: 'skills/frontend-design/../evil', type: 'file', content: b64('x'), encoding: 'base64' },
      ],
    });
    await expect(fetchGitHubSkillFiles(githubSkill(), fetchImpl)).rejects.toThrow(/traversal|\.\.|Unsafe/i);
  });

  it('rejects symlink entries', async () => {
    const fetchImpl = mockFetchImpl({
      rootEntries: [
        { name: 'link', path: 'skills/frontend-design/link', type: 'symlink' },
      ],
    });
    await expect(fetchGitHubSkillFiles(githubSkill(), fetchImpl)).rejects.toThrow(/symlink/i);
  });

  it('surfaces HTTP errors', async () => {
    const fetchImpl = (async () => new Response('boom', { status: 500 })) as typeof fetch;
    await expect(fetchGitHubSkillFiles(githubSkill(), fetchImpl)).rejects.toThrow(/500/);
  });

  it('pins the revision in the ?ref= query and sends no Authorization without a token', async () => {
    const entry = githubSkill();
    const revision = entry.upstream.kind === 'github' ? entry.upstream.revision : '';
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
      return jsonResponse([{ name: 'SKILL.md', path: 'skills/frontend-design/SKILL.md', type: 'file', content: b64(VALID_SKILL_MD), encoding: 'base64' }]);
    }) as typeof fetch;

    const prev = process.env['GITHUB_TOKEN'];
    const prevGh = process.env['GH_TOKEN'];
    delete process.env['GITHUB_TOKEN'];
    delete process.env['GH_TOKEN'];
    try {
      await fetchGitHubSkillFiles(entry, fetchImpl);
    } finally {
      if (prev !== undefined) process.env['GITHUB_TOKEN'] = prev;
      if (prevGh !== undefined) process.env['GH_TOKEN'] = prevGh;
    }

    expect(seen[0]!.url).toBe(
      `https://api.github.com/repos/anthropics/skills/contents/skills/frontend-design?ref=${revision}`,
    );
    expect(seen[0]!.headers['Authorization']).toBeUndefined();
    expect(seen[0]!.headers['User-Agent']).toBe('hackkit');
  });

  it('uses an override pinned revision (e.g. from hackkit.lock.json) as the ?ref=', async () => {
    const entry = githubSkill();
    const seenUris: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      seenUris.push(String(input));
      return jsonResponse([
        { name: 'SKILL.md', path: 'skills/frontend-design/SKILL.md', type: 'file', content: b64(VALID_SKILL_MD), encoding: 'base64' },
      ]);
    }) as typeof fetch;

    const pin = 'a'.repeat(40);
    await fetchGitHubSkillFiles(entry, fetchImpl, {
      kind: 'github',
      repo: entry.upstream.kind === 'github' ? entry.upstream.repo : 'x',
      revision: pin,
      path: entry.upstream.kind === 'github' ? entry.upstream.path : 'x',
    });
    expect(seenUris[0]).toContain(`?ref=${pin}`);
  });

  it('sends the token as a Bearer Authorization header when GITHUB_TOKEN is set', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = (async (_input: string | URL, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>);
      return jsonResponse([{ name: 'SKILL.md', path: 'skills/frontend-design/SKILL.md', type: 'file', content: b64(VALID_SKILL_MD), encoding: 'base64' }]);
    }) as typeof fetch;

    const prev = process.env['GITHUB_TOKEN'];
    process.env['GITHUB_TOKEN'] = 'test-token-123';
    try {
      await fetchGitHubSkillFiles(githubSkill(), fetchImpl);
    } finally {
      if (prev === undefined) delete process.env['GITHUB_TOKEN'];
      else process.env['GITHUB_TOKEN'] = prev;
    }

    expect(seen[0]!['Authorization']).toBe('Bearer test-token-123');
  });

  it('explains a 403 rate limit with a token hint instead of a bare status', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
      })) as typeof fetch;
    // Must be deterministic, not dependent on ambient shell env: clear the
    // token so the hint is the unauthenticated "set GITHUB_TOKEN" one.
    const prev = process.env['GITHUB_TOKEN'];
    const prevGh = process.env['GH_TOKEN'];
    delete process.env['GITHUB_TOKEN'];
    delete process.env['GH_TOKEN'];
    try {
      await expect(fetchGitHubSkillFiles(githubSkill(), fetchImpl)).rejects.toThrow(
        /rate limit exceeded.*GITHUB_TOKEN/,
      );
    } finally {
      if (prev !== undefined) process.env['GITHUB_TOKEN'] = prev;
      if (prevGh !== undefined) process.env['GH_TOKEN'] = prevGh;
    }
  });
});

describe('validateSkillFiles', () => {
  it('throws when SKILL.md is missing', () => {
    expect(() => validateSkillFiles([{ relativePath: 'README.md', content: '# hi' }])).toThrow(/SKILL\.md/);
  });

  it('throws when frontmatter lacks description', () => {
    const files = [{ relativePath: 'SKILL.md', content: '---\nname: demo\n---\n# Demo\n' }];
    expect(() => validateSkillFiles(files)).toThrow(/description/);
  });

  it('throws when SKILL.md has no frontmatter', () => {
    expect(() => validateSkillFiles([{ relativePath: 'SKILL.md', content: '# Demo\n' }])).toThrow(/frontmatter/);
  });
});

describe('fetchLocalSkillFiles', () => {
  it('fetches a bundled local skill and validates it', async () => {
    const entry = CATALOG.skills.find((s) => s.id === 'scope-to-demo') as SkillEntry;
    const packageRoot = resolve(join(import.meta.dirname ?? '', '..'));
    const files = await fetchLocalSkillFiles(entry, packageRoot);
    expect(files.map((f) => f.relativePath)).toContain('SKILL.md');
    expect(() => validateSkillFiles(files)).not.toThrow();
  });
});
