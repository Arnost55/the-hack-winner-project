import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import type { AgentAdapter } from './types.js';

export const AGENT_IDS = ['claude-code', 'codex'] as const;

export const ADAPTERS: AgentAdapter[] = [claudeAdapter, codexAdapter];

export function getAdapter(id: string): AgentAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}

export { claudeAdapter } from './claude.js';
export { codexAdapter } from './codex.js';
