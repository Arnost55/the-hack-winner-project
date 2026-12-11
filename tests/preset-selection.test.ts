import { describe, expect, it } from 'vitest';
import { PRESETS, resolvePresetIds } from '../src/catalog/presets.js';

describe('resolvePresetIds', () => {
  it('resolves a single preset to its own lists', () => {
    const resolved = resolvePresetIds(['hackathon-core']);
    expect(resolved).toEqual({
      presetIds: ['hackathon-core'],
      skillIds: PRESETS['hackathon-core']!.skillIds,
      mcpIds: [],
      agentIds: [],
    });
  });

  it('resolves the idea-council preset to its skill and four council subagents', () => {
    const resolved = resolvePresetIds(['idea-council']);
    expect(resolved.presetIds).toEqual(['idea-council']);
    expect(resolved.skillIds).toEqual(['idea-council']);
    expect(resolved.agentIds).toEqual([
      'council-niche-hunter',
      'council-sponsor-analyst',
      'council-scope-killer',
      'council-critic',
    ]);
  });

  it('unions a hackathon preset with a stack preset, order-preserving', () => {
    const resolved = resolvePresetIds(['hackathon-core', 'full-stack-web']);
    expect(resolved.presetIds).toEqual(['hackathon-core', 'full-stack-web']);
    expect(resolved.skillIds).toEqual([
      ...PRESETS['hackathon-core']!.skillIds,
      ...PRESETS['full-stack-web']!.skillIds,
    ]);
    expect(resolved.mcpIds).toEqual(PRESETS['full-stack-web']!.mcpIds);
  });

  it('dedupes overlapping skill ids across presets', () => {
    // ai-agents and full-stack-web both include verification-before-completion.
    const resolved = resolvePresetIds(['ai-agents', 'full-stack-web']);
    expect(new Set(resolved.skillIds).size).toBe(resolved.skillIds.length);
    expect(resolved.skillIds.filter((id) => id === 'verification-before-completion')).toHaveLength(1);
    // First-seen order: ai-agents' copy comes before full-stack-web's other skills.
    expect(resolved.skillIds[0]).toBe('mcp-builder');
  });

  it('dedupes repeated preset ids', () => {
    const resolved = resolvePresetIds(['design-heavy', 'design-heavy']);
    expect(resolved.presetIds).toEqual(['design-heavy']);
    expect(resolved.skillIds).toEqual(PRESETS['design-heavy']!.skillIds);
  });

  it('returns empty lists for no presets', () => {
    expect(resolvePresetIds([])).toEqual({ presetIds: [], skillIds: [], mcpIds: [], agentIds: [] });
  });

  it('throws on an unknown preset id', () => {
    expect(() => resolvePresetIds(['hackathon-core', 'no-such-preset'])).toThrow(
      /Unknown preset "no-such-preset"/,
    );
  });
});
