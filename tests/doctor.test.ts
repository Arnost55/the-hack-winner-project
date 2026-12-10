import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  emptyState,
  parseLock,
  runDoctor,
  serializeLock,
  sha256Text,
  type DoctorEntryReport,
  type LockData,
  type LockEntry,
  type ManagedState,
} from '../src/index.js';
import { hashToolsList, recordToolsListBaselines } from '../src/cli/doctor.js';

const tempRoots: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

const SKILL_ID = 'scope-to-demo';
const AGENT_ID = 'claude-code';

const SKILL_MD = [
  '---',
  `name: ${SKILL_ID}`,
  'description: A demo skill used by the doctor tests',
  '---',
  '',
  '# Scope to Demo',
  '',
  'Body text.',
  '',
].join('\n');

interface Fixture {
  home: string;
  project: string;
  skillDir: string;
}

/** Temp home/project with a valid installed skill at <project>/.claude/skills/<id>. */
function makeFixture(): Fixture {
  const home = makeTemp('hackkit-doctor-home-');
  const project = makeTemp('hackkit-doctor-proj-');
  const skillDir = join(project, '.claude', 'skills', SKILL_ID);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), SKILL_MD, 'utf8');
  return { home, project, skillDir };
}

function stateWithHashes(hashes: Record<string, string>): ManagedState {
  const state = emptyState();
  state.installs[AGENT_ID] = {
    [SKILL_ID]: { installedAt: '2026-01-01T00:00:00.000Z', contentHashes: hashes },
  };
  return state;
}

async function doctorFor(
  fixture: Fixture,
  opts: { state?: ManagedState | null; lockEntries?: Record<string, { kind: 'skill' | 'mcp' }> } = {},
): Promise<DoctorEntryReport> {
  const reports = await runDoctor({
    homeDir: fixture.home,
    projectRoot: fixture.project,
    scope: 'project',
    agents: [AGENT_ID],
    skillIds: [SKILL_ID],
    mcpIds: [],
    live: false,
    ...(opts.state !== undefined ? { state: opts.state } : {}),
    ...(opts.lockEntries !== undefined ? { lockEntries: opts.lockEntries } : {}),
  });
  expect(reports).toHaveLength(1);
  return reports[0]!;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
});

describe('doctor verification levels', () => {
  it('reports L5 drift when on-disk content differs from state hashes', async () => {
    const fixture = makeFixture();
    const report = await doctorFor(fixture, {
      state: stateWithHashes({ 'SKILL.md': sha256Text('different content') }),
    });
    expect(report.level1ConfigExists).toBe(true);
    expect(report.level2Valid).toBe(true);
    expect(report.level5Drift).toBe('drift');
    expect(report.safeProbe).toBe('not-performed');
  });

  it('reports L5 match when on-disk content equals state hashes', async () => {
    const fixture = makeFixture();
    const report = await doctorFor(fixture, {
      state: stateWithHashes({ 'SKILL.md': sha256Text(SKILL_MD) }),
    });
    expect(report.level5Drift).toBe('match');
  });

  it('reports L5 no-baseline when no state exists', async () => {
    const fixture = makeFixture();
    const report = await doctorFor(fixture, { state: null });
    expect(report.level5Drift).toBe('no-baseline');
  });

  it('reports L5 no-baseline when state has no content hashes for the entry', async () => {
    const fixture = makeFixture();
    const report = await doctorFor(fixture, { state: emptyState() });
    expect(report.level5Drift).toBe('no-baseline');
  });

  it('marks configGenerated when hackkit.lock.json records the entry', async () => {
    const fixture = makeFixture();
    const generated = await doctorFor(fixture, {
      state: stateWithHashes({ 'SKILL.md': sha256Text(SKILL_MD) }),
      lockEntries: { [SKILL_ID]: { kind: 'skill' } },
    });
    expect(generated.configGenerated).toBe(true);

    const notGenerated = await doctorFor(fixture, { state: null });
    expect(notGenerated.configGenerated).toBe(false);
  });

  it('keeps L4 not-required and L6 unset for skills', async () => {
    const fixture = makeFixture();
    const report = await doctorFor(fixture, { state: null });
    expect(report.level4Auth).toBe('not-required');
    expect(report.level6Handshake).toBeUndefined();
  });
});

const MCP_ID = 'context7';

/** A tools/list as a server would return it: unknown[] on purpose (not typed). */
function makeTools(names: string[]): unknown[] {
  return names.map((name) => ({
    name,
    description: `Tool ${name}`,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  }));
}

interface FetchStubOptions {
  /** HTTP status for the initialize response (tools/list is served when it is 200). */
  status?: number;
  /** Body returned for tools/list; defaults to a JSON-RPC result wrapping `tools`. */
  listBody?: string;
}

