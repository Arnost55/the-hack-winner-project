import { checkbox, confirm, input, select } from '@inquirer/prompts';
import type { AgentEntry, McpEntry, SkillEntry } from '../catalog/schema.js';
import { DEFAULT_PRESET_ID, type Preset } from '../catalog/presets.js';
import type { Scope } from '../adapters/types.js';

export class CancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'CancelledError';
  }
}

function rethrowCancelled(err: unknown): never {
  if (err instanceof Error && err.name === 'ExitPromptError') {
    throw new CancelledError();
  }
  throw err;
}

async function catchCancel<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    rethrowCancelled(err);
  }
}

export interface DetectedAgentInfo {
  id: string;
  displayName: string;
  detected: boolean;
  detail: string;
}

export async function askScope(): Promise<Scope> {
  const answer = await catchCancel(
    select({
      message: 'Install scope:',
      choices: [
        { name: 'Project (this repo only)', value: 'project' as Scope },
        { name: 'User (whole machine)', value: 'user' as Scope },
      ],
      // @inquirer defaults `loop` to true: the cursor wraps from the last item
      // back to the first, which feels like an endless list (especially with
      // 26 agents). Stop at the ends instead.
      loop: false,
    }),
  );
  return answer;
}

export async function askAgents(detected: DetectedAgentInfo[]): Promise<string[]> {
  return catchCancel(
    checkbox({
      message: 'Which agents?',
      choices: detected.map((d) => ({
        name: `${d.displayName} (${d.id})${d.detected ? '' : ' — not detected'}`,
        value: d.id,
        // Detection is only a hint: pre-select what was found, and always
        // offer the generic .agents adapter (the cross-agent default).
        checked: d.detected || d.id === 'agents',
      })),
      pageSize: 15,
      loop: false,
      required: true,
    }),
  );
}

/**
 * Multi-select preset picker. Presets are suggestions that can be combined
 * (e.g. Hackathon Core with any stack preset), so Hackathon Core is listed
 * first and pre-checked, while stack presets start unchecked.
 */
export async function askPresets(presets: Preset[]): Promise<string[]> {
  const ordered = [...presets].sort((a, b) => {
    if (a.id === DEFAULT_PRESET_ID) return -1;
    if (b.id === DEFAULT_PRESET_ID) return 1;
    return 0;
  });
  return catchCancel(
    checkbox({
      message: 'Presets (optional, combinable suggestions):',
      choices: ordered.map((p) => ({
        name: `${p.name} (${p.id})`,
        value: p.id,
        description: p.description,
        checked: p.id === DEFAULT_PRESET_ID,
      })),
      pageSize: 10,
      loop: false,
    }),
  );
}

function skillDescription(s: SkillEntry): string {
  const license = s.licenseVerified && s.license ? s.license : 'license unverified';
  return `${s.author} · ${license}`;
}

function matchesSkillFilter(s: SkillEntry, filter: string): boolean {
  if (!filter) return true;
  const q = filter.toLowerCase();
  return [s.id, s.name, s.description, s.author, ...s.categories, ...s.tags]
    .join(' ')
    .toLowerCase()
    .includes(q);
}

export async function askSkills(
  catalogSkills: SkillEntry[],
  installedIds: Set<string>,
  filter?: string,
): Promise<string[]> {
  let f = filter;
  if (f === undefined) {
    const typed = await catchCancel(
      input({
        message: 'Filter skills (blank = all):',
      }),
    );
    f = typed.trim();
  }
  const choices = catalogSkills
    .filter((s) => matchesSkillFilter(s, f ?? ''))
    .map((s) => ({
      name: `${s.name} (${s.id})`,
      value: s.id,
      description: skillDescription(s),
      checked: installedIds.has(s.id),
    }));
  return catchCancel(
    checkbox({
      message: 'Select skills:',
      choices,
      pageSize: 15,
      loop: false,
    }),
  );
}

function matchesMcpFilter(m: McpEntry, filter: string): boolean {
  if (!filter) return true;
  const q = filter.toLowerCase();
  return [m.id, m.name, m.description, m.author, ...m.categories, ...m.tags]
    .join(' ')
    .toLowerCase()
    .includes(q);
}

export async function askMcpServers(
  catalogMcp: McpEntry[],
  installedIds: Set<string>,
  filter?: string,
): Promise<string[]> {
  let f = filter;
  if (f === undefined) {
    const typed = await catchCancel(
      input({
        message: 'Filter MCP servers (blank = all):',
      }),
    );
    f = typed.trim();
  }
  const choices = catalogMcp
    .filter((m) => matchesMcpFilter(m, f ?? ''))
    .map((m) => {
      if (m.install.kind === 'roadmap') {
        return {
          name: `${m.name} (${m.id})`,
          value: m.id,
          description: `${m.author} · roadmap (not installable)`,
          disabled: true as const,
          checked: false,
        };
      }
      const license = m.licenseVerified && m.license ? m.license : 'license unverified';
      return {
        name: `${m.name} (${m.id})`,
        value: m.id,
        description: `${m.author} · ${license}`,
        checked: installedIds.has(m.id),
      };
    });
  return catchCancel(
    checkbox({
      message: 'Select MCP servers:',
      choices,
      pageSize: 15,
      loop: false,
    }),
  );
}

export async function askConfirm(message: string, defaultValue = false): Promise<boolean> {
  return catchCancel(confirm({ message, default: defaultValue }));
}

/**
 * Single fast toggle for workspace bootstrap (git init, .gitignore, AGENTS.md,
 * CLAUDE.md). Defaults ON when the folder is not already a git repo.
 */
export async function askBootstrap(inExistingRepo: boolean): Promise<boolean> {
  return catchCancel(
    confirm({
      message: 'Bootstrap workspace (git init, .gitignore, AGENTS.md + CLAUDE.md)?',
      default: !inExistingRepo,
    }),
  );
}

function agentDescription(a: AgentEntry): string {
  return `${a.author} · ${a.modelProfile}`;
}

/**
 * Multi-select subagent picker over the catalog's `agents`. Subagents are
 * separate from target coding agents (`askAgents`), so this never touches
 * that selection.
 */
export async function askSubagents(
  catalogAgents: AgentEntry[],
  installedIds: Set<string>,
): Promise<string[]> {
  if (catalogAgents.length === 0) return [];
  return catchCancel(
    checkbox({
      message: 'Select subagents:',
      choices: catalogAgents.map((a) => ({
        name: `${a.name} (${a.id})`,
        value: a.id,
        description: agentDescription(a),
        checked: installedIds.has(a.id),
      })),
      pageSize: 15,
      loop: false,
    }),
  );
}

/** Free-text prompt (e.g. an optional model slug); blank is always valid. */
export async function askInput(message: string): Promise<string> {
  return catchCancel(input({ message }));
}
