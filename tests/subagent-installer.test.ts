import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { sha256Text } from '../src/planner/plan.js';
import { parseAgentDefinition, type AgentDefinition } from '../src/agents/definition.js';
import type { AgentEntry } from '../src/catalog/schema.js';
import type { AgentAdapter, InstallContext } from '../src/adapters/types.js';
import type { PlanAction } from '../src/planner/plan.js';
import { opencodeAdapter } from '../src/adapters/opencode.js';
import {
  planSubagentInstall,
  planSubagentRemove,
  serializeClaudeSubagent,
  serializeOpenCodeSubagent,
  subagentSupportOf,
} from '../src/installers/subagent-installer.js';

const SAMPLE_AGENT_MD = [
  '---',
  'id: council-niche-hunter',
  'name: council-niche-hunter',
  'description: "Finds hyper-niche, non-generic hackathon pain points in one fast pass."',
  'role: scout',
  'tools: []',
  'disallowedTools: [WebSearch, WebFetch, Bash, Write, Edit]',
  'maxTurns: 1',
  'wordLimit: 120',
  'modelProfile: fast-free',
  '---',
  '',
  'You are council-niche-hunter, a scout. One pass, no tools.',
  '',
].join('\n');

const SAMPLE_BODY = '# Niche hunter\n\nOne pass, no tools. Hard cap: 120 words.\n';

function sampleDefinition(): AgentDefinition {
  const parsed = parseAgentDefinition(SAMPLE_AGENT_MD);
  if (!parsed.ok || parsed.definition === undefined) {
    throw new Error(`sample AGENT.md did not parse: ${parsed.errors.join('; ')}`);
  }
  return parsed.definition;
}

const SAMPLE_ENTRY: AgentEntry = {
  id: 'council-niche-hunter',
  name: 'Council Niche Hunter',
  description: 'Finds hyper-niche hackathon pain points.',
  categories: ['agents'],
  tags: ['council'],
  author: 'hackkit',
  provenance: 'official',
  upstream: { kind: 'local', path: 'agents/council-niche-hunter' },
  verifiedAt: '2026-12-11',
  license: 'MIT',
  licenseVerified: true,
  requiresBinaries: [],
  dependencies: [],
  modelProfile: 'fast-free',
};

const CTX: InstallContext = {
  homeDir: join('home'),
  projectRoot: join('project'),
  scope: 'project',
};

function frontmatterOf(content: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  if (match === null || match[1] === undefined) {
    throw new Error(`missing YAML frontmatter in:\n${content}`);
  }
  const parsed: unknown = parse(match[1]);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('frontmatter is not a YAML mapping');
  }
  return parsed as Record<string, unknown>;
}

function openCodeAdapter(): AgentAdapter {
  return {
    id: 'opencode',
    displayName: 'OpenCode',
    subagentSupport: 'native',
    planAgentInstall: (
      ctx: InstallContext,
      entry: AgentEntry,
      files: { relativePath: string; content: string }[],
    ) =>
      files.map(
        (f) =>
          ({
            type: 'write-file',
            path: join(ctx.projectRoot, '.opencode', 'agents', f.relativePath),
            content: f.content,
            baseHash: null,
            description: `Install subagent "${entry.id}": ${f.relativePath}`,
          }) satisfies PlanAction,
      ),
  } as unknown as AgentAdapter;
}

function warnOnlyAdapter(): AgentAdapter {
  return {
    id: 'codex',
    displayName: 'Codex',
  } as unknown as AgentAdapter;
}

function writeFileActions(actions: PlanAction[]): Extract<PlanAction, { type: 'write-file' }>[] {
  return actions.filter(
    (a): a is Extract<PlanAction, { type: 'write-file' }> => a.type === 'write-file',
  );
}

describe('subagentSupportOf', () => {
  it('defaults to none when the adapter declares nothing', () => {
    expect(subagentSupportOf(warnOnlyAdapter())).toBe('none');
    expect(subagentSupportOf(openCodeAdapter())).toBe('native');
  });
});

