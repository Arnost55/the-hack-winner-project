export interface Preset {
  id: string;
  name: string;
  description: string;
  skillIds: string[];
  mcpIds: string[];
  notes: string[];
}

export const PRESETS: Record<string, Preset> = {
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
    description: 'Web testing skill plus docs and web-crawl MCP servers for research and RAG building.',
    skillIds: ['webapp-testing'],
    mcpIds: ['context7', 'firecrawl'],
    notes: [
      'Firecrawl: OAuth, or FIRECRAWL_API_KEY; keyless endpoint is limited (see catalog guidance).',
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