/**
 * Stub global fetch for a remote MCP entry: initialize answers 200, then
 * tools/list answers with the given tools. Records the methods it was asked for.
 */
function stubMcpFetch(tools: unknown[], opts: FetchStubOptions = {}): string[] {
  const methods: string[] = [];
  const status = opts.status ?? 200;
  const fetchStub = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const sent = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    const method = sent.method ?? '';
    methods.push(method);
    if (status !== 200) {
      return new Response('server error', { status });
    }
    if (method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200 });
    }
    const body =
      opts.listBody ?? JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools } });
    return new Response(body, { status: 200 });
  });
  vi.stubGlobal('fetch', fetchStub);
  return methods;
}

/** Live doctor run for one remote MCP entry against a temp home/project. */
async function doctorForMcp(
  fixture: Fixture,
  opts: { lockEntries?: Record<string, LockEntry> } = {},
): Promise<DoctorEntryReport> {
  const reports = await runDoctor({
    homeDir: fixture.home,
    projectRoot: fixture.project,
    scope: 'project',
    agents: [AGENT_ID],
    skillIds: [],
    mcpIds: [MCP_ID],
    live: true,
    timeoutMs: 5000,
    ...(opts.lockEntries !== undefined ? { lockEntries: opts.lockEntries } : {}),
  });
  expect(reports).toHaveLength(1);
  return reports[0]!;
}

function lockWith(entries: Record<string, LockEntry>): LockData {
  return { schemaVersion: 1, entries, installedAt: '2026-01-01T00:00:00.000Z' };
}

describe('doctor MCP token estimate (offline, stubbed fetch)', () => {
  it('estimates tokens as ceil(chars/4) of the returned tools and counts them', async () => {
    const fixture = makeFixture();
    const tools = makeTools(['resolve-library-id', 'query-docs']);
    const methods = stubMcpFetch(tools);

    const report = await doctorForMcp(fixture);

    expect(methods).toEqual(['initialize', 'tools/list']);
    expect(report.kind).toBe('mcp');
    expect(report.level6Handshake).toBe('passed');
    // An ESTIMATE from the JSON character count, not a tokenizer measurement.
    expect(report.tokenEstimate?.tokens).toBe(Math.ceil(JSON.stringify(tools).length / 4));
    expect(report.tokenEstimate?.chars).toBe(JSON.stringify(tools).length);
    expect(report.tokenEstimate?.toolCount).toBe(tools.length);
    expect(report.tokenEstimate?.entryId).toBe(MCP_ID);
    expect(report.detail.some((d) => d.includes('ESTIMATE') && d.includes('not a tokenizer'))).toBe(
      true,
    );
  });

  it('reports no tokenEstimate when the handshake fails (HTTP 500)', async () => {
    const fixture = makeFixture();
    stubMcpFetch(makeTools(['resolve-library-id']), { status: 500 });

    const report = await doctorForMcp(fixture);

    expect(report.level6Handshake).toBe('failed');
    expect(report.tokenEstimate).toBeUndefined();
    expect(report.toolsListHash).toBeUndefined();
    expect(report.detail.some((d) => d.startsWith('L6: handshake failed'))).toBe(true);
  });

  it('reports no tokenEstimate when tools/list returns no tools array', async () => {
    const fixture = makeFixture();
    stubMcpFetch([], { listBody: JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }) });

    const report = await doctorForMcp(fixture);

    expect(report.level6Handshake).toBe('failed');
    expect(report.tokenEstimate).toBeUndefined();
  });
});

describe('doctor MCP token budget data', () => {
  it('returns per-server estimates that can be sorted and summed', async () => {
    // The budget warning itself lives in cli.ts runDoctorCommand; these are the
    // figures it reads: one estimate per MCP server, sortable by tokens.
    const fixture = makeFixture();
    const tools = makeTools(['resolve-library-id', 'query-docs']);
    stubMcpFetch(tools);

    const report = await doctorForMcp(fixture);
    const other = {
      ...report,
      entryId: 'figma',
      tokenEstimate: { entryId: 'figma', tokens: 7, chars: 27, toolCount: 1 },
    };
    const estimates = [other, report]
      .filter((r) => r.tokenEstimate)
      .map((r) => r.tokenEstimate!.tokens)
      .sort((a, b) => b - a);
    const expected = Math.ceil(JSON.stringify(tools).length / 4);

    expect(estimates).toEqual([expected, 7]);
    expect(estimates.reduce((sum, n) => sum + n, 0)).toBe(expected + 7);
  });
});

