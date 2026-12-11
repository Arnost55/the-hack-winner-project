import { stringify } from 'yaml';
import type { AgentAdapter, InstallContext } from '../adapters/types.js';
import type { AgentDefinition } from '../agents/definition.js';
import type { AgentEntry } from '../catalog/schema.js';
import type { PlanAction } from '../planner/plan.js';

/**
 * Shared subagent compiler/installer.
 *
 * Compiles one canonical AgentDefinition (agents/<id>/AGENT.md) into an
 * adapter-native subagent Markdown file and plans the write/remove actions.
 * Pure planners only: returns PlanAction[] and never touches the filesystem.
 *
 * Verified external facts (official docs, accessed 2026-12-11):
 * - OpenCode (https://opencode.ai/docs/agents/): Markdown agents live at
 *   .opencode/agents/<name>.md (project) and ~/.config/opencode/agents/<name>.md
 *   (user). V2 frontmatter: description, mode (primary|subagent|all), model
 *   (`provider/model` with optional #variant), permissions (ordered
 *   { action, resource, effect } rules where the last matching rule wins),
 *   steps (positive max model steps), hidden, color, disabled, request, name.
 *   Legacy V1 fields (tools map, permission, maxSteps) are deprecated, so only
 *   V2 fields are emitted here.
 * - Claude Code (https://code.claude.com/docs/en/sub-agents): Markdown
 *   subagents live at .claude/agents/<name>.md (project) and
 *   ~/.claude/agents/<name>.md (user). Frontmatter: name + description
 *   required; tools, disallowedTools, model (sonnet|opus|haiku|fable|full ID|
 *   inherit), maxTurns, permissionMode, skills, mcpServers, hooks, memory,
 *   background, effort, isolation, color, initialPrompt, experimental.
 *
 * Compiler decisions that follow from those facts:
 * - SubagentCompilerOptions.modelSlug is an OpenCode `provider/model#variant`
 *   slug the user configured. It is only ever emitted into OpenCode
 *   frontmatter; undefined means the field is omitted so the subagent inherits.
 * - Claude model aliases name Claude models only, so an OpenCode provider slug
 *   is never emitted into Claude frontmatter. The semantic modelProfile decides
 *   instead: fast-free and fast-cheap map to `haiku`, balanced is omitted so
 *   the subagent inherits.
 * - Adapters without a verified native subagent file format get a warn-only
 *   plan (nothing written). A native adapter with no verified serializer
 *   throws rather than guessing a format.
 */

export interface SubagentCompilerOptions {
  modelSlug?: string;
}

const OPENCODE_TOOL_ACTIONS: Readonly<Record<string, string>> = {
  Bash: 'shell',
  Write: 'edit',
  Edit: 'edit',
  WebFetch: 'webfetch',
  WebSearch: 'websearch',
};

const CLAUDE_FAST_MODEL = 'haiku';

function openCodeActionsFor(disallowedTools: readonly string[]): string[] {
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const tool of disallowedTools) {
    const action = OPENCODE_TOOL_ACTIONS[tool] ?? tool.toLowerCase();
    if (seen.has(action)) continue;
    seen.add(action);
    actions.push(action);
  }
  return actions;
}

function normalizeBody(body: string): string {
  return body
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\s+$/, '');
}

function composeSubagentFile(frontmatter: Record<string, unknown>, body: string): string {
  const frontmatterText = stringify(frontmatter, { lineWidth: 0 }).trimEnd();
  const header = ['---', frontmatterText, '---'].join('\n');
  const normalizedBody = normalizeBody(body);
  return normalizedBody === '' ? `${header}\n` : `${header}\n\n${normalizedBody}\n`;
}

export function serializeOpenCodeSubagent(
  def: AgentDefinition,
  body: string,
  opts: SubagentCompilerOptions = {},
): string {
  const frontmatter: Record<string, unknown> = {
    description: def.description,
    mode: 'subagent',
    steps: def.maxTurns,
  };
  if (opts.modelSlug !== undefined) {
    frontmatter['model'] = opts.modelSlug;
  }
  frontmatter['permissions'] = openCodeActionsFor(def.disallowedTools).map((action) => ({
    action,
    resource: '*',
    effect: 'deny',
  }));
  return composeSubagentFile(frontmatter, body);
}

export function serializeClaudeSubagent(
  def: AgentDefinition,
  body: string,
  _opts: SubagentCompilerOptions = {},
): string {
  const frontmatter: Record<string, unknown> = {
    name: def.name,
    description: def.description,
  };
  if (def.modelProfile === 'fast-free' || def.modelProfile === 'fast-cheap') {
    frontmatter['model'] = CLAUDE_FAST_MODEL;
  }
  frontmatter['maxTurns'] = def.maxTurns;
  frontmatter['tools'] = def.tools.length === 0 ? [] : def.tools.join(', ');
  if (def.disallowedTools.length > 0) {
    frontmatter['disallowedTools'] = def.disallowedTools.join(', ');
  }
  return composeSubagentFile(frontmatter, body);
}

export function subagentSupportOf(
  adapter: AgentAdapter,
): 'native' | 'skill-fallback' | 'none' {
  return adapter.subagentSupport ?? 'none';
}

function serializeSubagentFor(
  adapter: AgentAdapter,
  def: AgentDefinition,
  body: string,
  opts: SubagentCompilerOptions,
): string {
  if (adapter.id === 'opencode') {
    return serializeOpenCodeSubagent(def, body, opts);
  }
  if (adapter.id === 'claude-code') {
    return serializeClaudeSubagent(def, body, opts);
  }
  throw new Error(
    `Adapter "${adapter.id}" (${adapter.displayName}) declares native subagent support but has no verified subagent serializer. Supported: claude-code, opencode.`,
  );
}

export function planSubagentInstall(
  adapter: AgentAdapter,
  ctx: InstallContext,
  entry: AgentEntry,
  def: AgentDefinition,
  body: string,
  opts: SubagentCompilerOptions = {},
  overlay?: ReadonlyMap<string, string>,
): PlanAction[] {
  if (subagentSupportOf(adapter) !== 'native') {
    return [
      {
        type: 'warn',
        message: `Subagent "${entry.id}" is not installed for ${adapter.displayName}: native subagent files are not supported there (nothing written). Supported: Claude Code, OpenCode.`,
      },
    ];
  }
  const planAgentInstall = adapter.planAgentInstall;
  if (planAgentInstall === undefined) {
    throw new Error(
      `Adapter "${adapter.id}" declares native subagent support but does not implement planAgentInstall.`,
    );
  }
  const content = serializeSubagentFor(adapter, def, body, opts);
  return planAgentInstall.call(adapter, ctx, entry, [{ relativePath: `${entry.id}.md`, content }], overlay);
}

export function planSubagentRemove(
  adapter: AgentAdapter,
  ctx: InstallContext,
  agentId: string,
): PlanAction[] {
  const planRemoveAgent = adapter.planRemoveAgent;
  if (subagentSupportOf(adapter) === 'native' && planRemoveAgent !== undefined) {
    return planRemoveAgent.call(adapter, ctx, agentId);
  }
  return [
    {
      type: 'warn',
      message: `Subagent "${agentId}" was never written for ${adapter.displayName}; nothing to remove.`,
    },
  ];
}
