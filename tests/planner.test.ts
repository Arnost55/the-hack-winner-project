import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyPlan,
  atomicWrite,
  backupFile,
  hashFileIfExists,
  sha256Text,
  StalePlanError,
  type Plan,
} from '../src/planner/plan.js';
import { redactSecrets } from '../src/security/redact.js';

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'hackkit-planner-'));
}

describe('planner helpers', () => {
  it('sha256Text matches known digest', () => {
    expect(sha256Text('hello')).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
  });

  it('atomicWrite creates parent dirs and writes content', async () => {
    const dir = await tempDir();
    const target = join(dir, 'nested', 'deep', 'file.txt');
    await atomicWrite(target, 'content');
    expect(await readFile(target, 'utf8')).toBe('content');
    expect(await hashFileIfExists(target)).toBe(sha256Text('content'));
    expect(await hashFileIfExists(join(dir, 'missing.txt'))).toBeNull();
  });

  it('backupFile copies existing file and returns null for missing', async () => {
    const dir = await tempDir();
    const src = join(dir, 'a.txt');
    await writeFile(src, 'v1', 'utf8');
    const backup = await backupFile(src, join(dir, 'backups'));
    expect(backup).not.toBeNull();
    expect(await readFile(backup as string, 'utf8')).toBe('v1');
    expect(await backupFile(join(dir, 'nope.txt'), join(dir, 'backups'))).toBeNull();
  });
});

describe('applyPlan', () => {
  it('writes a new file when baseHash is null', async () => {
    const dir = await tempDir();
    const target = join(dir, 'new.txt');
    const plan: Plan = {
      actions: [
        {
          type: 'write-file',
          path: target,
          content: 'fresh',
          baseHash: null,
          description: 'create',
        },
      ],
      warnings: [],
    };
    const result = await applyPlan(plan, { backupDir: join(dir, 'backups') });
    expect(result.applied).toEqual([target]);
    expect(result.backups).toEqual([]);
    expect(await readFile(target, 'utf8')).toBe('fresh');
  });

  it('backs up before overwriting an unchanged file', async () => {
    const dir = await tempDir();
    const target = join(dir, 'cfg.txt');
    await writeFile(target, 'old', 'utf8');
    const plan: Plan = {
      actions: [
        {
          type: 'write-file',
          path: target,
          content: 'new',
          baseHash: sha256Text('old'),
          description: 'update',
        },
      ],
      warnings: [],
    };
    const result = await applyPlan(plan, { backupDir: join(dir, 'backups') });
    expect(result.backups).toHaveLength(1);
    expect(await readFile(result.backups[0] as string, 'utf8')).toBe('old');
    expect(await readFile(target, 'utf8')).toBe('new');
  });

  it('throws StalePlanError when the file changed since planning', async () => {
    const dir = await tempDir();
    const target = join(dir, 'cfg.txt');
    await writeFile(target, 'changed-elsewhere', 'utf8');
    const plan: Plan = {
      actions: [
        {
          type: 'write-file',
          path: target,
          content: 'new',
          baseHash: sha256Text('original'),
          description: 'update',
        },
      ],
      warnings: [],
    };
    await expect(applyPlan(plan, { backupDir: join(dir, 'backups') })).rejects.toBeInstanceOf(
      StalePlanError,
    );
  });

  it('throws StalePlanError when a new-file plan collides with an existing file', async () => {
    const dir = await tempDir();
    const target = join(dir, 'cfg.txt');
    await writeFile(target, 'already-here', 'utf8');
    const plan: Plan = {
      actions: [
        { type: 'write-file', path: target, content: 'new', baseHash: null, description: 'create' },
      ],
      warnings: [],
    };
    await expect(applyPlan(plan, { backupDir: join(dir, 'backups') })).rejects.toBeInstanceOf(
      StalePlanError,
    );
    expect(await readFile(target, 'utf8')).toBe('already-here');
  });

  it('dryRun performs no writes and no checks', async () => {
    const dir = await tempDir();
    const target = join(dir, 'cfg.txt');
    await writeFile(target, 'untouched', 'utf8');
    const plan: Plan = {
      actions: [
        {
          type: 'write-file',
          path: target,
          content: 'new',
          baseHash: sha256Text('something-else'),
          description: 'update',
        },
      ],
      warnings: [],
    };
    const result = await applyPlan(plan, { backupDir: join(dir, 'backups'), dryRun: true });
    expect(result.applied).toEqual([]);
    expect(await readFile(target, 'utf8')).toBe('untouched');
  });

  it('runs commands via the injected runner and ignores warn actions', async () => {
    const dir = await tempDir();
    const calls: [string, string[]][] = [];
    const plan: Plan = {
      actions: [
        { type: 'warn', message: 'heads up' },
        { type: 'run-command', command: 'echo', args: ['hi'], description: 'say hi' },
      ],
      warnings: ['heads up'],
    };
    const result = await applyPlan(plan, {
      backupDir: join(dir, 'backups'),
      commandRunner: async (cmd, args) => {
        calls.push([cmd, args]);
      },
    });
    expect(calls).toEqual([['echo', ['hi']]]);
    expect(result.applied).toEqual(['echo hi']);
  });
});

describe('redactSecrets', () => {
  it('masks Authorization header values', () => {
    const input = 'Authorization: Bearer abc123secret';
    expect(redactSecrets(input)).toBe('Authorization: [REDACTED]');
  });

  it('masks JSON secret values but keeps keys', () => {
    const input = '{"apiKey": "sk-live-123", "name": "demo"}';
    const out = redactSecrets(input);
    expect(out).toContain('"apiKey": "[REDACTED]"');
    expect(out).not.toContain('sk-live-123');
    expect(out).toContain('"name": "demo"');
  });

  it('masks env-style secret values but keeps key names', () => {
    const input = ['MY_API_TOKEN=supersecret', 'PUBLIC_NAME=visible', 'db_password=hunter2'].join('\n');
    const out = redactSecrets(input);
    expect(out).toContain('MY_API_TOKEN=[REDACTED]');
    expect(out).not.toContain('supersecret');
    expect(out).toContain('PUBLIC_NAME=visible');
    expect(out).not.toContain('hunter2');
  });

  it('masks bare Bearer tokens', () => {
    expect(redactSecrets('token is Bearer xyz789 end')).toBe('token is Bearer [REDACTED] end');
  });
});