describe('doctor tools/list hash stability', () => {
  it('is order-independent for the same tools', () => {
    const tools = makeTools(['alpha', 'beta', 'gamma']);
    const shuffled = [tools[2], tools[0], tools[1]];
    expect(hashToolsList(shuffled)).toBe(hashToolsList(tools));
  });

  it('is unaffected by fields outside name/description/inputSchema', () => {
    const tools = makeTools(['alpha']);
    const decorated = [{ ...(tools[0] as Record<string, unknown>), title: 'Cosmetic' }];
    expect(hashToolsList(decorated)).toBe(hashToolsList(tools));
  });

  it('changes when a description changes', () => {
    const tools = makeTools(['alpha', 'beta']);
    const changed = [
      { ...(tools[0] as Record<string, unknown>), description: 'Different text' },
      tools[1],
    ];
    expect(hashToolsList(changed)).not.toBe(hashToolsList(tools));
  });

  it('changes when an inputSchema changes', () => {
    const tools = makeTools(['alpha', 'beta']);
    const changed = [
      {
        ...(tools[0] as Record<string, unknown>),
        inputSchema: { type: 'object', properties: {} },
      },
      tools[1],
    ];
    expect(hashToolsList(changed)).not.toBe(hashToolsList(tools));
  });
});

describe('doctor tools/list baseline record and drift', () => {
  it('records hash, tool count and timestamp, then reports match and drift', async () => {
    const fixture = makeFixture();
    const lockPath = join(fixture.project, 'hackkit.lock.json');
    const tools = makeTools(['resolve-library-id', 'query-docs']);
    stubMcpFetch(tools);

    writeFileSync(lockPath, serializeLock(lockWith({ [MCP_ID]: { kind: 'mcp' } })), 'utf8');
    const first = await doctorForMcp(fixture);
    const recorded = await recordToolsListBaselines(lockPath, [first]);
    expect(recorded).toEqual({ recorded: [MCP_ID], skipped: [] });

    const onDisk = parseLock(JSON.parse(readFileSync(lockPath, 'utf8')) as unknown);
    const entry = onDisk.entries[MCP_ID]!;
    expect(entry.kind).toBe('mcp');
    expect(entry.toolsListHash).toBe(hashToolsList(tools));
    expect(entry.toolCount).toBe(tools.length);
    expect(typeof entry.recordedAt).toBe('string');
    expect(Number.isNaN(Date.parse(entry.recordedAt!))).toBe(false);

    const again = await doctorForMcp(fixture, { lockEntries: onDisk.entries });
    expect(again.level5Drift).toBe('match');

    stubMcpFetch(makeTools(['resolve-library-id', 'query-docs', 'extra-tool']));
    const changed = await doctorForMcp(fixture, { lockEntries: onDisk.entries });
    expect(changed.level5Drift).toBe('drift');
  });

  it('records only the baseline fields and keeps the rest of the lock', async () => {
    const fixture = makeFixture();
    const lockPath = join(fixture.project, 'hackkit.lock.json');
    const tools = makeTools(['alpha']);
    stubMcpFetch(tools);
    writeFileSync(
      lockPath,
      serializeLock(
        lockWith({
          [MCP_ID]: { kind: 'mcp' },
          [SKILL_ID]: { kind: 'skill', revision: 'v1' },
        }),
      ),
      'utf8',
    );

    const recorded = await recordToolsListBaselines(lockPath, [await doctorForMcp(fixture)]);
    expect(recorded.recorded).toEqual([MCP_ID]);

    const onDisk = parseLock(JSON.parse(readFileSync(lockPath, 'utf8')) as unknown);
    expect(onDisk.installedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(onDisk.entries[SKILL_ID]).toEqual({ kind: 'skill', revision: 'v1' });
    expect(onDisk.entries[MCP_ID]!.toolsListHash).toBe(hashToolsList(tools));
  });

  it('skips an entry missing from the lock instead of inventing one', async () => {
    const fixture = makeFixture();
    const lockPath = join(fixture.project, 'hackkit.lock.json');
    stubMcpFetch(makeTools(['alpha']));
    writeFileSync(lockPath, serializeLock(lockWith({})), 'utf8');

    const recorded = await recordToolsListBaselines(lockPath, [await doctorForMcp(fixture)]);
    expect(recorded).toEqual({ recorded: [], skipped: [MCP_ID] });

    const onDisk = parseLock(JSON.parse(readFileSync(lockPath, 'utf8')) as unknown);
    expect(onDisk.entries[MCP_ID]).toBeUndefined();
  });

  it('skips every id when the lock file does not exist', async () => {
    const fixture = makeFixture();
    stubMcpFetch(makeTools(['alpha']));

    const recorded = await recordToolsListBaselines(join(fixture.project, 'missing.lock.json'), [
      await doctorForMcp(fixture),
    ]);
    expect(recorded).toEqual({ recorded: [], skipped: [MCP_ID] });
  });
});
