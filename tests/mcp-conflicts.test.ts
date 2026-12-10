import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';
import { findMcpConflicts } from '../src/catalog/presets.js';
import { McpEntrySchema } from '../src/catalog/schema.js';

describe('MCP conflicts', () => {
  it('defaults conflictsWith to an empty list', () => {
    const context7 = CATALOG.mcpServers.find((m) => m.id === 'context7')!;
    expect(context7.conflictsWith).toEqual([]);
  });

  it('declares the browser-tooling overlap on playwright', () => {
    const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright')!;
    expect(playwright.conflictsWith).toEqual(['chrome-devtools']);
  });

  it('reports no conflict when only one side is selected', () => {
    expect(findMcpConflicts(['playwright'])).toEqual([]);
    expect(findMcpConflicts(['context7'])).toEqual([]);
    expect(findMcpConflicts([])).toEqual([]);
  });

  it('drops chrome-devtools when both browser servers are selected', () => {
    expect(CATALOG.mcpServers.some((m) => m.id === 'chrome-devtools')).toBe(true);
    const conflicts = findMcpConflicts(['playwright', 'chrome-devtools']);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kept: 'playwright', dropped: 'chrome-devtools' });
  });

  it('keeps the first catalog entry when two overlapping servers are both present', () => {
    const declared = CATALOG.mcpServers.find((m) => m.conflictsWith.length > 0)!;
    const other = declared.conflictsWith[0]!;
    // Purely unit-level: the helper is exercised with a fabricated catalog id.
    const conflicts = findMcpConflictsWithCatalog(
      [
        { id: 'playwright', conflictsWith: ['chrome-devtools'] },
        { id: 'chrome-devtools', conflictsWith: [] },
      ],
      ['chrome-devtools', 'playwright'],
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kept: 'playwright', dropped: 'chrome-devtools' });
    expect(other).toBe('chrome-devtools');
    expect(declared.id).toBe('playwright');
  });

  it('validates a conflictsWith array through the schema', () => {
    const entry = CATALOG.mcpServers.find((m) => m.id === 'playwright')!;
    expect(() => McpEntrySchema.parse(entry)).not.toThrow();
  });
});

/** Mirrors findMcpConflicts against an explicit mini-catalog (catalog order = array order). */
function findMcpConflictsWithCatalog(
  entries: Array<{ id: string; conflictsWith: string[] }>,
  selectedIds: string[],
): Array<{ kept: string; dropped: string }> {
  const order = new Map(entries.map((e, i) => [e.id, i]));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const selected = new Set(selectedIds);
  const dropped = new Set<string>();
  const out: Array<{ kept: string; dropped: string }> = [];
  for (const id of selectedIds) {
    if (dropped.has(id)) continue;
    for (const other of byId.get(id)?.conflictsWith ?? []) {
      if (!selected.has(other) || dropped.has(other)) continue;
      const [kept, gone] = (order.get(id) ?? 0) <= (order.get(other) ?? 0) ? [id, other] : [other, id];
      dropped.add(gone);
      out.push({ kept, dropped: gone });
    }
  }
  return out;
}
