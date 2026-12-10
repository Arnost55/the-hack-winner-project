import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';

describe('Devpost / event-compiler safety', () => {
  it('never requests a write scope for the Devpost MCP', () => {
    const devpost = CATALOG.mcpServers.find((m) => m.id === 'devpost')!;
    expect(devpost).toBeDefined();
    // The server declares mcp:read and mcp:write; the catalog must request read only.
    expect(devpost.auth.scopes).toEqual(['mcp:read']);
    expect(devpost.auth.scopes.some((s) => /write/.test(s))).toBe(false);
  });

  it('keeps the Devpost MCP non-installable while its tool list is unverified', () => {
    const devpost = CATALOG.mcpServers.find((m) => m.id === 'devpost')!;
    expect(devpost.install.kind).toBe('roadmap');
  });

  it('ships the event-compiler skill with instructions to stop rather than infer', async () => {
    const { fetchLocalSkillFiles } = await import('../src/installers/skill-installer.js');
    const { validateSkillFiles } = await import('../src/skills/validation.js');
    const entry = CATALOG.skills.find((s) => s.id === 'event-compiler')!;
    const files = await fetchLocalSkillFiles(entry, process.cwd());
    expect(() => validateSkillFiles(files, { expectedName: 'event-compiler' })).not.toThrow();
    const skillMd = files.find((f) => f.relativePath === 'SKILL.md')!.content;
    expect(skillMd).toMatch(/never infers or invents judging criteria/i);
    expect(skillMd).toMatch(/mcp:read/);
    expect(skillMd).toMatch(/never call a write tool/i);
  });
});
