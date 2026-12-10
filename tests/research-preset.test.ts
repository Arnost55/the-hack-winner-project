import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import { PRESETS } from '../src/catalog/presets.js';

describe('research-rag preset', () => {
  it('no longer pulls in firecrawl by default', () => {
    expect(PRESETS['research-rag']!.mcpIds).not.toContain('firecrawl');
  });

  it('keeps firecrawl in the catalog so it stays opt-in selectable', () => {
    expect(CATALOG.mcpServers.some((m) => m.id === 'firecrawl')).toBe(true);
  });

  it('explains how to opt back in and labels the token figure as an estimate', () => {
    const notes = PRESETS['research-rag']!.notes.join(' ');
    expect(notes).toMatch(/--mcp firecrawl/);
    expect(notes).toMatch(/estimate/i);
  });
});
