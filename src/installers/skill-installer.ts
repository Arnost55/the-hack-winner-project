import { readdir, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalSkillUpstream, RemoteSkillUpstream, SkillEntry } from '../catalog/schema.js';

export interface FetchedFile {
  relativePath: string;
  content: string;
}

const MAX_FILE_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 10_000_000;
const MAX_FILE_COUNT = 200;

type FetchImpl = (input: string | URL, init?: RequestInit) => Promise<Response>;

interface ContentsEntry {
  name: string;
  path: string;
  type: string;
  size?: number;
  content?: string;
  encoding?: string;
}

/**
 * Reject unsafe relative paths: absolute paths, parent traversal, drive-letter
 * prefixes, backslashes and NUL bytes. Returns the normalized path or throws.
 */
function safeRelativePath(rel: string): string {
  if (!rel) throw new Error('Empty relative path in skill files');
  if (rel.includes('\0')) throw new Error(`Invalid path (NUL byte): ${JSON.stringify(rel)}`);
  if (rel.includes('\\')) throw new Error(`Invalid path (backslash): ${rel}`);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel)) throw new Error(`Invalid path (scheme/drive): ${rel}`);
  if (rel.startsWith('/') || rel.startsWith('//')) throw new Error(`Absolute path not allowed: ${rel}`);
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '' || p === '.')) {
    throw new Error(`Unsafe relative path: ${rel}`);
  }
  return parts.join('/');
}

function assertWithinLimits(files: FetchedFile[], byteLengthOf: (f: FetchedFile) => number): void {
  if (files.length > MAX_FILE_COUNT) {
    throw new Error(`Skill has too many files: ${files.length} (max ${MAX_FILE_COUNT})`);
  }
  let total = 0;
  for (const f of files) {
    const size = byteLengthOf(f);
    if (size >= MAX_FILE_BYTES) {
      throw new Error(`Skill file too large: ${f.relativePath} (${size} bytes, max <${MAX_FILE_BYTES})`);
    }
    total += size;
    if (total >= MAX_TOTAL_BYTES) {
      throw new Error(`Skill total size exceeds limit: >=${MAX_TOTAL_BYTES} bytes`);
    }
  }
}

