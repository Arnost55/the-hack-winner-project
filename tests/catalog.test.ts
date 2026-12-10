import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import { PRESETS } from '../src/catalog/presets.js';
import { validateCatalog } from '../src/catalog/schema.js';

describe('catalog', () => {
  it('validates against the schema', () => {
    expect(() => validateCatalog(CATALOG)).not.toThrow();
    expect(CATALOG.schemaVersion).toBe(1);
  });

  it('has unique skill and MCP ids', () => {
    const skillIds = CATALOG.skills.map((s) => s.id);
    const mcpIds = CATALOG.mcpServers.map((m) => m.id);
    expect(new Set(skillIds).size).toBe(skillIds.length);
    expect(new Set(mcpIds).size).toBe(mcpIds.length);
  });

  it('contains the expected github skills pinned to 40-hex revisions', () => {
    const expected = [
      'frontend-design',
      'webapp-testing',
      'mcp-builder',
      'react-best-practices',
      'web-design-guidelines',
      'supabase',
      'supabase-postgres-best-practices',
      'systematic-debugging',
      'verification-before-completion',
    ];
    for (const id of expected) {
      const skill = CATALOG.skills.find((s) => s.id === id);
      expect(skill, id).toBeDefined();
      if (skill?.upstream.kind !== 'github') throw new Error(`${id} must be a github skill`);
      expect(skill.upstream.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(skill.upstream.repo).toBeTruthy();
      expect(skill.upstream.path).toBeTruthy();
    }
  });

  it('contains the nine local hackkit skills', () => {
    for (const id of [
      'hackathon-rules-audit',
      'scope-to-demo',
      'demo-reliability',
      'pitch-and-submission',
      'hackathon-kickoff',
      'idea-selection',
      'build-provenance',
      'sponsor-proof',
      'event-compiler',
    ]) {
      const skill = CATALOG.skills.find((s) => s.id === id);
      expect(skill, id).toBeDefined();
      expect(skill?.upstream).toEqual({ kind: 'local', path: `skills/${id}` });
      expect(skill?.author).toBe('hackkit');
    }
  });

  it('marks stripe MCP as roadmap (unverified)', () => {
    const stripe = CATALOG.mcpServers.find((m) => m.id === 'stripe');
    expect(stripe).toBeDefined();
    expect(stripe?.install.kind).toBe('roadmap');
  });

  it('has every preset referencing existing ids', () => {
    const skillIds = new Set(CATALOG.skills.map((s) => s.id));
    const mcpIds = new Set(CATALOG.mcpServers.map((m) => m.id));
    for (const preset of Object.values(PRESETS)) {
      for (const skillId of preset.skillIds) {
        expect(skillIds.has(skillId), `${preset.id} skill ${skillId}`).toBe(true);
      }
      for (const mcpId of preset.mcpIds) {
        expect(mcpIds.has(mcpId), `${preset.id} mcp ${mcpId}`).toBe(true);
      }
    }
  });

  it('includes the four required presets plus hackathon-core', () => {
    for (const id of ['full-stack-web', 'ai-agents', 'research-rag', 'design-heavy', 'hackathon-core']) {
      expect(PRESETS[id], id).toBeDefined();
    }
  });

  it('hackathon-core is a stack-agnostic process preset with no MCP servers', () => {
    const preset = PRESETS['hackathon-core']!;
    expect(preset.name).toBe('Hackathon Core');
    expect(preset.skillIds).toEqual([
      'hackathon-rules-audit',
      'scope-to-demo',
      'demo-reliability',
      'pitch-and-submission',
      'sponsor-proof',
      'event-compiler',
    ]);
    expect(preset.mcpIds).toEqual([]);
    expect(preset.notes).toHaveLength(1);
    expect(preset.notes[0]).toMatch(/suggestion|combine/i);
  });
});