describe('serializeOpenCodeSubagent', () => {
  it('emits V2 frontmatter with mode, steps and deny permissions', () => {
    const fm = frontmatterOf(serializeOpenCodeSubagent(sampleDefinition(), SAMPLE_BODY));
    expect(fm['description']).toBe(
      'Finds hyper-niche, non-generic hackathon pain points in one fast pass.',
    );
    expect(fm['mode']).toBe('subagent');
    expect(fm['steps']).toBe(1);
    const permissions = fm['permissions'] as { action: string; resource: string; effect: string }[];
    expect(permissions).toEqual(
      expect.arrayContaining([
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'webfetch', resource: '*', effect: 'deny' },
        { action: 'websearch', resource: '*', effect: 'deny' },
      ]),
    );
    // Write and Edit both map to 'edit': one deduped rule.
    expect(permissions.filter((p) => p.action === 'edit')).toHaveLength(1);
    expect(permissions.every((p) => p.effect === 'deny' && p.resource === '*')).toBe(true);
  });

  it('omits model by default and emits it only when modelSlug is provided', () => {
    const def = sampleDefinition();
    expect(frontmatterOf(serializeOpenCodeSubagent(def, SAMPLE_BODY))).not.toHaveProperty('model');
    const fm = frontmatterOf(
      serializeOpenCodeSubagent(def, SAMPLE_BODY, { modelSlug: 'anthropic/claude-haiku-4#beta' }),
    );
    expect(fm['model']).toBe('anthropic/claude-haiku-4#beta');
  });

  it('never emits legacy V1 fields', () => {
    const fm = frontmatterOf(serializeOpenCodeSubagent(sampleDefinition(), SAMPLE_BODY));
    expect(fm).not.toHaveProperty('tools');
    expect(fm).not.toHaveProperty('permission');
    expect(fm).not.toHaveProperty('maxSteps');
  });

  it('appends the body after the frontmatter, newline-terminated', () => {
    const out = serializeOpenCodeSubagent(sampleDefinition(), SAMPLE_BODY);
    expect(out.endsWith('One pass, no tools. Hard cap: 120 words.\n')).toBe(true);
    expect(out).toContain('\n---\n\n# Niche hunter');
  });
});

describe('serializeClaudeSubagent', () => {
  it('emits required Claude fields with camelCase names', () => {
    const fm = frontmatterOf(serializeClaudeSubagent(sampleDefinition(), SAMPLE_BODY));
    expect(fm['name']).toBe('council-niche-hunter');
    expect(fm['description']).toBe(
      'Finds hyper-niche, non-generic hackathon pain points in one fast pass.',
    );
    expect(fm['model']).toBe('haiku');
    expect(fm['maxTurns']).toBe(1);
    expect(fm['tools']).toEqual([]);
    const disallowed = String(fm['disallowedTools']).split(',').map((t) => t.trim());
    expect(disallowed).toEqual(['WebSearch', 'WebFetch', 'Bash', 'Write', 'Edit']);
  });

  it('ignores modelSlug: Claude aliases are never OpenCode provider slugs', () => {
    const fm = frontmatterOf(
      serializeClaudeSubagent(sampleDefinition(), SAMPLE_BODY, { modelSlug: 'openai/gpt-5' }),
    );
    expect(fm['model']).toBe('haiku');
  });

  it('omits model for the balanced profile so the subagent inherits', () => {
    const fm = frontmatterOf(
      serializeClaudeSubagent({ ...sampleDefinition(), modelProfile: 'balanced' }, SAMPLE_BODY),
    );
    expect(fm).not.toHaveProperty('model');
  });

  it('omits disallowedTools when nothing is denied', () => {
    const fm = frontmatterOf(
      serializeClaudeSubagent({ ...sampleDefinition(), disallowedTools: [] }, SAMPLE_BODY),
    );
    expect(fm).not.toHaveProperty('disallowedTools');
  });
});

