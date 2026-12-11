import type { AgentEntry, McpEntry, SkillEntry } from '../catalog/schema.js';
import type { PlanAction } from '../planner/plan.js';

export type Scope = 'project' | 'user';

export interface InstallContext {
  homeDir: string;
  projectRoot: string;
  scope: Scope;
}

export interface DetectedAgent {
  detected: boolean;
  detail: string;
}

export interface InstalledState {
  skills: string[];
  mcpServers: string[];
  /** Subagent ids installed as native agent files (optional; defaults to none). */
  subagents?: string[];
}

export interface ConfigValidation {
  valid: boolean;
  errors: string[];
}

/**
 * How an adapter can install subagents:
 * - 'native': writes agent-native subagent files (Claude Code, OpenCode).
 * - 'skill-fallback': no native files; plans may point at a skill instead.
 * - 'none' (default when unset): plan-time warning, nothing written.
 */
export type SubagentSupport = 'native' | 'skill-fallback' | 'none';

export interface AgentAdapter {
  id: string;
  displayName: string;
  /** Detect whether this agent tool is present on the machine. */
  detect(ctx: InstallContext): Promise<DetectedAgent>;
  /** Directory that skill folders are installed into for the given scope. */
  skillsDir(ctx: InstallContext): string;
  /** Agent-native MCP config file path, or null when the agent has none. */
  mcpConfigPath(ctx: InstallContext): string | null;
  /**
   * Pure planning: given already-fetched skill files, return the actions to
   * write them under skillsDir(ctx)/<skill.id>. Adapters never fetch or write.
   */
  planSkillInstall(
    ctx: InstallContext,
    skill: SkillEntry,
    files: { relativePath: string; content: string }[],
  ): PlanAction[];
  /**
   * Plan one MCP install. `overlay` optionally carries pending (not yet
   * written) file contents by absolute path, accumulated by the caller while
   * planning several MCP entries against the same config file: when the
   * config path is present in the overlay, read/merge against the overlay
   * content instead of the stale on-disk content. Callers coalescing
   * multiple plans for one path must restore the original on-disk baseHash
   * onto the surviving write-file action (an overlay-based plan's baseHash
   * hashes the overlay content, not the disk file).
   */
  planMcpInstall(ctx: InstallContext, mcp: McpEntry, overlay?: ReadonlyMap<string, string>): PlanAction[];
  planRemoveSkill(ctx: InstallContext, skillId: string): PlanAction[];
  /** Same overlay contract as planMcpInstall, for sequential removals. */
  planRemoveMcp(ctx: InstallContext, mcp: McpEntry, overlay?: ReadonlyMap<string, string>): PlanAction[];
  readInstalled(ctx: InstallContext): Promise<InstalledState>;
  validateConfig(path: string): Promise<ConfigValidation>;

  // --- Subagent capability (optional; unset means 'none') -------------------
  /** How this adapter installs subagents. Defaults to 'none' when unset. */
  subagentSupport?: SubagentSupport;
  /** Directory native subagent files are written into, when supported. */
  agentsDir?(ctx: InstallContext): string;
  /**
   * Pure planning: write already-compiled subagent files under agentsDir(ctx).
   * `overlay` optionally carries pending (not yet written) file contents by
   * absolute path, with the same contract as planMcpInstall: when a target path
   * is present in the overlay, pre-fill its baseHash from the overlay content
   * instead of stale on-disk content. It is optional; an absent overlay behaves
   * exactly like `undefined` today.
   */
  planAgentInstall?(
    ctx: InstallContext,
    entry: AgentEntry,
    files: { relativePath: string; content: string }[],
    overlay?: ReadonlyMap<string, string>,
  ): PlanAction[];
  planRemoveAgent?(ctx: InstallContext, agentId: string): PlanAction[];
}
