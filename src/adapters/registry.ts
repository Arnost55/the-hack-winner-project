import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { commandCodeAdapter } from './commandcode.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { geminiAdapter } from './gemini.js';
import { opencodeAdapter } from './opencode.js';
import { t3codeAdapter } from './t3code.js';
import type { AgentAdapter } from './types.js';

export const AGENT_IDS = [
  'claude-code',
  'codex',
  'opencode',
  'gemini',
  'cursor',
  'copilot',
  'commandcode',
  't3code',
] as const;

export const ADAPTERS: AgentAdapter[] = [
  claudeAdapter,
  codexAdapter,
  opencodeAdapter,
  geminiAdapter,
  cursorAdapter,
  copilotAdapter,
  commandCodeAdapter,
  t3codeAdapter,
];

export function getAdapter(id: string): AgentAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}

export { claudeAdapter } from './claude.js';
export { codexAdapter } from './codex.js';
export { opencodeAdapter } from './opencode.js';
export { geminiAdapter } from './gemini.js';
export { cursorAdapter } from './cursor.js';
export { copilotAdapter } from './copilot.js';
export { commandCodeAdapter } from './commandcode.js';
export { t3codeAdapter } from './t3code.js';
