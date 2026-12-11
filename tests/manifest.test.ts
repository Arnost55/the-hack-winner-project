import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseLock,
  parseManifest,
  serializeLock,
  serializeManifest,
  type LockData,
  type ManifestData,
} from '../src/manifest/manifest.js';
import { emptyState, loadState, saveState, stateFilePath } from '../src/manifest/state.js';

const MANIFEST: ManifestData = {
  schemaVersion: 1,
  scope: 'project',
  agents: ['claude-code'],
  skills: ['frontend-design'],
  mcpServers: ['context7'],
  subagents: [],
  preset: 'full-stack-web',
  createdAt: '2026-12-09T00:00:00.000Z',
};

const LOCK: LockData = {
  schemaVersion: 1,
  entries: {
    'frontend-design': {
      kind: 'skill',
      revision: 'c82f95bc9d46711013adb11f692bcd915f559ce0',
    },
    'scope-to-demo': { kind: 'skill', local: true },
    context7: { kind: 'mcp' },
  },
  installedAt: '2026-12-09T00:00:00.000Z',
};

describe('manifest serialization', () => {
  it('manifest round-trips through serialize/parse', () => {
    const parsed = parseManifest(JSON.parse(serializeManifest(MANIFEST)) as unknown);
    expect(parsed).toEqual(MANIFEST);
  });

  it('round-trips multiple presets and still reads the legacy single preset', () => {
    const multi: ManifestData = {
      ...MANIFEST,
      preset: undefined,
      presets: ['hackathon-core', 'full-stack-web'],
    };
    const parsed = parseManifest(JSON.parse(serializeManifest(multi)) as unknown);
    expect(parsed.presets).toEqual(['hackathon-core', 'full-stack-web']);

    const legacy = parseManifest({
      schemaVersion: 1,
      scope: 'project',
      agents: [],
      skills: [],
      mcpServers: [],
      preset: 'design-heavy',
      createdAt: MANIFEST.createdAt,
    });
    expect(legacy.preset).toBe('design-heavy');
    expect(legacy.presets).toBeUndefined();
  });

  it('lock round-trips through serialize/parse', () => {
    const parsed = parseLock(JSON.parse(serializeLock(LOCK)) as unknown);
    expect(parsed).toEqual(LOCK);
  });

  it('rejects invalid manifest data', () => {
    expect(() => parseManifest({ schemaVersion: 2 })).toThrow();
    expect(() => parseManifest({ ...MANIFEST, scope: 'global' })).toThrow();
  });

  it('rejects invalid lock entries', () => {
    expect(() =>
      parseLock({ schemaVersion: 1, entries: { x: { kind: 'plugin' } }, installedAt: 'now' }),
    ).toThrow();
  });
});

describe('managed state', () => {
  it('loadState returns empty state when the file is absent', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hackkit-home-'));
    expect(await loadState(home)).toEqual(emptyState());
  });

  it('saveState/loadState round-trips under <home>/.hackkit/state.json', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hackkit-home-'));
    const state = emptyState();
    state.installs['claude-code'] = {
      'frontend-design': {
        installedAt: '2026-12-09T01:00:00.000Z',
        revision: 'c82f95bc9d46711013adb11f692bcd915f559ce0',
        contentHashes: { 'SKILL.md': 'abc123' },
      },
    };
    await saveState(home, state);

    const onDisk = JSON.parse(await readFile(stateFilePath(home), 'utf8')) as unknown;
    expect(onDisk).toEqual(state);
    expect(await loadState(home)).toEqual(state);
  });
});
