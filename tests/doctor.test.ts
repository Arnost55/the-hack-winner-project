import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  emptyState,
  McpEntrySchema,
  parseLock,
  runDoctor,
  serializeLock,
  sha256Text,
  type DoctorEntryReport,
  type LockData,
  type LockEntry,
  type ManagedState,
  type McpEntry,
} from '../src/index.js';
import { hashToolsList, recordToolsListBaselines, runStdioHandshake } from '../src/cli/doctor.js';
import { summarizeToolBudget } from '../src/cli/cli.js';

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

describe('doctor subagent levels', () => {
  const COUNCIL_ID = 'council-niche-hunter';

  function writeCouncilAgent(project: string, content: string): string {
    const dir = join(project, '.claude', 'agents');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${COUNCIL_ID}.md`);
    writeFileSync(path, content, 'utf8');
    return path;
  }

  const VALID_AGENT = [
    '---',
    `name: ${COUNCIL_ID}`,
    'description: Finds niche ideas',
    'model: haiku',
    'maxTurns: 1',
    'tools: []',
    'disallowedTools: WebSearch, WebFetch, Bash, Write, Edit',
    '---',
    '',
    'Body.',
    '',
  ].join('\n');

  async function doctorForAgent(
    fixture: Fixture,
    opts: { state?: ManagedState | null; agentId?: string } = {},
  ): Promise<DoctorEntryReport> {
    const reports = await runDoctor({
      homeDir: fixture.home,
      projectRoot: fixture.project,
      scope: 'project',
      agents: [opts.agentId ?? AGENT_ID],
      skillIds: [],
      mcpIds: [],
      subagentIds: [COUNCIL_ID],
      live: false,
      ...(opts.state !== undefined ? { state: opts.state } : {}),
    });
    const report = reports.find((r) => r.kind === 'agent');
    expect(report).toBeDefined();
    return report!;
  }

  it('passes L1/L2 for a valid native council agent file', async () => {
    const fixture = makeFixture();
    writeCouncilAgent(fixture.project, VALID_AGENT);
    const report = await doctorForAgent(fixture);
    expect(report.kind).toBe('agent');
    expect(report.entryId).toBe(COUNCIL_ID);
    expect(report.level1ConfigExists).toBe(true);
    expect(report.level2Valid).toBe(true);
    expect(report.level4Auth).toBe('not-required');
  });

  it('reports L1 missing when the agent file does not exist', async () => {
    const fixture = makeFixture();
    const report = await doctorForAgent(fixture);
    expect(report.level1ConfigExists).toBe(false);
    expect(report.level2Valid).toBeNull();
  });

  it('fails L2 when maxTurns is not 1 for a council agent', async () => {
    const fixture = makeFixture();
    writeCouncilAgent(fixture.project, VALID_AGENT.replace('maxTurns: 1', 'maxTurns: 3'));
    const report = await doctorForAgent(fixture);
    expect(report.level2Valid).toBe(false);
    expect(report.detail.join('\n')).toMatch(/single-shot/);
  });

  it('fails L2 when a forbidden tool is not denied', async () => {
    const fixture = makeFixture();
    writeCouncilAgent(
      fixture.project,
      VALID_AGENT.replace('disallowedTools: WebSearch, WebFetch, Bash, Write, Edit', 'disallowedTools: WebSearch'),
    );
    const report = await doctorForAgent(fixture);
    expect(report.level2Valid).toBe(false);
    expect(report.detail.join('\n')).toMatch(/does not deny/);
  });

  it('reports L5 drift and match against state.json hashes', async () => {
    const fixture = makeFixture();
    writeCouncilAgent(fixture.project, VALID_AGENT);
    const state = emptyState();
    state.installs[AGENT_ID] = {
      [COUNCIL_ID]: {
        installedAt: '2026-01-01T00:00:00.000Z',
        contentHashes: { [`${COUNCIL_ID}.md`]: sha256Text('different') },
      },
    };
    expect((await doctorForAgent(fixture, { state })).level5Drift).toBe('drift');

    const matching = emptyState();
    matching.installs[AGENT_ID] = {
      [COUNCIL_ID]: {
        installedAt: '2026-01-01T00:00:00.000Z',
        contentHashes: { [`${COUNCIL_ID}.md`]: sha256Text(VALID_AGENT) },
      },
    };
    expect((await doctorForAgent(fixture, { state: matching })).level5Drift).toBe('match');
  });

  it('reports n/a for an adapter without native subagent support', async () => {
    const fixture = makeFixture();
    const report = await doctorForAgent(fixture, { agentId: 'codex' });
    expect(report.level1ConfigExists).toBe(true);
    expect(report.level5Drift).toBe('n/a');
    expect(report.detail.join('\n')).toMatch(/no native subagent files/);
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

describe('doctor tool budget summary', () => {
  /** A minimal MCP report; tokenEstimate is omitted unless given. */
  function mcpReport(
    agentId: string,
    entryId: string,
    tokens?: number,
  ): DoctorEntryReport {
    return {
      agentId,
      entryId,
      kind: 'mcp',
      level1ConfigExists: true,
      level2Valid: true,
      level3RuntimeOk: true,
      level3Detail: 'reachable',
      level4Auth: 'not-required',
      level6Handshake: 'passed',
      ...(tokens !== undefined
        ? { tokenEstimate: { entryId, tokens, chars: tokens * 4, toolCount: 2 } }
        : {}),
      safeProbe: 'not-performed',
      detail: [],
    };
  }

  it('warns over budget, listing the total and the largest server first', () => {
    const reports = [mcpReport(AGENT_ID, 'small', 100), mcpReport(AGENT_ID, 'big', 300)];
    const { info, warn } = summarizeToolBudget(reports, 200);

    expect(info).toBe(
      'Estimated tool tokens for this selection: ~400 (ESTIMATE: chars/4 across 2 server(s); not a tokenizer measurement)',
    );
    expect(warn).toBe(
      'Estimated tool tokens ~400 exceed the budget 200. Largest: big (~300), small (~100). Drop the largest server or raise --token-budget.',
    );
  });

  it('stays informational when the total fits the budget', () => {
    const reports = [mcpReport(AGENT_ID, 'small', 100), mcpReport(AGENT_ID, 'big', 300)];
    const { info, warn } = summarizeToolBudget(reports, 1000);

    expect(info).toBe(
      'Estimated tool tokens for this selection: ~400 (ESTIMATE: chars/4 across 2 server(s); not a tokenizer measurement)',
    );
    expect(warn).toBeUndefined();
  });

  it('sums only the first agent, since estimates repeat per agent', () => {
    // The same selection is reported once per agent; counting both would double it.
    const reports = [
      mcpReport(AGENT_ID, 'context7', 300),
      mcpReport('codex', 'context7', 300),
      mcpReport('codex', 'figma', 100),
    ];
    const { info, warn } = summarizeToolBudget(reports, 200);

    expect(info).toBe(
      'Estimated tool tokens for this selection: ~300 (ESTIMATE: chars/4 across 1 server(s); not a tokenizer measurement)',
    );
    expect(warn).toBe(
      'Estimated tool tokens ~300 exceed the budget 200. Largest: context7 (~300). Drop the largest server or raise --token-budget.',
    );
  });

  it('returns nothing when no report carries an estimate', () => {
    const { info, warn } = summarizeToolBudget(
      [mcpReport(AGENT_ID, 'no-tools'), mcpReport(AGENT_ID, 'also-none')],
      200,
    );

    expect(info).toBeUndefined();
    expect(warn).toBeUndefined();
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

/**
 * A stdio MCP entry whose command is the current node executable running a
 * local responder script. No npx and no network: doctor spawns command+args
 * directly (through a shell on win32 only).
 *
 * StdioMcpInstallSchema pins command to the literal 'npx', so McpEntrySchema
 * is parsed with a schema-valid stdio install first and the command/args are
 * then replaced. runStdioHandshake only reads install.kind, command and args.
 */
function stdioEntry(scriptPath: string): McpEntry {
  const parsed = McpEntrySchema.parse({
    id: 'fake-mcp',
    name: 'Fake MCP',
    description: 'Local stdio responder used by the doctor handshake tests',
    categories: ['test'],
    tags: ['test'],
    author: 'hackkit tests',
    provenance: 'community',
    install: { kind: 'stdio', command: 'npx', args: ['-y', 'fake-mcp'], packageName: 'fake-mcp' },
    auth: { method: 'none', envVarNames: [], guidance: '' },
    verifiedAt: '2026-01-01T00:00:00.000Z',
    license: null,
    licenseVerified: false,
    requiresBinaries: [],
    dependencies: [],
  });
  return {
    ...parsed,
    install: {
      kind: 'stdio',
      // Quoted only on win32: doctor spawns with shell: true there and the node
      // executable path typically contains spaces (e.g. C:\Program Files\...).
      // On POSIX it spawns without a shell, so quotes would become part of the
      // path and fail with ENOENT.
      command: process.platform === 'win32' ? '"' + process.execPath + '"' : process.execPath,
      args: [scriptPath],
      packageName: 'fake-mcp',
    },
  };
}

/** Write a script into a fresh temp dir and return its absolute path. */
function writeScript(name: string, source: string): string {
  const dir = makeTemp('hackkit-doctor-stdio-');
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

/**
 * Newline-delimited JSON-RPC responder: answers initialize (id 1) and
 * tools/list (id 2) with two tools. CommonJS so it runs under plain node.
 */
const RESPONDER_SCRIPT = [
  "const readline = require('node:readline');",
  'const rl = readline.createInterface({ input: process.stdin });',
  'const tools = [',
  "  { name: 'alpha', description: 'Tool alpha', inputSchema: { type: 'object', properties: {} } },",
  "  { name: 'beta', description: 'Tool beta', inputSchema: { type: 'object', properties: {} } },",
  '];',
  "rl.on('line', (line) => {",
  '  if (!line.trim()) return;',
  '  let msg;',
  '  try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.id === 1) {',
  "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {",
  "      protocolVersion: '2024-11-05', capabilities: { tools: {} },",
  "      serverInfo: { name: 'fake-mcp', version: '0.0.0' },",
  '    } }) + "\\n");',
  '  } else if (msg.id === 2) {',
  "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools } }) + \"\\n\");",
  '  }',
  '});',
].join('\n');

/** Never answers: keeps stdin open and the process alive until killed. */
const SILENT_SCRIPT = [
  "const readline = require('node:readline');",
  'const rl = readline.createInterface({ input: process.stdin });',
  'rl.on("line", () => {});',
  'setInterval(() => {}, 1000);',
].join('\n');

describe('doctor stdio handshake (offline, local responder)', () => {
  it('completes initialize + tools/list against a local stdio server', async () => {
    const entry = stdioEntry(writeScript('mcp-server.cjs', RESPONDER_SCRIPT));

    const result = await runStdioHandshake(entry, 5000);

    expect(result.passed).toBe(true);
    expect(result.detail).toContain('2 tool(s)');
    expect(result.tools).toHaveLength(2);
  });

  it('times out when the stdio server never responds', async () => {
    const entry = stdioEntry(writeScript('silent-server.cjs', SILENT_SCRIPT));

    const result = await runStdioHandshake(entry, 300);

    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/timed out/);
    expect(result.tools).toBeUndefined();
  });
});
