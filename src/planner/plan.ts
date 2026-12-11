import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export type PlanAction =
  | {
      type: 'write-file';
      path: string;
      content: string;
      baseHash: string | null;
      description: string;
      redactedDiff?: string;
    }
  | { type: 'delete-dir'; path: string; description: string }
  | { type: 'delete-file'; path: string; description: string }
  | { type: 'run-command'; command: string; args: string[]; description: string }
  | { type: 'warn'; message: string };

export interface Plan {
  actions: PlanAction[];
  warnings: string[];
}

/** Thrown when a file changed since the plan was made (current hash !== baseHash). */
export class StalePlanError extends Error {
  readonly path: string;
  readonly expectedBaseHash: string | null;
  readonly actualHash: string | null;

  constructor(path: string, expectedBaseHash: string | null, actualHash: string | null) {
    super(
      `Stale plan for ${path}: expected baseHash ${expectedBaseHash ?? '<absent>'}, ` +
        `found ${actualHash ?? '<absent>'}. Re-run planning against the current files.`,
    );
    this.name = 'StalePlanError';
    this.path = path;
    this.expectedBaseHash = expectedBaseHash;
    this.actualHash = actualHash;
  }
}

export function sha256Text(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Hash of the file's bytes, or null when the file does not exist. */
export async function hashFileIfExists(p: string): Promise<string | null> {
  try {
    const data = await readFile(p);
    return sha256Buffer(data);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Write via a temporary sibling file + rename so readers never see a partial file. */
export async function atomicWrite(p: string, content: string): Promise<void> {
  const dir = dirname(p);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(p)}.hackkit-tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, p);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * Copy an existing file into backupDir under a unique name.
 * Returns the backup path, or null when the source does not exist.
 */
export async function backupFile(p: string, backupDir: string): Promise<string | null> {
  try {
    await mkdir(backupDir, { recursive: true });
    const dest = join(backupDir, `${basename(p)}.bak-${Date.now()}-${randomUUID().slice(0, 8)}`);
    await copyFile(p, dest);
    return dest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function defaultCommandRunner(
  cwd: string | undefined,
): (command: string, args: string[]) => Promise<void> {
  return (command, args) =>
    new Promise((resolve, reject) => {
      execFile(command, args, { windowsHide: true, ...(cwd !== undefined ? { cwd } : {}) }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
}

export interface ApplyPlanOptions {
  backupDir: string;
  dryRun?: boolean;
  commandRunner?: (cmd: string, args: string[]) => Promise<void>;
  /** Working directory for run-command actions (e.g. `git init` in the project root). */
  cwd?: string;
}

/**
 * Execute a plan in order.
 *
 * - write-file: verifies the current file hash equals baseHash (StalePlanError
 *   otherwise), backs up any existing file, then writes atomically.
 * - delete-dir / delete-file: removed recursively / forcibly.
 * - run-command: executed via the injected runner (defaults to execFile).
 * - warn: no-op (warnings already live on Plan.warnings).
 *
 * dryRun performs no filesystem changes and no staleness checks.
 * `applied` contains one human-readable label per executed action.
 */
export async function applyPlan(
  plan: Plan,
  opts: ApplyPlanOptions,
): Promise<{ applied: string[]; backups: string[] }> {
  const applied: string[] = [];
  const backups: string[] = [];

  if (opts.dryRun) {
    return { applied, backups };
  }

  const runCommand = opts.commandRunner ?? defaultCommandRunner(opts.cwd);

  for (const action of plan.actions) {
    switch (action.type) {
      case 'write-file': {
        const current = await hashFileIfExists(action.path);
        if (current !== action.baseHash) {
          throw new StalePlanError(action.path, action.baseHash, current);
        }
        if (current !== null) {
          const backup = await backupFile(action.path, opts.backupDir);
          if (backup !== null) backups.push(backup);
        }
        await atomicWrite(action.path, action.content);
        applied.push(action.path);
        break;
      }
      case 'delete-dir':
        await rm(action.path, { recursive: true, force: true });
        applied.push(action.path);
        break;
      case 'delete-file':
        await rm(action.path, { force: true });
        applied.push(action.path);
        break;
      case 'run-command':
        await runCommand(action.command, action.args);
        applied.push([action.command, ...action.args].join(' ').trim());
        break;
      case 'warn':
        break;
    }
  }

  return { applied, backups };
}
