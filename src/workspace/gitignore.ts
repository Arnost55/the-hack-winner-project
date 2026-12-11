import type { StackId } from './detect-stack.js';

/**
 * Managed .gitignore block.
 *
 * Verified facts (gitignore(5), git documentation):
 * - Patterns are matched against paths; a trailing `/` matches directories only.
 * - `!pattern` re-includes a path excluded by an earlier pattern, so
 *   `!.env.example` must follow `.env` and `.env.*` to have any effect.
 * - `*`, `?` and `[]` are glob wildcards; a pattern without a slash matches at
 *   any depth.
 *
 * The block between the markers is owned by hackkit; everything outside is
 * user text and is preserved byte-for-byte (line endings normalized to `\n`).
 */

export const GITIGNORE_START = '# >>> hackkit';
export const GITIGNORE_END = '# <<< hackkit';

const BASE_RULES = [
  '.DS_Store',
  'Thumbs.db',
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '.vscode/*.log',
  '.idea/',
  '.claude/settings.local.json',
  '.hackkit-tmp*',
];

const STACK_ORDER: StackId[] = ['node', 'python', 'rust', 'go', 'dotnet'];

const STACK_RULES: Record<StackId, string[]> = {
  node: ['node_modules/', 'dist/', '.next/', '.turbo/', 'coverage/'],
  python: ['__pycache__/', '*.pyc', '.venv/', '.pytest_cache/'],
  rust: ['target/'],
  go: ['bin/'],
  dotnet: ['bin/', 'obj/', '*.user'],
};

/** Compact web-hackathon baseline for an empty directory or an unknown stack. */
const FALLBACK_RULES = [...STACK_RULES.node, ...STACK_RULES.python];

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

function rulesForStacks(stacks: StackId[]): string[] {
  const selected = STACK_ORDER.filter((id) => stacks.includes(id));
  if (selected.length === 0) return FALLBACK_RULES;
  return dedupe(selected.flatMap((id) => STACK_RULES[id]));
}

function desiredRules(stacks: StackId[]): string[] {
  return dedupe([...BASE_RULES, ...rulesForStacks(stacks)]);
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

interface BlockRange {
  start: number;
  end: number;
}

/** Inclusive line range of the managed block; an unterminated start runs to the end. */
function findBlock(lines: string[], startMarker: string, endMarker: string): BlockRange | null {
  const start = lines.findIndex((line) => line.trim() === startMarker);
  if (start === -1) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]?.trim() === endMarker) return { start, end: i };
  }
  return { start, end: lines.length - 1 };
}

function blockLines(rules: string[]): string[] {
  return [GITIGNORE_START, ...rules, GITIGNORE_END];
}

export function composeGitignore(
  existing: string | null,
  stacks: StackId[],
): { content: string; changed: boolean } {
  const block = blockLines(desiredRules(stacks));
  const blockText = `${block.join('\n')}\n`;

  if (existing === null || existing.trim() === '') {
    const content = blockText;
    return { content, changed: content !== existing };
  }

  const text = normalizeNewlines(existing);
  const lines = text.split('\n');
  const range = findBlock(lines, GITIGNORE_START, GITIGNORE_END);

  if (range === null) {
    const present = new Set(lines.map((line) => line.trim()));
    const missing = desiredRules(stacks).filter((rule) => !present.has(rule));
    const separator = text.endsWith('\n') ? '' : '\n';
    const content = `${text}${separator}${blockLines(missing).join('\n')}\n`;
    return { content, changed: content !== existing };
  }

  const outside = [...lines.slice(0, range.start), ...lines.slice(range.end + 1)];
  const present = new Set(outside.map((line) => line.trim()));
  const missing = desiredRules(stacks).filter((rule) => !present.has(rule));
  const content = [
    ...lines.slice(0, range.start),
    ...blockLines(missing),
    ...lines.slice(range.end + 1),
  ].join('\n');
  return { content, changed: content !== existing };
}

/** Content is null when nothing but whitespace remains after the block is removed. */
export function stripGitignoreBlock(existing: string): { content: string | null; removed: boolean } {
  const text = normalizeNewlines(existing);
  const lines = text.split('\n');
  const range = findBlock(lines, GITIGNORE_START, GITIGNORE_END);
  if (range === null) return { content: existing, removed: false };
  const content = [...lines.slice(0, range.start), ...lines.slice(range.end + 1)].join('\n');
  return { content: content.trim() === '' ? null : content, removed: true };
}
