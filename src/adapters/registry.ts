import { agentsAdapter } from './agents.js';
import { ampAdapter } from './amp.js';
import { antigravityAdapter } from './antigravity.js';
import { augmentAdapter } from './augment.js';
import { claudeAdapter } from './claude.js';
import { clineAdapter } from './cline.js';
import { codexAdapter } from './codex.js';
import { commandCodeAdapter } from './commandcode.js';
import { continueAdapter } from './continue.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { deepseekAdapter } from './deepseek.js';
import { devinAdapter } from './devin.js';
import { geminiAdapter } from './gemini.js';
import { grokAdapter } from './grok.js';
import { junieAdapter } from './junie.js';
import { kiloAdapter } from './kilo.js';
import { kiroAdapter } from './kiro.js';
import { museAdapter } from './muse.js';
import { opencodeAdapter } from './opencode.js';
import { piAdapter } from './pi.js';
import { qwenAdapter } from './qwen.js';
import { rooCodeAdapter } from './roocode.js';
import { t3codeAdapter } from './t3code.js';
import { traeAdapter } from './trae.js';
import { warpAdapter } from './warp.js';
import { zedAdapter } from './zed.js';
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
  'kiro',
  'pi',
  'muse',
  'zed',
  'warp',
  'amp',
  'qwen',
  'trae',
  'augment',
  'kilo',
  'junie',
  'continue',
  'agents',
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
  kiroAdapter,
  piAdapter,
  museAdapter,
  zedAdapter,
  warpAdapter,
  ampAdapter,
  qwenAdapter,
  traeAdapter,
  augmentAdapter,
  kiloAdapter,
  junieAdapter,
  continueAdapter,
  agentsAdapter,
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
export { kiroAdapter } from './kiro.js';
export { piAdapter } from './pi.js';
export { museAdapter } from './muse.js';
export { zedAdapter } from './zed.js';
export { warpAdapter } from './warp.js';
export { ampAdapter } from './amp.js';
export { qwenAdapter } from './qwen.js';
export { traeAdapter } from './trae.js';
export { augmentAdapter } from './augment.js';
export { kiloAdapter } from './kilo.js';
export { junieAdapter } from './junie.js';
export { continueAdapter } from './continue.js';
export { agentsAdapter } from './agents.js';
