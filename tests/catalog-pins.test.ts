import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog/catalog.js';

/**
 * Guard against floating npm tags in stdio MCP install args.
 *
 * Honest limitation: this only inspects the catalog's declared strings. It
 * cannot execute `npx` (no network, no install) so it cannot prove that a
 * pinned version still resolves, that the package's contents are what we
 * expect, or that a non-`@latest` tag like `@next` would behave. It purely
 * stops `@latest` (and other non-semver suffixes) from being reintroduced.
 */

const EXACT_SEMVER_SUFFIX = /@\d+\.\d+\.\d+$/;

interface ArgCase {
  entryId: string;
  arg: string;
}

function stdioArgs(): ArgCase[] {
  const cases: ArgCase[] = [];
  for (const server of CATALOG.mcpServers) {
    if (server.install.kind !== 'stdio') continue;
    for (const arg of server.install.args) {
      cases.push({ entryId: server.id, arg });
    }
  }
  return cases;
}

describe('catalog MCP pins', () => {
  it('has no stdio args using the @latest tag', () => {
    const floating = stdioArgs().filter(({ arg }) => /@latest$/.test(arg));
    expect(
      floating.map(({ entryId, arg }) => `${entryId}: ${arg}`),
      'MCP stdio packages must be pinned to an exact version, not @latest',
    ).toEqual([]);
  });

  it('pins every versioned stdio arg to an exact semver', () => {
    const versioned = stdioArgs().filter(({ arg }) => arg.includes('@', 1));
    expect(versioned.length, 'expected at least one versioned stdio arg').toBeGreaterThan(0);
    const unpinned = versioned.filter(({ arg }) => !EXACT_SEMVER_SUFFIX.test(arg));
    expect(
      unpinned.map(({ entryId, arg }) => `${entryId}: ${arg}`),
      'versioned stdio args must end in an exact x.y.z version',
    ).toEqual([]);
  });

  it('pins the playwright MCP server to an exact version', () => {
    const playwright = CATALOG.mcpServers.find((m) => m.id === 'playwright');
    expect(playwright).toBeDefined();
    if (playwright?.install.kind !== 'stdio') throw new Error('playwright must be a stdio MCP server');
    expect(playwright.install.args).toEqual([expect.stringMatching(/^@playwright\/mcp@\d+\.\d+\.\d+$/)]);
  });
});
