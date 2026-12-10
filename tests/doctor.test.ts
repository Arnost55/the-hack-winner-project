import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  emptyState,
  runDoctor,
  sha256Text,
  type DoctorEntryReport,
  type ManagedState,
} from '../src/index.js';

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
