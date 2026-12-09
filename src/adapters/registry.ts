import { antigravityAdapter } from './antigravity.js';
import { claudeAdapter } from './claude.js';
import { clineAdapter } from './cline.js';
import { codexAdapter } from './codex.js';
import { commandCodeAdapter } from './commandcode.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { deepseekAdapter } from './deepseek.js';
import { devinAdapter } from './devin.js';
import { geminiAdapter } from './gemini.js';
import { grokAdapter } from './grok.js';
import { opencodeAdapter } from './opencode.js';
import { rooCodeAdapter } from './roocode.js';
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
  'antigravity',
  'grok',
  'devin',
  'cline',
  'roocode',
  'deepseek',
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
  antigravityAdapter,
  grokAdapter,
  devinAdapter,
  clineAdapter,
  rooCodeAdapter,
  deepseekAdapter,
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
export { antigravityAdapter } from './antigravity.js';
export { grokAdapter } from './grok.js';
export { devinAdapter } from './devin.js';
export { clineAdapter } from './cline.js';
export { rooCodeAdapter } from './roocode.js';
export { deepseekAdapter } from './deepseek.js';
