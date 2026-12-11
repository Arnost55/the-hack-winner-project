import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAgentDefinition, type AgentDefinition } from '../src/agents/definition.js';
import { parseSkillFrontmatter } from '../src/skills/validation.js';
import { CATALOG } from '../src/catalog/catalog.js';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

function readRepoFile(...segments: string[]): string {
  return readFileSync(join(root, ...segments), 'utf8');
}

/** The Markdown after the closing `---` line of a SKILL.md. */
function skillBody(content: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) throw new Error('SKILL.md has no terminated frontmatter block');
  return match[1] ?? '';
}

interface CouncilAgentCase {
  id: string;
  role: 'scout' | 'critic';
}

const COUNCIL_AGENTS: CouncilAgentCase[] = [
  { id: 'council-niche-hunter', role: 'scout' },
  { id: 'council-sponsor-analyst', role: 'scout' },
  { id: 'council-scope-killer', role: 'scout' },
  { id: 'council-critic', role: 'critic' },
];

const REQUIRED_DISALLOWED_TOOLS = ['WebSearch', 'WebFetch', 'Bash', 'Write', 'Edit'];

interface LoadedAgent {
  definition: AgentDefinition;
  body: string;
}

function loadAgent(id: string): LoadedAgent {
  const content = readRepoFile('agents', id, 'AGENT.md');
  const result = parseAgentDefinition(content);
  expect(result.errors).toEqual([]);
  expect(result.ok).toBe(true);
  if (!result.definition) throw new Error(`AGENT.md for ${id} produced no definition`);
  return { definition: result.definition, body: result.body ?? '' };
}

describe.each(COUNCIL_AGENTS)('$id', ({ id, role }) => {
  it('is a valid single-turn fast-free agent with the expected role', () => {
    const { definition } = loadAgent(id);
    expect(definition.id).toBe(id);
    expect(definition.role).toBe(role);
    expect(definition.maxTurns).toBe(1);
    expect(definition.wordLimit).toBeTypeOf('number');
    expect(definition.wordLimit ?? 0).toBeGreaterThan(0);
    expect(definition.modelProfile).toBe('fast-free');
  });

  it('declares no tools and denies every tool that could slow it down', () => {
    const { definition } = loadAgent(id);
    expect(definition.tools).toEqual([]);
    for (const tool of REQUIRED_DISALLOWED_TOOLS) {
      expect(definition.disallowedTools).toContain(tool);
    }
  });

  it('body states a word cap and a single-pass rule', () => {
    const { definition, body } = loadAgent(id);

    // Brevity: the body repeats the numeric cap from the frontmatter.
    const cap = /hard cap:\s*(\d+)\s+words/i.exec(body);
    expect(cap, 'expected a "Hard cap: N words" line in the body').not.toBeNull();
    expect(Number(cap?.[1])).toBe(definition.wordLimit);

    // Single pass: no second round, no follow-up questions.
    expect(body).toMatch(/single pass only/i);
    expect(body).toMatch(/no follow-?up questions/i);
    expect(body).not.toMatch(/second pass|multiple rounds/i);
  });
});

describe('skills/idea-council/SKILL.md', () => {
  function loadSkill(): string {
    return readRepoFile('skills', 'idea-council', 'SKILL.md');
  }

  it('has valid frontmatter for the idea-council directory', () => {
    const result = parseSkillFrontmatter(loadSkill(), { expectedName: 'idea-council' });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.frontmatter?.name).toBe('idea-council');
  });

  it('runs Wave 1 as one parallel batch of scouts', () => {
    const body = skillBody(loadSkill());
    expect(body).toMatch(/wave 1/i);
    expect(body).toMatch(/parallel|concurrently/i);
    expect(body).toMatch(/one turn|single message/i);
    for (const scout of COUNCIL_AGENTS.filter((agent) => agent.role === 'scout')) {
      expect(body).toContain(scout.id);
    }
  });

  it('runs exactly one critic pass through council-critic', () => {
    const body = skillBody(loadSkill());
    expect(body).toMatch(/council-critic/);
    expect(body).toMatch(/wave 2/i);
    expect(body).toMatch(/one critic pass/i);
    expect(body).toMatch(/\bonce\b/i);
  });

  it('forbids debate loops in explicit do-not wording', () => {
    const body = skillBody(loadSkill());
    expect(body).toMatch(/no debate loops/i);

    const forbidLines = body
      .split('\n')
      .filter((line) => /\b(do not|never|forbidden)\b/i.test(line));
    expect(forbidLines.length).toBeGreaterThan(0);
    expect(forbidLines.join('\n')).toMatch(/debate|multi-round|second round/i);
  });

  it('scores against the scoring sheet and writes IDEA.md', () => {
    const body = skillBody(loadSkill());
    expect(body).toMatch(/(\.\.\/)?idea-selection\/references\/scoring-sheet\.md/);
    expect(body).toMatch(/IDEA\.md/);
    expect(existsSync(join(root, 'skills', 'idea-selection', 'references', 'scoring-sheet.md'))).toBe(
      true,
    );
  });

  it('hands off to scope-to-demo and hackathon-kickoff', () => {
    const body = skillBody(loadSkill());
    expect(body).toMatch(/scope-to-demo/);
    expect(body).toMatch(/hackathon-kickoff/);
    const handoff = body.slice(body.search(/## Step 4: handoff/i));
    expect(handoff).toMatch(/scope-to-demo/);
    expect(handoff).toMatch(/hackathon-kickoff/);
  });
});

describe('idea council cross-check with the catalog', () => {
  it('names exactly the council agents registered in CATALOG.agents', () => {
    const catalogIds = CATALOG.agents
      .map((agent) => agent.id)
      .filter((id) => id.startsWith('council-'))
      .sort();
    expect(catalogIds).toEqual(COUNCIL_AGENTS.map((agent) => agent.id).sort());

    const body = skillBody(readRepoFile('skills', 'idea-council', 'SKILL.md'));
    for (const id of catalogIds) {
      expect(body).toContain(id);
    }

    const mentioned = new Set(body.match(/council-[a-z0-9-]+/g) ?? []);
    expect([...mentioned].sort()).toEqual(catalogIds);
  });
});
