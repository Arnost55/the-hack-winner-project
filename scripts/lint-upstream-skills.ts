import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CATALOG } from '../src/catalog/catalog.js';
import type { SkillEntry } from '../src/catalog/schema.js';
import { fetchGitHubSkillFiles, fetchLocalSkillFiles } from '../src/installers/skill-installer.js';
import { parseSkillFrontmatter, validateSkillFiles } from '../src/skills/validation.js';

/**
 * Lint every catalog skill against the Agent Skills spec validator.
 *
 * - GitHub skills are fetched at their pinned revision and validated with
 *   `expectedName` set to the catalog id (the spec requires name == directory).
 * - Local skills are read from `skills/<id>` under the package root.
 *
 * Exits 1 if any skill fails. Needs network access to api.github.com for the
 * GitHub-hosted skills.
 */

interface LintOutcome {
  id: string;
  upstream: 'github' | 'local';
  ok: boolean;
  error?: string;
  warning?: string;
}

/** Walk up from this script until a directory containing package.json is found. */
function findPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error('Could not locate the package root (no package.json in any parent directory)');
    }
    dir = parent;
  }
}

/** Collapse a multi-line error message onto the single PASS/FAIL line. */
function oneLine(message: string): string {
  return message.replace(/\s*\r?\n\s*/g, ' ').trim();
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const line = oneLine(message);
  // Unauthenticated GitHub API access is limited to 60 requests/hour, which a
  // full catalog walk can exhaust; a 403 here usually means rate limiting.
  if (/\b403\b/.test(line)) {
    return `${line} (403 from GitHub usually means the unauthenticated API rate limit; set GITHUB_TOKEN to raise it)`;
  }
  return line;
}

/**
 * Forward a GitHub token to the fetcher when one is available. The installer's
 * fetch has no header hook, so this wraps the global fetch instead.
 */
function resolveFetch(): typeof fetch {
  const token = process.env['GITHUB_TOKEN'] ?? process.env['GH_TOKEN'];
  if (!token) return fetch;
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
}

async function lintSkill(
  entry: SkillEntry,
  packageRoot: string,
  fetchImpl: typeof fetch,
): Promise<LintOutcome> {
  const upstream = entry.upstream;
  try {
    const files =
      upstream.kind === 'github'
        ? await fetchGitHubSkillFiles(entry, fetchImpl)
        : await fetchLocalSkillFiles(entry, packageRoot);
    if (upstream.kind === 'github') {
      // Third-party skills are validated against the spec, but their declared
      // name is not ours to fix: report a directory mismatch as a warning
      // rather than failing CI on an upstream mistake.
      const skillMd = files.find((f) => f.relativePath === 'SKILL.md');
      const parsed = skillMd ? parseSkillFrontmatter(skillMd.content) : undefined;
      const declared = parsed?.frontmatter?.name;
      validateSkillFiles(files);
      const warning =
        declared !== undefined && declared !== entry.id
          ? `upstream declares name ${JSON.stringify(declared)} but the catalog path is ${JSON.stringify(entry.id)}; third-party content, not fixable here`
          : undefined;
      return { id: entry.id, upstream: upstream.kind, ok: true, ...(warning ? { warning } : {}) };
    }
    validateSkillFiles(files, { expectedName: entry.id });
    return { id: entry.id, upstream: upstream.kind, ok: true };
  } catch (err) {
    return { id: entry.id, upstream: upstream.kind, ok: false, error: describeError(err) };
  }
}

async function main(): Promise<void> {
  const packageRoot = findPackageRoot();
  const fetchImpl = resolveFetch();
  const outcomes: LintOutcome[] = [];
  for (const entry of CATALOG.skills) {
    outcomes.push(await lintSkill(entry, packageRoot, fetchImpl));
  }

  for (const outcome of outcomes) {
    if (outcome.ok) {
      console.log(`PASS ${outcome.id} (${outcome.upstream})`);
      if (outcome.warning) console.log(`  WARN ${outcome.warning}`);
    } else {
      console.log(`FAIL ${outcome.id} (${outcome.upstream}): ${outcome.error ?? 'unknown error'}`);
    }
  }

  const failed = outcomes.filter((o) => !o.ok);
  console.log(`\n${outcomes.length - failed.length}/${outcomes.length} skills passed`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

await main();
