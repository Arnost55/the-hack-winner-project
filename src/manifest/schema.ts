import { z } from 'zod';

export const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(['project', 'user']),
  agents: z.array(z.string()),
  skills: z.array(z.string()),
  mcpServers: z.array(z.string()),
  preset: z.string().optional(),
  createdAt: z.string().min(1),
});

export const LockEntrySchema = z.object({
  kind: z.enum(['skill', 'mcp']),
  revision: z.string().optional(),
  local: z.boolean().optional(),
});

export const LockDataSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.record(z.string(), LockEntrySchema),
  installedAt: z.string().min(1),
});

export type ManifestData = z.infer<typeof ManifestSchema>;
export type LockEntry = z.infer<typeof LockEntrySchema>;
export type LockData = z.infer<typeof LockDataSchema>;

export function parseManifest(data: unknown): ManifestData {
  return ManifestSchema.parse(data);
}

export function parseLock(data: unknown): LockData {
  return LockDataSchema.parse(data);
}

export function serializeManifest(manifest: ManifestData): string {
  return `${JSON.stringify(parseManifest(manifest), null, 2)}\n`;
}

export function serializeLock(lock: LockData): string {
  return `${JSON.stringify(parseLock(lock), null, 2)}\n`;
}
