import { z } from 'zod';

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export const RemoteSkillUpstreamSchema = z.object({
  kind: z.literal('github'),
  repo: z.string().min(1),
  revision: z.string().regex(COMMIT_SHA, 'revision must be a 40-char lowercase hex commit SHA'),
  path: z.string().min(1),
});

export const LocalSkillUpstreamSchema = z.object({
  kind: z.literal('local'),
  path: z.string().min(1),
});

export const SkillUpstreamSchema = z.discriminatedUnion('kind', [
  RemoteSkillUpstreamSchema,
  LocalSkillUpstreamSchema,
]);

export const SkillEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  categories: z.array(z.string()),
  tags: z.array(z.string()),
  author: z.string().min(1),
  provenance: z.enum(['official', 'community']),
  upstream: SkillUpstreamSchema,
  sourceUrl: z.string().url().optional(),
  docsUrl: z.string().url().optional(),
  verifiedAt: z.string().min(1),
  license: z.string().nullable(),
  licenseVerified: z.boolean(),
  accountNote: z.string().optional(),
  billingNote: z.string().optional(),
  requiresBinaries: z.array(z.string()),
  dependencies: z.array(z.string()),
});

export const RemoteMcpInstallSchema = z.object({
  kind: z.literal('remote'),
  url: z.string().url(),
  transport: z.literal('http'),
});

export const StdioMcpInstallSchema = z.object({
  kind: z.literal('stdio'),
  command: z.literal('npx'),
  args: z.array(z.string()),
  packageName: z.string().min(1),
});

export const RoadmapMcpInstallSchema = z.object({
  kind: z.literal('roadmap'),
  reason: z.string().min(1),
});

export const McpInstallSchema = z.discriminatedUnion('kind', [
  RemoteMcpInstallSchema,
  StdioMcpInstallSchema,
  RoadmapMcpInstallSchema,
]);

export const McpAuthSchema = z.object({
  method: z.enum(['oauth', 'api-key', 'none', 'oauth-or-api-key']),
  envVarNames: z.array(z.string()),
  guidance: z.string(),
  /** OAuth scopes to request; write scopes must never be in the default set. */
  scopes: z.array(z.string()).default([]),
});

export const McpEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  categories: z.array(z.string()),
  tags: z.array(z.string()),
  author: z.string().min(1),
  provenance: z.enum(['official', 'community']),
  install: McpInstallSchema,
  auth: McpAuthSchema,
  sourceUrl: z.string().url().optional(),
  docsUrl: z.string().url().optional(),
  verifiedAt: z.string().min(1),
  license: z.string().nullable(),
  licenseVerified: z.boolean(),
  accountNote: z.string().optional(),
  billingNote: z.string().optional(),
  requiresBinaries: z.array(z.string()).default([]),
  dependencies: z.array(z.string()),
  /** Ids of MCP servers whose tools overlap this one; a selection keeps only the first in catalog order. */
  conflictsWith: z.array(z.string()).default([]),
});

export const AGENT_MODEL_PROFILES = ['fast-free', 'fast-cheap', 'balanced'] as const;

/**
 * A subagent catalog entry. Canonical definitions live at
 * agents/<id>/AGENT.md (local upstream) and are compiled per adapter by
 * src/installers/subagent-installer.ts.
 */
export const AgentEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  categories: z.array(z.string()),
  tags: z.array(z.string()),
  author: z.string().min(1),
  provenance: z.enum(['official', 'community']),
  upstream: SkillUpstreamSchema,
  sourceUrl: z.string().url().optional(),
  docsUrl: z.string().url().optional(),
  verifiedAt: z.string().min(1),
  license: z.string().nullable(),
  licenseVerified: z.boolean(),
  requiresBinaries: z.array(z.string()).default([]),
  dependencies: z.array(z.string()).default([]),
  /** Semantic model tier the canonical definition declares. */
  modelProfile: z.enum(AGENT_MODEL_PROFILES),
});

export const CatalogSchema = z.object({
  schemaVersion: z.literal(1),
  skills: z.array(SkillEntrySchema),
  mcpServers: z.array(McpEntrySchema),
  /** Subagent entries; defaulted so catalogs written before subagents still parse. */
  agents: z.array(AgentEntrySchema).default([]),
});

export type SkillUpstream = z.infer<typeof SkillUpstreamSchema>;
export type RemoteSkillUpstream = z.infer<typeof RemoteSkillUpstreamSchema>;
export type LocalSkillUpstream = z.infer<typeof LocalSkillUpstreamSchema>;
export type SkillEntry = z.infer<typeof SkillEntrySchema>;
export type McpInstall = z.infer<typeof McpInstallSchema>;
export type RemoteMcpInstall = z.infer<typeof RemoteMcpInstallSchema>;
export type StdioMcpInstall = z.infer<typeof StdioMcpInstallSchema>;
export type RoadmapMcpInstall = z.infer<typeof RoadmapMcpInstallSchema>;
export type McpAuth = z.infer<typeof McpAuthSchema>;
export type McpEntry = z.infer<typeof McpEntrySchema>;
export type AgentEntry = z.infer<typeof AgentEntrySchema>;
export type Catalog = z.infer<typeof CatalogSchema>;

/** Validate an unknown value against the catalog schema, returning typed data or throwing. */
export function validateCatalog(data: unknown): Catalog {
  return CatalogSchema.parse(data);
}