/** GitHub token from the environment, if any (never logged, only sent as a header). */
function githubToken(): string | undefined {
  const token = process.env['GITHUB_TOKEN'] ?? process.env['GH_TOKEN'];
  const trimmed = token?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Turn a failed contents response into an actionable error. Unauthenticated
 * GitHub API access is limited to 60 requests/hour, which a single skill walk
 * can exhaust, so a bare 403 is almost always rate limiting rather than a
 * missing repository.
 */
async function describeContentsFailure(
  res: Response,
  repo: string,
  apiPath: string,
  revision: string,
): Promise<string> {
  const base = `GitHub contents request failed (${res.status}) for ${repo}/${apiPath}@${revision}`;
  let message = '';
  try {
    const body: unknown = await res.json();
    if (body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string') {
      message = (body as { message: string }).message;
    }
  } catch {
    // Non-JSON body: the status alone is reported.
  }
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  const authed = githubToken() !== undefined;

  if (res.status === 401) {
    return `${base}: token rejected; check GITHUB_TOKEN/GH_TOKEN.`;
  }
  if (res.status === 403 && remaining === '0') {
    const when = reset ? ` until ${new Date(Number(reset) * 1000).toISOString()}` : '';
    const hint = authed
      ? 'the token is rate limited'
      : 'set GITHUB_TOKEN or GH_TOKEN to raise the limit';
    return `${base}: GitHub API rate limit exceeded${when}; ${hint}.`;
  }
  if (res.status === 403) {
    const hint = authed
      ? 'the token may lack access to this repository'
      : 'this is usually the unauthenticated rate limit; set GITHUB_TOKEN or GH_TOKEN';
    return `${base}: ${message || 'forbidden'}; ${hint}.`;
  }
  if (res.status === 404) {
    return `${base}: not found (check the repository, path and pinned revision).`;
  }
  return message ? `${base}: ${message}` : base;
}

async function fetchContentsJson(
  fetchImpl: FetchImpl,
  repo: string,
  apiPath: string,
  revision: string,
): Promise<unknown> {
  const url = `https://api.github.com/repos/${repo}/contents/${apiPath}?ref=${encodeURIComponent(revision)}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'hackkit',
  };
  const token = githubToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetchImpl(url, { headers });
  if (!res.ok) {
    throw new Error(await describeContentsFailure(res, repo, apiPath, revision));
  }
  return res.json();
}

function decodeBase64(content: string): string {
  return Buffer.from(content.replace(/\s+/g, ''), 'base64').toString('utf8');
}

/**
 * Fetch a pinned GitHub skill tree via the contents API (recursive walk,
 * one level at a time). Symlinks and submodules are rejected; fetched paths
 * are validated against traversal/absolute-path/size limits. Never executes
 * anything; returns file contents for the adapter to plan writes from.
 */
export async function fetchGitHubSkillFiles(
  entry: SkillEntry,
  fetchImpl: FetchImpl = fetch,
  upstream?: RemoteSkillUpstream,
): Promise<FetchedFile[]> {
  const maybeUpstream = upstream ?? (entry.upstream.kind === 'github' ? entry.upstream : undefined);
  if (!maybeUpstream) throw new Error(`Skill ${entry.id} is not a GitHub skill`);
  const up: RemoteSkillUpstream = maybeUpstream;

  const basePath = up.path.replace(/^\/+|\/+$/g, '');
  const files: FetchedFile[] = [];
  let totalBytes = 0;

  async function walk(apiDir: string, relPrefix: string): Promise<void> {
    const data = await fetchContentsJson(fetchImpl, up.repo, apiDir, up.revision);
    if (!Array.isArray(data)) {
      throw new Error(`Expected a directory listing for ${up.repo}/${apiDir}`);
    }
    for (const raw of data as ContentsEntry[]) {
      const itemRel = safeRelativePath(`${relPrefix}${raw.name}`);
      if (raw.type === 'symlink') {
        throw new Error(`Refusing symlink in skill ${entry.id}: ${itemRel}`);
      }
      if (raw.type === 'submodule') {
        throw new Error(`Refusing submodule in skill ${entry.id}: ${itemRel}`);
      }
      if (raw.type === 'dir') {
        await walk(raw.path, `${itemRel}/`);
      } else if (raw.type === 'file') {
        if (typeof raw.size === 'number' && raw.size >= MAX_FILE_BYTES) {
          throw new Error(`Skill file too large: ${itemRel} (${raw.size} bytes)`);
        }
        // The contents API omits content for large files; re-fetch the file path.
        let contentB64 = raw.content;
        if (contentB64 === undefined || raw.encoding !== 'base64') {
          const fileData = (await fetchContentsJson(
            fetchImpl,
            up.repo,
            raw.path,
            up.revision,
          )) as ContentsEntry;
          if (fileData.type === 'symlink') {
            throw new Error(`Refusing symlink in skill ${entry.id}: ${itemRel}`);
          }
          contentB64 = fileData.content;
          if (fileData.encoding !== 'base64' || typeof contentB64 !== 'string') {
            throw new Error(`Cannot decode file content for ${itemRel} (encoding: ${fileData.encoding})`);
          }
        }
        const content = decodeBase64(contentB64);
        const size = Buffer.byteLength(content, 'utf8');
        if (size >= MAX_FILE_BYTES) {
          throw new Error(`Skill file too large: ${itemRel} (${size} bytes)`);
        }
        totalBytes += size;
        if (totalBytes >= MAX_TOTAL_BYTES) {
          throw new Error(`Skill total size exceeds limit: >=${MAX_TOTAL_BYTES} bytes`);
        }
        files.push({ relativePath: itemRel, content });
        if (files.length > MAX_FILE_COUNT) {
          throw new Error(`Skill has too many files (> ${MAX_FILE_COUNT})`);
        }
      } else {
        throw new Error(`Unknown contents entry type "${raw.type}" for ${itemRel}`);
      }
    }
  }

  await walk(basePath, '');
  assertWithinLimits(files, (f) => Buffer.byteLength(f.content, 'utf8'));
  return files;
}

/**
 * Walk a bundled local skill directory (skills/<id> under packageRoot).
 * Symlinks are rejected via lstat; same path/size/count guards as GitHub.
 */
export async function fetchLocalSkillFiles(
  entry: SkillEntry,
  packageRoot: string,
  upstream?: LocalSkillUpstream,
): Promise<FetchedFile[]> {
  const up = upstream ?? (entry.upstream.kind === 'local' ? entry.upstream : undefined);
  if (!up) throw new Error(`Skill ${entry.id} is not a local skill`);
  const rootAbs = join(packageRoot, ...up.path.split('/'));
  const rootStat = await lstat(rootAbs);
  if (rootStat.isSymbolicLink()) throw new Error(`Refusing symlinked skill root: ${rootAbs}`);
  if (!rootStat.isDirectory()) throw new Error(`Local skill path is not a directory: ${rootAbs}`);

  const files: FetchedFile[] = [];

  async function walk(dirAbs: string, relPrefix: string): Promise<void> {
    const names = await readdir(dirAbs);
    for (const name of names) {
      const abs = join(dirAbs, name);
      const rel = safeRelativePath(`${relPrefix}${name}`);
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in skill ${entry.id}: ${rel}`);
      }
      if (st.isDirectory()) {
        await walk(abs, `${rel}/`);
      } else if (st.isFile()) {
        if (st.size >= MAX_FILE_BYTES) {
          throw new Error(`Skill file too large: ${rel} (${st.size} bytes)`);
        }
        const content = await readFile(abs, 'utf8');
        files.push({ relativePath: rel, content });
        if (files.length > MAX_FILE_COUNT) {
          throw new Error(`Skill has too many files (> ${MAX_FILE_COUNT})`);
        }
      }
    }
  }

  await walk(rootAbs, '');
  assertWithinLimits(files, (f) => Buffer.byteLength(f.content, 'utf8'));
  return files;
}
