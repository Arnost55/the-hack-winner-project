import { parseDocument } from 'yaml';
import { z } from 'zod';

/**
 * Canonical subagent definition, stored at agents/<id>/AGENT.md in this repo.
 *
 * This is hackkit's own vendor-neutral format. It is NOT what any agent reads:
 * each adapter serializes it into that agent's native subagent file (see
 * src/installers/subagent-installer.ts). modelProfile is a semantic tier so the
 * canonical file never hardcodes vendor-specific model strings.
 *
 * Verified against official docs (accessed 2026-12-11):
 * - OpenCode (https://opencode.ai/docs/agents/): Markdown agents live at
 *   ~/.config/opencode/agents/<name>.md (user) and .opencode/agents/<name>.md
 *   (project). Frontmatter fields: description, mode (primary|subagent|all),
 *   model (`provider/model` with optional #variant), permissions (ordered
 *   {action, resource, effect} rules), steps, hidden, color, disabled, request,
 *   name. Legacy V1 fields (tools, permission, maxSteps, ...) are deprecated.
 * - Claude Code (https://code.claude.com/docs/en/sub-agents): Markdown
 *   subagents live at ~/.claude/agents/<name>.md (user) and
 *   .claude/agents/<name>.md (project). Frontmatter: name + description
 *   required; tools, disallowedTools, model (sonnet|opus|haiku|fable|full ID|
 *   inherit), maxTurns, permissionMode, skills, mcpServers, hooks, memory,
 *   background, effort, isolation, color, initialPrompt, experimental.
 */

export const MODEL_PROFILES = ['fast-free', 'fast-cheap', 'balanced'] as const;
export type ModelProfile = (typeof MODEL_PROFILES)[number];

export const AGENT_ROLES = ['scout', 'critic', 'orchestrator', 'worker'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const AgentDefinitionSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'id must be lowercase kebab-case'),
  name: z.string().min(1).max(64),
  description: z.string().min(1).max(1024),
  role: z.enum(AGENT_ROLES),
  /** Extra tools the subagent may use beyond its defaults (usually none). */
  tools: z.array(z.string()),
  /** Tools explicitly denied, removed from whatever the agent would inherit. */
  disallowedTools: z.array(z.string()),
  /** Hard cap on agentic turns; 1 means single-shot output. */
  maxTurns: z.number().int().positive(),
  /** Soft output cap the prompt enforces (words). */
  wordLimit: z.number().int().positive().optional(),
  modelProfile: z.enum(MODEL_PROFILES),
});

export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

export interface AgentDefinitionParseResult {
  ok: boolean;
  errors: string[];
  definition?: AgentDefinition;
  /** The Markdown body after the closing `---` (the system prompt). */
  body?: string;
}

function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function splitLines(content: string): string[] {
  return content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/**
 * Split AGENT.md into frontmatter YAML and body. Mirrors the SKILL.md parser's
 * tolerance (leading BOM, CRLF) and requires the opening `---` on line 1 and a
 * closing `---` line.
 */
function extractFrontmatter(content: string): {
  yamlText?: string;
  body?: string;
  errors: string[];
} {
  const lines = splitLines(stripBom(content));
  if (lines.length === 0 || lines[0] !== '---') {
    return { errors: ['AGENT.md must start with YAML frontmatter (a line containing only "---")'] };
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    return { errors: ['AGENT.md frontmatter is not terminated (missing a closing "---" line)'] };
  }
  return {
    yamlText: lines.slice(1, closeIndex).join('\n'),
    body: lines.slice(closeIndex + 1).join('\n'),
    errors: [],
  };
}

/**
 * Parse and validate one canonical AGENT.md against the schema. Never throws:
 * YAML, shape and field errors are aggregated in `errors`.
 */
export function parseAgentDefinition(content: string): AgentDefinitionParseResult {
  const errors: string[] = [];
  const extracted = extractFrontmatter(content);
  if (extracted.yamlText === undefined) {
    return { ok: false, errors: extracted.errors };
  }

  const doc = parseDocument(extracted.yamlText);
  for (const err of doc.errors) {
    errors.push(`invalid YAML in frontmatter: ${err.message.split('\n')[0]}`);
  }
  if (errors.length > 0) return { ok: false, errors };

  let raw: unknown;
  try {
    raw = doc.toJS();
  } catch (err) {
    const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return { ok: false, errors: [`invalid YAML in frontmatter: ${message}`] };
  }

  const parsed = AgentDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push(`${issue.path.join('.') || 'frontmatter'}: ${issue.message}`);
    }
    return { ok: false, errors };
  }

  return { ok: true, errors, definition: parsed.data, body: extracted.body ?? '' };
}
