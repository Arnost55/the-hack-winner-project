import { stackLabel, type StackId } from './detect-stack.js';

/**
 * Managed AGENTS.md / CLAUDE.md blocks.
 *
 * AGENTS.md is a plain Markdown file of agent instructions; CLAUDE.md is read by
 * Claude Code, which follows `@path` imports, so a single `@AGENTS.md` line
 * makes it reuse the shared guide instead of duplicating it.
 *
 * The block between the markers is owned by hackkit; everything outside is user
 * text and is preserved (line endings normalized to `\n`).
 */

export const MARKDOWN_START = '<!-- hackkit:start -->';
export const MARKDOWN_END = '<!-- hackkit:end -->';

export interface AgentsMdData {
  stacks: StackId[];
  skillIds: string[];
  subagentIds: string[];
  mcpIds: string[];
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

interface BlockRange {
  start: number;
  end: number;
}

/** Inclusive line range of the managed block; an unterminated start runs to the end. */
function findBlock(lines: string[]): BlockRange | null {
  const start = lines.findIndex((line) => line.trim() === MARKDOWN_START);
  if (start === -1) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]?.trim() === MARKDOWN_END) return { start, end: i };
  }
  return { start, end: lines.length - 1 };
}

function commaList(ids: string[]): string {
  return ids.length === 0 ? 'none' : ids.join(', ');
}

function agentsBlock(data: AgentsMdData): string[] {
  return [
    MARKDOWN_START,
    '## Workspace guide (managed by hackkit)',
    `- Stack: ${stackLabel(data.stacks)}`,
    `- Skills: ${commaList(data.skillIds)}`,
    `- Subagents: ${commaList(data.subagentIds)}`,
    `- MCP servers: ${commaList(data.mcpIds)}`,
    '- Ideas: see IDEA.md; run the idea-council workflow to generate and critique hackathon ideas.',
    // Migration hint for a cloned workspace or a fresh machine/container:
    // replay this setup from the shareable hackkit.json/hackkit.lock.json.
    '- On a new machine: run `npx hackkit-cli install` to hydrate this setup, then `npx hackkit-cli doctor` to verify.',
    MARKDOWN_END,
  ];
}

/**
 * Replace the managed block in place, or append it. An existing block is
 * always rewritten to the desired content; user lines outside are untouched.
 */
function mergeBlock(existing: string | null, block: string[]): { content: string; changed: boolean } {
  const blockText = `${block.join('\n')}\n`;
  if (existing === null || existing.trim() === '') {
    return { content: blockText, changed: blockText !== existing };
  }
  const text = normalizeNewlines(existing);
  const lines = text.split('\n');
  const range = findBlock(lines);
  let content: string;
  if (range === null) {
    const separator = text.endsWith('\n') ? '' : '\n';
    content = `${text}${separator}${blockText}`;
  } else {
    content = [
      ...lines.slice(0, range.start),
      ...block,
      ...lines.slice(range.end + 1),
    ].join('\n');
  }
  return { content, changed: content !== existing };
}

export function composeAgentsMd(
  existing: string | null,
  data: AgentsMdData,
): { content: string; changed: boolean } {
  return mergeBlock(existing, agentsBlock(data));
}

export function composeClaudeMd(existing: string | null): { content: string; changed: boolean } {
  const block = [MARKDOWN_START, '@AGENTS.md', MARKDOWN_END];
  if (existing !== null && existing.includes('@AGENTS.md')) {
    return { content: existing, changed: false };
  }
  return mergeBlock(existing, block);
}

/** Content is null when nothing but whitespace remains after the block is removed. */
export function stripManagedBlock(existing: string): { content: string | null; removed: boolean } {
  const text = normalizeNewlines(existing);
  const lines = text.split('\n');
  const range = findBlock(lines);
  if (range === null) return { content: existing, removed: false };
  const content = [...lines.slice(0, range.start), ...lines.slice(range.end + 1)].join('\n');
  return { content: content.trim() === '' ? null : content, removed: true };
}
