import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWrite } from '../planner/plan.js';

/**
 * Machine-local managed state. NOT shareable: it records what this machine
 * installed per adapter (timestamps, revisions, written-file hashes) and lives
 * at <homeDir>/.hackkit/state.json. The shareable per-project files are
 * hackkit.json / hackkit.lock.json (see manifest.ts).
 */
export const ManagedStateSchema = z.object({
  version: z.literal(1),
  installs: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        installedAt: z.string().min(1),
        revision: z.string().optional(),
        contentHashes: z.record(z.string(), z.string()).optional(),
      }),
    ),
  ),
});

export type ManagedState = z.infer<typeof ManagedStateSchema>;
export type ManagedInstall = ManagedState['installs'][string][string];

export function emptyState(): ManagedState {
  return { version: 1, installs: {} };
}

export function stateFilePath(homeDir: string): string {
  return join(homeDir, '.hackkit', 'state.json');
}

export async function loadState(homeDir: string): Promise<ManagedState> {
  const path = stateFilePath(homeDir);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
    throw err;
  }
  return ManagedStateSchema.parse(JSON.parse(raw) as unknown);
}

export async function saveState(homeDir: string, state: ManagedState): Promise<void> {
  const parsed = ManagedStateSchema.parse(state);
  await atomicWrite(stateFilePath(homeDir), `${JSON.stringify(parsed, null, 2)}\n`);
}
