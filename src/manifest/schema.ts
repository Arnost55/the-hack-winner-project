import { z } from 'zod';

export const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(['project', 'user']),
  /** Target coding agents (adapter ids such as claude-code, opencode). */
  agents: z.array(z.string()),
  skills: z.array(z.string()),
  mcpServers: z.array(z.string()),
  /**
   * Installed subagent ids (catalog `agents`, e.g. council-niche-hunter).
   * Separate from `agents`, which names the target coding agents. Defaulted so
   * manifests written before subagents existed still parse.
   */
  subagents: z.array(z.string()).default([]),
  /** Legacy single-preset field: still readable, no longer written. */
  preset: z.string().optional(),
  /** Selected preset ids (a hackathon preset may be combined with a stack preset). */
  presets: z.array(z.string()).optional(),
  createdAt: z.string().min(1),
});

export const LockEntrySchema = z.object({
  kind: z.enum(['skill', 'mcp', 'agent']),
  revision: z.string().optional(),
  local: z.boolean().optional(),
  /**
   * MCP only: sha256 over the stable JSON of the server's tools/list (tools
   * sorted by name, each reduced to { name, description, inputSchema }).
   * Recorded only by `doctor --live --record`, never at install time.
   */
  toolsListHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'toolsListHash must be a 64-char lowercase hex sha256')
    .optional(),
  /** MCP only: number of tools returned when toolsListHash was recorded. */
  toolCount: z.number().int().nonnegative().optional(),
  /** MCP only: ISO timestamp of when toolsListHash was recorded. */
  recordedAt: z.string().min(1).optional(),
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
