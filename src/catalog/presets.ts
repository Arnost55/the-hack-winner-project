import { CATALOG } from './catalog.js';

export interface Preset {
  id: string;
  name: string;
  description: string;
  skillIds: string[];
  mcpIds: string[];
  /** Subagent ids (catalog `agents`) this preset installs; defaults to none. */
  agentIds?: string[];
  notes: string[];
}

/** Preset preselected in the interactive picker: process knowledge that fits any stack. */
export const DEFAULT_PRESET_ID = 'hackathon-core';

export const PRESETS: Record<string, Preset> = {
  [DEFAULT_PRESET_ID]: {
    id: DEFAULT_PRESET_ID,
    name: 'Hackathon Core',
    description:
      'Hackathon process knowledge that works with any stack: rules audit, demo scoping, demo reliability and pitch/submission.',
    skillIds: [
      'hackathon-rules-audit',
      'scope-to-demo',
      'demo-reliability',
      'pitch-and-submission',
      'sponsor-proof',
      'event-compiler',
    ],
    mcpIds: [],
    notes: [
      'Suggestion only: it can be combined with any stack preset (or trimmed item by item in the skill checklist).',
    ],
  },
  'idea-council': {
    id: 'idea-council',
    name: 'Idea Council',
    description:
      'Fast two-wave subagent council for hackathon ideas: 3 scouts in parallel, 1 critic pass, then a scored winner written to IDEA.md.',
    skillIds: ['idea-council'],
    mcpIds: [],
    agentIds: [
      'council-niche-hunter',
      'council-sponsor-analyst',
      'council-scope-killer',
      'council-critic',
    ],
    notes: [
      'Subagents are written natively for Claude Code and OpenCode; other agents get a plan-time warning.',
      'OpenCode with free models keeps the council instant and $0; Claude Code falls back to Haiku with maxTurns: 1.',
    ],
  },
  'full-stack-web': {
    id: 'full-stack-web',
    name: 'Full-Stack Web',
    description: 'Frontend design, React best practices and Supabase backend for building web apps.',
    skillIds: [
      'frontend-design',
      'react-best-practices',
      'supabase-postgres-best-practices',
      'verification-before-completion',
    ],
    mcpIds: ['context7', 'playwright', 'supabase'],
    notes: [
      'Supabase MCP needs a Supabase account/project and OAuth sign-in after install.',
      'Playwright MCP runs via npx (@playwright/mcp) and needs Node.',
    ],
  },
  'ai-agents': {
    id: 'ai-agents',
    name: 'AI Agents',
    description: 'Build MCP servers and agent tooling, debug systematically, verify before finishing.',
    skillIds: ['mcp-builder', 'systematic-debugging', 'verification-before-completion'],
    mcpIds: ['context7', 'github'],
    notes: ['GitHub MCP needs GitHub OAuth sign-in after install.'],
  },
  'research-rag': {
    id: 'research-rag',
    name: 'Research / RAG',
    description: 'Web testing skill plus documentation lookup for research and RAG building.',
    skillIds: ['webapp-testing'],
    mcpIds: ['context7'],
    notes: [
      'Firecrawl is opt-in: add it with --mcp firecrawl (OAuth, or FIRECRAWL_API_KEY). Its hosted tool surface is much larger than Context7\'s (directional ~32k vs ~2k tokens in the review\'s measurements - an estimate from published figures, not a measurement we made), so it is left out of the default preset.',
      'webapp-testing skill may need python3 for its helper scripts.',
    ],
  },
  'design-heavy': {
    id: 'design-heavy',
    name: 'Design-Heavy',
    description: 'Frontend design and web design guidelines with Figma and browser verification.',
    skillIds: ['frontend-design', 'web-design-guidelines'],
    mcpIds: ['figma', 'playwright'],
    notes: [
      'Figma MCP needs Figma OAuth sign-in; seat/plan requirements per Figma docs.',
      'Playwright MCP runs via npx (@playwright/mcp).',
    ],
  },
};

export function getPreset(id: string): Preset | undefined {
  return PRESETS[id];
}

export interface McpConflict {
  /** Id kept: the one earlier in catalog order. */
  kept: string;
  /** Id dropped from the selection. */
  dropped: string;
  reason: string;
}

/**
 * Drop overlapping MCP servers from a selection, keeping the one that appears
 * first in the catalog. Overlap is declared by `conflictsWith` (e.g. Playwright
 * and Chrome DevTools expose the same browser tools, which degrades tool
 * selection). Callers warn about each conflict; this never throws.
 */
export function findMcpConflicts(selectedIds: string[]): McpConflict[] {
  const order = new Map(CATALOG.mcpServers.map((m, i) => [m.id, i]));
  const byId = new Map(CATALOG.mcpServers.map((m) => [m.id, m]));
  const selected = new Set(selectedIds);
  const conflicts: McpConflict[] = [];
  const dropped = new Set<string>();
  for (const id of selectedIds) {
    const entry = byId.get(id);
    if (!entry || dropped.has(id)) continue;
    // Only real catalog entries can conflict: an id that is not in the catalog
    // (e.g. `--mcp` naming a server that does not exist yet) is validated
    // separately by the CLI and is never silently dropped here.
    for (const other of entry.conflictsWith) {
      if (!byId.has(other) || !selected.has(other) || dropped.has(other)) continue;
      const [kept, gone] =
        (order.get(id) ?? 0) <= (order.get(other) ?? 0) ? [id, other] : [other, id];
      dropped.add(gone);
      conflicts.push({
        kept,
        dropped: gone,
        reason: `"${kept}" and "${gone}" expose overlapping tools; keeping "${kept}" (first in catalog order) to avoid degraded tool selection`,
      });
    }
  }
  return conflicts;
}

export interface ResolvedPresets {
  /** Preset ids in first-seen order, deduplicated. */
  presetIds: string[];
  /** Union of the presets' skill ids, deduplicated, order-preserving. */
  skillIds: string[];
  /** Union of the presets' MCP ids, deduplicated, order-preserving. */
  mcpIds: string[];
  /** Union of the presets' subagent ids, deduplicated, order-preserving. */
  agentIds: string[];
}

/**
 * Expand one or more preset ids into a single selection. Presets are meant to
 * be combined (e.g. `hackathon-core` with any stack preset), so ids are
 * unioned rather than replaced. Throws on an unknown preset id.
 */
export function resolvePresetIds(ids: string[]): ResolvedPresets {
  const presetIds: string[] = [];
  const skillIds: string[] = [];
  const mcpIds: string[] = [];
  const agentIds: string[] = [];
  const seenPresets = new Set<string>();
  const seenSkills = new Set<string>();
  const seenMcp = new Set<string>();
  const seenAgents = new Set<string>();
  for (const id of ids) {
    const preset = PRESETS[id];
    if (!preset) {
      throw new Error(`Unknown preset "${id}". Valid presets: ${Object.keys(PRESETS).join(', ')}.`);
    }
    if (!seenPresets.has(id)) {
      seenPresets.add(id);
      presetIds.push(id);
    }
    for (const skillId of preset.skillIds) {
      if (seenSkills.has(skillId)) continue;
      seenSkills.add(skillId);
      skillIds.push(skillId);
    }
    for (const mcpId of preset.mcpIds) {
      if (seenMcp.has(mcpId)) continue;
      seenMcp.add(mcpId);
      mcpIds.push(mcpId);
    }
    for (const agentId of preset.agentIds ?? []) {
      if (seenAgents.has(agentId)) continue;
      seenAgents.add(agentId);
      agentIds.push(agentId);
    }
  }
  return { presetIds, skillIds, mcpIds, agentIds };
}