describe('planSubagentInstall', () => {
  it('plans one native write-file with the serialized content', () => {
    const adapter = openCodeAdapter();
    const def = sampleDefinition();
    const actions = planSubagentInstall(adapter, CTX, SAMPLE_ENTRY, def, SAMPLE_BODY);
    const writes = writeFileActions(actions);
    expect(writes).toHaveLength(1);
    const write = writes[0]!;
    expect(write.path.endsWith(join('.opencode', 'agents', 'council-niche-hunter.md'))).toBe(true);
    expect(write.path).toBe(
      join(CTX.projectRoot, '.opencode', 'agents', 'council-niche-hunter.md'),
    );
    expect(write.content).toBe(serializeOpenCodeSubagent(def, SAMPLE_BODY));
    expect(write.baseHash).toBeNull();
  });

  it('passes modelSlug through to the OpenCode serializer', () => {
    const opts = { modelSlug: 'anthropic/claude-haiku-4#beta' };
    const writes = writeFileActions(
      planSubagentInstall(openCodeAdapter(), CTX, SAMPLE_ENTRY, sampleDefinition(), SAMPLE_BODY, opts),
    );
    expect(frontmatterOf(writes[0]!.content)['model']).toBe('anthropic/claude-haiku-4#beta');
  });

  it('warns and writes nothing for an adapter without subagent support', () => {
    const actions = planSubagentInstall(
      warnOnlyAdapter(),
      CTX,
      SAMPLE_ENTRY,
      sampleDefinition(),
      SAMPLE_BODY,
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    expect(writeFileActions(actions)).toHaveLength(0);
    const message = actions[0]?.type === 'warn' ? actions[0].message : '';
    expect(message).toContain('Subagent "council-niche-hunter"');
    expect(message).toContain('Codex');
    expect(message).toContain('nothing written');
  });

  it('warns for skill-fallback adapters too (for now)', () => {
    const adapter = { ...warnOnlyAdapter(), subagentSupport: 'skill-fallback' } as AgentAdapter;
    const actions = planSubagentInstall(
      adapter,
      CTX,
      SAMPLE_ENTRY,
      sampleDefinition(),
      SAMPLE_BODY,
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
  });

  it('fails closed for a native adapter with no verified serializer', () => {
    const adapter = {
      id: 'mystery-agent',
      displayName: 'Mystery',
      subagentSupport: 'native',
      planAgentInstall: () => [],
    } as unknown as AgentAdapter;
    expect(() =>
      planSubagentInstall(adapter, CTX, SAMPLE_ENTRY, sampleDefinition(), SAMPLE_BODY),
    ).toThrow(/mystery-agent/);
  });
});

describe('planSubagentRemove', () => {
  it('delegates to planRemoveAgent on a native adapter', () => {
    const expected: PlanAction[] = [
      {
        type: 'delete-file',
        path: join('project', '.opencode', 'agents', 'council-niche-hunter.md'),
        description: 'Remove subagent',
      },
    ];
    const adapter = {
      ...openCodeAdapter(),
      planRemoveAgent: () => expected,
    } as AgentAdapter;
    expect(planSubagentRemove(adapter, CTX, 'council-niche-hunter')).toEqual(expected);
  });

  it('warns when the adapter cannot have written the subagent', () => {
    const actions = planSubagentRemove(warnOnlyAdapter(), CTX, 'council-niche-hunter');
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('warn');
    const message = actions[0]?.type === 'warn' ? actions[0].message : '';
    expect(message).toContain('Subagent "council-niche-hunter"');
    expect(message).toContain('Codex');
    expect(message).toContain('nothing to remove');
  });
});

describe('planSubagentInstall overlay', () => {
  const work = mkdtempSync(join(tmpdir(), 'hackkit-subagent-overlay-'));

  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });

  const overlayCtx: InstallContext = { homeDir: join(work, 'home'), projectRoot: work, scope: 'project' };

  it('bases the write on the overlay content when the target path is pending', () => {
    const target = join(work, '.opencode', 'agents', 'council-niche-hunter.md');
    const diskContent = '# stale on-disk\n';
    mkdirSync(join(work, '.opencode', 'agents'), { recursive: true });
    writeFileSync(target, diskContent, 'utf8');

    const def = sampleDefinition();
    const content = serializeOpenCodeSubagent(def, SAMPLE_BODY);
    const overlay = new Map<string, string>();
    overlay.set(target, content);

    // With the overlay present, baseHash reflects the pending content, not disk.
    const [overlaid] = writeFileActions(
      planSubagentInstall(opencodeAdapter, overlayCtx, SAMPLE_ENTRY, def, SAMPLE_BODY, {}, overlay),
    );
    expect(overlaid?.path).toBe(target);
    expect(overlaid?.baseHash).toBe(sha256Text(content));

    // Without an overlay, baseHash reflects the on-disk file as today.
    const [plain] = writeFileActions(
      planSubagentInstall(opencodeAdapter, overlayCtx, SAMPLE_ENTRY, def, SAMPLE_BODY),
    );
    expect(plain?.baseHash).toBe(sha256Text(diskContent));
  });
});

describe('determinism', () => {
  it('serializing twice yields identical strings', () => {
    const def = sampleDefinition();
    expect(serializeOpenCodeSubagent(def, SAMPLE_BODY)).toBe(
      serializeOpenCodeSubagent(def, SAMPLE_BODY),
    );
    expect(serializeClaudeSubagent(def, SAMPLE_BODY)).toBe(
      serializeClaudeSubagent(def, SAMPLE_BODY),
    );
  });
});
