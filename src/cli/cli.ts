import { Command, InvalidOptionArgumentError } from 'commander';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG } from '../catalog/catalog.js';
import { PRESETS, findMcpConflicts, resolvePresetIds } from '../catalog/presets.js';
import { ADAPTERS, getAdapter, AGENT_IDS } from '../adapters/registry.js';
import type { InstallContext, Scope } from '../adapters/types.js';
import {
  LOCK_FILENAME,
  MANIFEST_FILENAME,
  parseLock,
  parseManifest,
  serializeLock,
  serializeManifest,
  type LockData,
  type ManifestData,
} from '../manifest/manifest.js';
import { loadState, saveState, type ManagedState } from '../manifest/state.js';
import { applyPlan, atomicWrite, sha256Text, type Plan, type PlanAction } from '../planner/plan.js';
import {
  fetchGitHubSkillFiles,
  fetchLocalSkillFiles,
} from '../installers/skill-installer.js';
import { parseSkillFrontmatter, validateSkillFiles } from '../skills/validation.js';
import { redactSecrets } from '../security/redact.js';
import { bold, dim, green, printOk, printWarn, yellow } from './format.js';
import {
  CancelledError,
  askAgents,
  askConfirm,
  askMcpServers,
  askPresets,
  askScope,
  askSkills,
  type DetectedAgentInfo,
} from './interactive.js';
import {
  DEFAULT_TOKEN_BUDGET,
  recordToolsListBaselines,
  runDoctor,
  type DoctorEntryReport,
} from './doctor.js';

export { CancelledError };

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

const thisDir = dirname(fileURLToPath(import.meta.url));

function findPackageRoot(): string {
  for (const candidateDir of [resolve(thisDir, '..', '..'), resolve(thisDir, '..')]) {
    if (existsSync(join(candidateDir, 'package.json'))) return candidateDir;
  }
  return resolve(thisDir, '..', '..');
}

function readVersion(): string {
  for (const candidateDir of [resolve(thisDir, '..', '..'), resolve(thisDir, '..')]) {
    try {
      const parsed = JSON.parse(readFileSync(join(candidateDir, 'package.json'), 'utf8')) as {
        version?: unknown;
      };
      if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
    } catch {
      // try next candidate
    }
  }
  return '0.1.0';
}

interface SharedOpts {
  dryRun?: boolean;
  yes?: boolean;
  scope?: string;
  agents?: string;
  skills?: string;
  mcp?: string;
  preset?: string;
  home?: string;
  projectRoot?: string;
  color?: boolean;
  installedOnly?: boolean;
  live?: boolean;
  timeout?: string;
  tokenBudget?: string;
  record?: boolean;
}

function addSharedOptions(cmd: Command): Command {
  return cmd
    .option('--dry-run', 'preview only; write nothing')
    .option('--yes', 'confirm writes without prompting')
    .option('--scope <value>', 'install scope: project or user')
    .option('--agents <csv>', 'comma-separated agent ids')
    .option('--skills <csv>', 'comma-separated skill ids')
    .option('--mcp <csv>', 'comma-separated MCP server ids')
    .option('--preset <ids>', 'apply one or more preset bundles (comma-separated, combinable)')
    .option('--home <dir>', 'home directory override')
    .option('--project-root <dir>', 'project root override')
    .option('--no-color', 'disable colored output');
}

function resolveHome(opts: SharedOpts): string {
  return opts.home ?? process.env['HACKKIT_HOME'] ?? homedir();
}

function resolveProjectRoot(opts: SharedOpts): string {
  return opts.projectRoot ?? process.cwd();
}

function parseCsv(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isInteractive(opts: SharedOpts): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && !opts.yes;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

function manifestDirFor(scope: Scope, homeDir: string, projectRoot: string): string {
  return scope === 'project' ? projectRoot : join(homeDir, '.hackkit');
}

async function loadManifestFromDir(dir: string): Promise<ManifestData | null> {
  const path = join(dir, MANIFEST_FILENAME);
  if (!(await fileExists(path))) return null;
  try {
    return parseManifest(await readJsonFile(path));
  } catch {
    return null;
  }
}

async function loadLockFromDir(dir: string): Promise<LockData | null> {
  const path = join(dir, LOCK_FILENAME);
  if (!(await fileExists(path))) return null;
  try {
    return parseLock(await readJsonFile(path));
  } catch {
    return null;
  }
}

async function loadManifestAndLock(
  homeDir: string,
  projectRoot: string,
): Promise<{ manifest: ManifestData | null; lock: LockData | null; dir: string | null }> {
  const projectManifest = await loadManifestFromDir(projectRoot);
  if (projectManifest) {
    return { manifest: projectManifest, lock: await loadLockFromDir(projectRoot), dir: projectRoot };
  }
  const userDir = join(homeDir, '.hackkit');
  const userManifest = await loadManifestFromDir(userDir);
  if (userManifest) {
    return { manifest: userManifest, lock: await loadLockFromDir(userDir), dir: userDir };
  }
  return { manifest: null, lock: null, dir: null };
}

interface CollectedInstalled {
  skills: Set<string>;
  mcpServers: Set<string>;
  agents: Set<string>;
}

async function collectInstalled(
  homeDir: string,
  projectRoot: string,
  agentsHint: string[],
): Promise<CollectedInstalled> {
  const skills = new Set<string>();
  const mcpServers = new Set<string>();
  const agents = new Set<string>(agentsHint);
  const { manifest } = await loadManifestAndLock(homeDir, projectRoot);
  if (manifest) {
    for (const s of manifest.skills) skills.add(s);
    for (const m of manifest.mcpServers) mcpServers.add(m);
    for (const a of manifest.agents) agents.add(a);
  }
  let state: ManagedState | null = null;
  try {
    state = await loadState(homeDir);
  } catch {
    state = null;
  }
  if (state) {
    for (const [agentId, entries] of Object.entries(state.installs)) {
      agents.add(agentId);
      for (const [entryId, meta] of Object.entries(entries)) {
        if (meta.contentHashes && Object.keys(meta.contentHashes).length > 0) skills.add(entryId);
        else if (CATALOG.mcpServers.some((m) => m.id === entryId)) mcpServers.add(entryId);
        else skills.add(entryId);
      }
    }
  }
  const adaptersToRead = agents.size > 0 ? [...agents] : [...AGENT_IDS];
  for (const scope of ['project', 'user'] as Scope[]) {
    for (const agentId of adaptersToRead) {
      const adapter = getAdapter(agentId);
      if (!adapter) continue;
      const ctx: InstallContext = { homeDir, projectRoot, scope };
      try {
        const installed = await adapter.readInstalled(ctx);
        for (const s of installed.skills) skills.add(s);
        for (const m of installed.mcpServers) mcpServers.add(m);
      } catch {
        // unreadable adapter state: keep what we have
      }
    }
  }
  return { skills, mcpServers, agents };
}

interface Selection {
  scope: Scope;
  agents: string[];
  skillIds: string[];
  mcpIds: string[];
  /** Selected preset ids, in selection order (may combine a hackathon and a stack preset). */
  presets?: string[];
}

function validateAgentsUnknown(agentIds: string[]): void {
  const unknown = agentIds.filter((id) => !getAdapter(id));
  if (unknown.length > 0) {
    throw new CliError(
      `Unknown agent id(s): ${unknown.join(', ')}. Valid agents: ${AGENT_IDS.join(', ')}.`,
      2,
    );
  }
}

function validateCatalogIds(kind: 'skill' | 'mcp', ids: string[]): void {
  const valid = kind === 'skill' ? CATALOG.skills.map((s) => s.id) : CATALOG.mcpServers.map((m) => m.id);
  const validSet = new Set(valid);
  const unknown = ids.filter((id) => !validSet.has(id));
  if (unknown.length > 0) {
    throw new CliError(
      `Unknown ${kind} id(s): ${unknown.join(', ')}. Valid ${kind} ids: ${valid.join(', ')}.`,
      2,
    );
  }
}

async function detectAgentsInfo(ctx: InstallContext): Promise<DetectedAgentInfo[]> {
  const infos: DetectedAgentInfo[] = [];
  for (const adapter of ADAPTERS) {
    try {
      const d = await adapter.detect(ctx);
      infos.push({ id: adapter.id, displayName: adapter.displayName, detected: d.detected, detail: d.detail });
    } catch (err) {
      infos.push({
        id: adapter.id,
        displayName: adapter.displayName,
        detected: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return infos;
}

function dedupeSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function backupDirFor(homeDir: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return join(homeDir, '.hackkit', 'backups', ts);
}

function splitPlan(plan: Plan): { apply: Plan; warnings: string[] } {
  const warnings: string[] = [...plan.warnings];
  const byPath = new Map<string, Extract<PlanAction, { type: 'write-file' }>>();
  const actions: PlanAction[] = [];
  for (const action of plan.actions) {
    if (action.type === 'warn') {
      warnings.push(action.message);
    } else if (action.type === 'write-file') {
      // Several adapters may target the SAME shared file (e.g. many agents
      // read `.agents/skills/<id>/SKILL.md`). Keep ONE action per path: the
      // latest content wins (it was planned against the earlier pending
      // content), but the FIRST action's baseHash is kept because that is the
      // hash of the actual on-disk file the plan was validated against.
      const prior = byPath.get(action.path);
      byPath.set(action.path, { ...action, baseHash: prior ? prior.baseHash : action.baseHash });
    } else {
      actions.push(action);
    }
  }
  return { apply: { actions: [...actions, ...byPath.values()], warnings: [] }, warnings };
}

function printPlan(plan: Plan, sel: Selection, homeDir: string, projectRoot: string): void {
  const out: string[] = [];
  out.push(bold(`Plan — scope: ${sel.scope}, agents: ${sel.agents.join(', ') || '(none)'}`));
  if (sel.presets && sel.presets.length > 0) {
    out.push(`Presets: ${sel.presets.join(', ')}`);
  }
  const writes = plan.actions.filter((a) => a.type === 'write-file');
  const deletes = plan.actions.filter((a) => a.type === 'delete-dir' || a.type === 'delete-file');
  const commands = plan.actions.filter((a) => a.type === 'run-command');
  const warns = plan.actions.filter((a) => a.type === 'warn');

  if (writes.length > 0) {
    out.push('Files to write:');
    for (const a of writes) {
      if (a.type === 'write-file') out.push(`  ${a.path} — ${a.description}`);
    }
  }
  if (deletes.length > 0) {
    out.push('Directories/files to delete:');
    for (const a of deletes) {
      if (a.type === 'delete-dir' || a.type === 'delete-file') out.push(`  ${a.path} — ${a.description}`);
    }
  }
  if (commands.length > 0) {
    out.push('Commands to run:');
    for (const a of commands) {
      if (a.type === 'run-command') out.push(`  ${a.command} ${a.args.join(' ')} — ${a.description}`);
    }
  }
  const allWarnings = [...plan.warnings, ...warns.map((w) => (w.type === 'warn' ? w.message : ''))];
  if (allWarnings.length > 0) {
    out.push('Warnings:');
    for (const w of allWarnings) out.push(`  ${yellow('warning:')} ${w}`);
  }

  const mcpById = new Map(CATALOG.mcpServers.map((m) => [m.id, m]));
  const authLines = sel.mcpIds
    .map((id) => mcpById.get(id))
    .filter((m) => m !== undefined && m.auth.method !== 'none');
  if (authLines.length > 0) {
    out.push('Authentication (read this — configuring does not complete authentication):');
    for (const m of authLines) {
      if (!m) continue;
      const envPart =
        m.auth.envVarNames.length > 0 ? ` Env var names: ${m.auth.envVarNames.join(', ')}.` : '';
      out.push(`  ${m.id}: ${m.auth.guidance}${envPart}`);
    }
    out.push('  Configuring does not complete authentication.');
  }

  printOk(redactSecrets(out.join('\n')));
  void homeDir;
  void projectRoot;
}

async function enforceConsent(
  opts: SharedOpts,
  interactive: boolean,
): Promise<{ dryRun: boolean }> {
  if (opts.dryRun) {
    printOk('Dry run: no files were written.');
    return { dryRun: true };
  }
  if (interactive) {
    const ok = await askConfirm('Apply these changes?');
    if (!ok) throw new CancelledError();
    return { dryRun: false };
  }
  if (!opts.yes) {
    throw new CliError('Non-interactive mode: --yes is required for noninteractive writes.', 2);
  }
  return { dryRun: false };
}

/**
 * Validate the fetched files of one catalog skill. Local skills are strict
 * (the frontmatter name must match the directory). GitHub skills are upstream
 * code we do not own: a name/directory mismatch is returned as a warning, while
 * every other frontmatter error still throws. Returns warnings to display.
 */
export function checkFetchedSkillFiles(
  entry: { id: string; upstream: { kind: 'github' | 'local'; path: string } },
  files: Array<{ relativePath: string; content: string }>,
): string[] {
  const expectedName = entry.upstream.path.split('/').filter(Boolean).pop();
  if (entry.upstream.kind === 'local') {
    validateSkillFiles(files, { expectedName });
    return [];
  }
  const skillMd = files.find((f) => f.relativePath === 'SKILL.md');
  if (!skillMd) throw new Error('Skill is missing SKILL.md at its root');
  const result = parseSkillFrontmatter(skillMd.content);
  if (!result.ok) {
    throw new Error(
      ['SKILL.md frontmatter is invalid:', ...result.errors.map((e) => `  - ${e}`)].join('\n'),
    );
  }
  const actualName = result.frontmatter?.name;
  if (expectedName !== undefined && actualName !== undefined && actualName !== expectedName) {
    return [
      `${entry.id}: upstream SKILL.md name ${JSON.stringify(actualName)} does not match its directory ${JSON.stringify(expectedName)}; installing anyway.`,
    ];
  }
  return [];
}

async function fetchSkillFiles(entryId: string): Promise<Array<{ relativePath: string; content: string }>> {
  const entry = CATALOG.skills.find((s) => s.id === entryId)!;
  const files =
    entry.upstream.kind === 'github'
      ? await fetchGitHubSkillFiles(entry, fetch)
      : await fetchLocalSkillFiles(entry, findPackageRoot());
  for (const warning of checkFetchedSkillFiles(entry, files)) printWarn(warning);
  return files;
}

interface BuildOutcome {
  plan: Plan;
  fetchedSkills: Map<string, Array<{ relativePath: string; content: string }>>;
}

async function buildInstallPlan(sel: Selection, ctxs: Map<string, InstallContext>): Promise<BuildOutcome> {
  const actions: PlanAction[] = [];
  const warnings: string[] = [];
  const overlay = new Map<string, string>();
  const pendingWrites = new Map<string, Extract<PlanAction, { type: 'write-file' }>>();
  const fetchedSkills = new Map<string, Array<{ relativePath: string; content: string }>>();

  for (const skillId of sel.skillIds) {
    const entry = CATALOG.skills.find((s) => s.id === skillId)!;
    const files = await fetchSkillFiles(skillId);
    fetchedSkills.set(skillId, files);
    for (const [, ctx] of ctxs) {
      const adapter = getAdapter(ctxsKey(ctxs, ctx));
      void adapter;
    }
    for (const [agentId, ctx] of ctxs) {
      const adapter = getAdapter(agentId)!;
      actions.push(...adapter.planSkillInstall(ctx, entry, files));
    }
  }
  for (const mcpId of sel.mcpIds) {
    const entry = CATALOG.mcpServers.find((m) => m.id === mcpId)!;
    for (const [agentId, ctx] of ctxs) {
      const adapter = getAdapter(agentId)!;
      // Sequential planning against an overlay: several MCP entries target
      // the same config file, and each adapter reads the on-disk content.
      // Without the overlay the second entry would plan against the stale
      // file (clobbering the first entry and failing applyPlan's base-hash
      // check). The overlay accumulates pending writes; superseded writes
      // for a path are dropped, keeping the ORIGINAL on-disk baseHash from
      // the first plan for that path so concurrent-edit detection in
      // applyPlan still guards against changes made since planning.
      const planned = adapter.planMcpInstall(ctx, entry, overlay);
      for (const action of planned) {
        if (action.type === 'write-file') {
          const prior = pendingWrites.get(action.path);
          overlay.set(action.path, action.content);
          pendingWrites.set(action.path, {
            ...action,
            baseHash: prior ? prior.baseHash : action.baseHash,
          });
        } else {
          actions.push(action);
        }
      }
    }
  }
  const { apply, warnings: warnActions } = splitPlan({
    actions: [...actions, ...pendingWrites.values()],
    warnings,
  });
  void apply;
  void warnActions;
  return {
    plan: { actions: [...actions, ...pendingWrites.values()], warnings },
    fetchedSkills: fetchedSkills,
  };
}

function ctxsKey(ctxs: Map<string, InstallContext>, ctx: InstallContext): string {
  for (const [k, v] of ctxs) if (v === ctx) return k;
  return '';
}

async function writeManifestAndLock(args: {
  scope: Scope;
  homeDir: string;
  projectRoot: string;
  agents: string[];
  skillIds: string[];
  mcpIds: string[];
  presets?: string[];
  skillRevisions: Map<string, string>;
  localSkillIds: Set<string>;
}): Promise<{ manifest: ManifestData; lock: LockData }> {
  const dir = manifestDirFor(args.scope, args.homeDir, args.projectRoot);
  const existingManifest = await loadManifestFromDir(dir);
  const existingLock = await loadLockFromDir(dir);
  const now = new Date().toISOString();

  const nextPresets =
    args.presets !== undefined
      ? [...new Set([...(existingManifest?.presets ?? []), ...args.presets])]
      : existingManifest?.presets;

  const manifest: ManifestData = {
    schemaVersion: 1,
    scope: args.scope,
    agents: dedupeSorted([...new Set([...(existingManifest?.agents ?? []), ...args.agents])]),
    skills: dedupeSorted([...new Set([...(existingManifest?.skills ?? []), ...args.skillIds])]),
    mcpServers: dedupeSorted([...new Set([...(existingManifest?.mcpServers ?? []), ...args.mcpIds])]),
    // Legacy single `preset` is still read but no longer written; `presets` is.
    ...(nextPresets && nextPresets.length > 0 ? { presets: nextPresets } : {}),
    createdAt: existingManifest?.createdAt ?? now,
  };

  const entries: Record<string, { kind: 'skill' | 'mcp'; revision?: string; local?: boolean }> = {
    ...(existingLock?.entries ?? {}),
  };
  for (const skillId of args.skillIds) {
    const revision = args.skillRevisions.get(skillId);
    entries[skillId] = args.localSkillIds.has(skillId)
      ? { kind: 'skill', local: true }
      : revision
        ? { kind: 'skill', revision }
        : { kind: 'skill' };
  }
  for (const mcpId of args.mcpIds) {
    entries[mcpId] = { kind: 'mcp' };
  }
  const lock: LockData = { schemaVersion: 1, entries, installedAt: now };

  await atomicWrite(join(dir, MANIFEST_FILENAME), serializeManifest(manifest));
  await atomicWrite(join(dir, LOCK_FILENAME), serializeLock(lock));
  return { manifest, lock };
}

async function updateStateAfterInstall(args: {
  homeDir: string;
  agents: string[];
  skillIds: string[];
  mcpIds: string[];
  fetchedSkills: Map<string, Array<{ relativePath: string; content: string }>>;
  skillRevisions: Map<string, string>;
}): Promise<void> {
  const state = await loadState(args.homeDir);
  const now = new Date().toISOString();
  for (const agentId of args.agents) {
    if (!state.installs[agentId]) state.installs[agentId] = {};
    for (const skillId of args.skillIds) {
      const files = args.fetchedSkills.get(skillId) ?? [];
      const contentHashes: Record<string, string> = {};
      for (const f of files) contentHashes[f.relativePath] = sha256Text(f.content);
      const revision = args.skillRevisions.get(skillId);
      state.installs[agentId]![skillId] = {
        installedAt: now,
        ...(revision ? { revision } : {}),
        contentHashes,
      };
    }
    for (const mcpId of args.mcpIds) {
      state.installs[agentId]![mcpId] = { installedAt: now };
    }
  }
  await saveState(args.homeDir, state);
}

async function resolveInstallSelection(
  opts: SharedOpts,
  mode: 'init' | 'add',
): Promise<Selection> {
  const homeDir = resolveHome(opts);
  const projectRoot = resolveProjectRoot(opts);
  const interactive = isInteractive(opts);

  // --preset accepts CSV: presets combine (e.g. hackathon-core,full-stack-web)
  // and their skill/MCP lists are unioned, deduped and order-preserving.
  let presetIds: string[] | undefined =
    opts.preset !== undefined ? parseCsv(opts.preset) : undefined;
  if (presetIds !== undefined && presetIds.length === 0) presetIds = undefined;
  if (presetIds !== undefined) {
    const unknown = presetIds.filter((id) => !PRESETS[id]);
    if (unknown.length > 0) {
      throw new CliError(
        `Unknown preset(s): ${unknown.join(', ')}. Valid presets: ${Object.keys(PRESETS).join(', ')}.`,
        2,
      );
    }
  }

  let scope: Scope | undefined;
  if (opts.scope !== undefined) {
    if (opts.scope !== 'project' && opts.scope !== 'user') {
      throw new CliError(`Invalid scope "${opts.scope}". Valid scopes: project, user.`, 2);
    }
    scope = opts.scope;
  }

  let agentIds: string[] | undefined = opts.agents !== undefined ? parseCsv(opts.agents) : undefined;
  let skillIds: string[] | undefined = opts.skills !== undefined ? parseCsv(opts.skills) : undefined;
  let mcpIds: string[] | undefined = opts.mcp !== undefined ? parseCsv(opts.mcp) : undefined;

  // Preset expansion: explicit --skills/--mcp replace (not union) the preset list for that kind.
  const hasPresets = presetIds !== undefined && presetIds.length > 0;
  if (hasPresets) {
    const resolved = resolvePresetIds(presetIds!);
    presetIds = resolved.presetIds;
    if (skillIds === undefined) skillIds = resolved.skillIds;
    if (mcpIds === undefined) mcpIds = resolved.mcpIds;
  } else {
    presetIds = undefined;
  }

  let existingManifest: ManifestData | null = null;
  if (mode === 'add') {
    const loaded = await loadManifestAndLock(homeDir, projectRoot);
    existingManifest = loaded.manifest;
    if (existingManifest) {
      if (scope === undefined) scope = existingManifest.scope;
      if (agentIds === undefined) agentIds = [...existingManifest.agents];
      if (skillIds === undefined && opts.skills === undefined && !hasPresets) {
        skillIds = [...existingManifest.skills];
      }
      if (mcpIds === undefined && opts.mcp === undefined && !hasPresets) {
        mcpIds = [...existingManifest.mcpServers];
      }
    }
  }
  if (mode === 'add' && !existingManifest) {
    try {
      const state = await loadState(homeDir);
      const skillSet = new Set<string>();
      const mcpSet = new Set<string>();
      const agentsFromState = Object.keys(state.installs);
      for (const entries of Object.values(state.installs)) {
        for (const [entryId, meta] of Object.entries(entries)) {
          if (meta.contentHashes && Object.keys(meta.contentHashes).length > 0) skillSet.add(entryId);
          else if (CATALOG.mcpServers.some((m) => m.id === entryId)) mcpSet.add(entryId);
          else skillSet.add(entryId);
        }
      }
      if (agentIds === undefined && agentsFromState.length > 0) agentIds = agentsFromState;
      if (skillIds === undefined && opts.skills === undefined && !hasPresets) skillIds = [...skillSet];
      if (mcpIds === undefined && opts.mcp === undefined && !hasPresets) mcpIds = [...mcpSet];
    } catch {
      // no state: fall through to flags/prompts
    }
  }

  const ctxProbe: InstallContext = { homeDir, projectRoot, scope: scope ?? 'project' };

  if (interactive) {
    if (scope === undefined) scope = await askScope();
    if (agentIds === undefined) {
      const detected = await detectAgentsInfo({ ...ctxProbe, scope });
      agentIds = await askAgents(detected);
    }
    const installed = await collectInstalled(homeDir, projectRoot, agentIds ?? []);
    // Presets are suggestions: pick them first, then seed (never lock) the
    // skill/MCP checkboxes from their union so the user can still uncheck items.
    if (opts.preset === undefined && mode === 'init') {
      presetIds = await askPresets(Object.values(PRESETS));
    }
    if (presetIds !== undefined && presetIds.length > 0) {
      const resolved = resolvePresetIds(presetIds);
      presetIds = resolved.presetIds;
      if (opts.skills === undefined) skillIds = resolved.skillIds;
      if (opts.mcp === undefined) mcpIds = resolved.mcpIds;
    }
    const presetSeedSkills = new Set(skillIds ?? []);
    const presetSeedMcp = new Set(mcpIds ?? []);
    if (opts.skills === undefined && mode === 'init') {
      skillIds = await askSkills(CATALOG.skills, presetSeedSkills);
    } else if (opts.skills === undefined && mode === 'add') {
      const seed = new Set<string>([...(skillIds ?? []), ...installed.skills]);
      skillIds = await askSkills(CATALOG.skills, seed);
    }
    if (opts.mcp === undefined && mode === 'init') {
      mcpIds = await askMcpServers(CATALOG.mcpServers, presetSeedMcp);
    } else if (opts.mcp === undefined && mode === 'add') {
      const seed = new Set<string>([...(mcpIds ?? []), ...installed.mcpServers]);
      mcpIds = await askMcpServers(CATALOG.mcpServers, seed);
    }
  } else {
    if (scope === undefined) {
      if (opts.yes) {
        scope = 'project';
        printWarn('no --scope given; defaulting to project scope because --yes is set');
      } else {
        throw new CliError('Non-interactive mode: --scope is required (project or user).', 2);
      }
    }
    if (agentIds === undefined) {
      throw new CliError('Non-interactive mode: --agents is required (comma-separated agent ids).', 2);
    }
  }

  if (!interactive) {
    const hasSelectionSource = opts.skills !== undefined || opts.mcp !== undefined || opts.preset !== undefined;
    if (mode === 'init' && !hasSelectionSource) {
      throw new CliError(
        'Non-interactive mode: pass --skills, --mcp, or --preset to select what to install.',
        2,
      );
    }
    if (mode === 'add' && !hasSelectionSource && !existingManifest && (skillIds === undefined || mcpIds === undefined)) {
      throw new CliError(
        'Non-interactive mode: pass --skills, --mcp, or --preset (no existing manifest to reuse).',
        2,
      );
    }
  }

  const finalAgents = agentIds ?? [];
  const finalSkills = skillIds ?? [];
  const finalMcp = mcpIds ?? [];

  validateAgentsUnknown(finalAgents);
  if (finalAgents.length === 0) {
    throw new CliError(`No agents selected. Valid agents: ${AGENT_IDS.join(', ')}.`, 2);
  }
  validateCatalogIds('skill', finalSkills);
  validateCatalogIds('mcp', finalMcp);

  const conflicts = findMcpConflicts(finalMcp);
  for (const c of conflicts) {
    printWarn(c.reason);
    const index = finalMcp.indexOf(c.dropped);
    if (index !== -1) finalMcp.splice(index, 1);
  }

  const roadmap = finalMcp.filter((id) => {
    const e = CATALOG.mcpServers.find((m) => m.id === id);
    return e?.install.kind === 'roadmap';
  });
  if (roadmap.length > 0) {
    const e = CATALOG.mcpServers.find((m) => m.id === roadmap[0])!;
    const reason = e.install.kind === 'roadmap' ? e.install.reason : '';
    throw new CliError(
      `MCP server(s) not installable yet: ${roadmap.join(', ')} (${reason}). Remove them from the selection.`,
      2,
    );
  }

  return { scope: scope!, agents: finalAgents, skillIds: finalSkills, mcpIds: finalMcp, presets: presetIds };
}

async function runInstall(opts: SharedOpts, mode: 'init' | 'add'): Promise<void> {
  const homeDir = resolveHome(opts);
  const projectRoot = resolveProjectRoot(opts);
  const interactive = isInteractive(opts);
  const sel = await resolveInstallSelection(opts, mode);

  const ctxs = new Map<string, InstallContext>();
  for (const agentId of sel.agents) {
    ctxs.set(agentId, { homeDir, projectRoot, scope: sel.scope });
  }

  const { plan, fetchedSkills } = await buildInstallPlan(sel, ctxs);
  const { apply } = splitPlan(plan);

  printPlan(plan, sel, homeDir, projectRoot);

  const consent = await enforceConsent(opts, interactive);
  if (consent.dryRun) return;

  const backupDir = backupDirFor(homeDir);
  await mkdir(homeDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await applyPlan(apply, { backupDir });
  await mkdir(backupDir, { recursive: true });

  const skillRevisions = new Map<string, string>();
  const localSkillIds = new Set<string>();
  for (const skillId of sel.skillIds) {
    const entry = CATALOG.skills.find((s) => s.id === skillId)!;
    if (entry.upstream.kind === 'github') skillRevisions.set(skillId, entry.upstream.revision);
    else localSkillIds.add(skillId);
  }

  await writeManifestAndLock({
    scope: sel.scope,
    homeDir,
    projectRoot,
    agents: sel.agents,
    skillIds: sel.skillIds,
    mcpIds: sel.mcpIds,
    presets: sel.presets,
    skillRevisions,
    localSkillIds,
  });
  await updateStateAfterInstall({
    homeDir,
    agents: sel.agents,
    skillIds: sel.skillIds,
    mcpIds: sel.mcpIds,
    fetchedSkills,
    skillRevisions,
  });

  printOk(green(`Installed ${sel.skillIds.length} skill(s) and ${sel.mcpIds.length} MCP server(s) for ${sel.agents.join(', ')}.`));
  printOk(`Backups: ${backupDir}`);
  printOk('Next steps:');
  printOk('  - Run `hackkit doctor` to verify configuration.');
  const mcpById = new Map(CATALOG.mcpServers.map((m) => [m.id, m]));
  for (const mcpId of sel.mcpIds) {
    const m = mcpById.get(mcpId);
    if (m && m.auth.method !== 'none') {
      printOk(`  - ${m.id}: ${m.auth.guidance} Configuring does not complete authentication.`);
    }
  }
}

async function runList(opts: SharedOpts): Promise<void> {
  const homeDir = resolveHome(opts);
  const projectRoot = resolveProjectRoot(opts);
  const installed = await collectInstalled(homeDir, projectRoot, []);
  const installedOnly = Boolean(opts.installedOnly);

  const skillLines: string[] = [];
  for (const s of CATALOG.skills) {
    const isInstalled = installed.skills.has(s.id);
    if (installedOnly && !isInstalled) continue;
    const license = s.licenseVerified && s.license ? s.license : 'license unverified';
    skillLines.push(
      `${s.id} ${s.name} — ${s.author} — ${license}${isInstalled ? ' [installed]' : ''}`,
    );
  }
  const mcpLines: string[] = [];
  for (const m of CATALOG.mcpServers) {
    const isInstalled = installed.mcpServers.has(m.id);
    if (installedOnly && !isInstalled) continue;
    const target =
      m.install.kind === 'remote'
        ? m.install.url
        : m.install.kind === 'stdio'
          ? m.install.packageName
          : 'roadmap';
    const roadmap = m.install.kind === 'roadmap';
    mcpLines.push(
      `${m.id} ${m.name} — ${m.author} — ${m.install.kind}: ${target} — auth: ${m.auth.method}${roadmap ? ' — ROADMAP (not installable)' : ''}${isInstalled ? ' [installed]' : ''}`,
    );
  }
  if (skillLines.length > 0) {
    printOk('Skills:');
    for (const line of skillLines) printOk(`  ${line}`);
  }
  if (mcpLines.length > 0) {
    printOk('MCP servers:');
    for (const line of mcpLines) printOk(`  ${line}`);
  }
  if (skillLines.length === 0 && mcpLines.length === 0) {
    printOk('Nothing installed.');
  }
}

/**
 * Summarize doctor's tool-token estimates against a budget.
 *
 * Per-server estimates are per agent; the budget applies to one selection, so
 * only the first agent's figures are summed (they repeat per agent).
 * `info` is the ESTIMATE line (chars/4, not a tokenizer measurement), and
 * `warn` is set only when the total exceeds the budget, listing servers by
 * descending estimate. Both are undefined when there is nothing to report.
 */
export function summarizeToolBudget(
  reports: DoctorEntryReport[],
  tokenBudget: number,
): { info?: string; warn?: string } {
  const firstAgent = reports[0]?.agentId;
  const estimates = reports
    .filter((r) => r.agentId === firstAgent && r.tokenEstimate)
    .map((r) => r.tokenEstimate!.tokens)
    .sort((a, b) => b - a);
  if (estimates.length === 0) return {};
  const total = estimates.reduce((sum, n) => sum + n, 0);
  const info = `Estimated tool tokens for this selection: ~${total} (ESTIMATE: chars/4 across ${estimates.length} server(s); not a tokenizer measurement)`;
  if (total <= tokenBudget) return { info };
  const perServer = reports
    .filter((r) => r.agentId === firstAgent && r.tokenEstimate)
    .sort((a, b) => b.tokenEstimate!.tokens - a.tokenEstimate!.tokens)
    .map((r) => `${r.entryId} (~${r.tokenEstimate!.tokens})`);
  const warn = `Estimated tool tokens ~${total} exceed the budget ${tokenBudget}. Largest: ${perServer.join(', ')}. Drop the largest server or raise --token-budget.`;
  return { info, warn };
}

async function runDoctorCommand(opts: SharedOpts): Promise<void> {
  const homeDir = resolveHome(opts);
  const projectRoot = resolveProjectRoot(opts);

  let scope: Scope = 'project';
  if (opts.scope !== undefined) {
    if (opts.scope !== 'project' && opts.scope !== 'user') {
      throw new CliError(`Invalid scope "${opts.scope}". Valid scopes: project, user.`, 2);
    }
    scope = opts.scope;
  }

  let agents: string[];
  let skillIds: string[];
  let mcpIds: string[];
  const loaded = await loadManifestAndLock(homeDir, projectRoot);
  if (opts.agents !== undefined || opts.skills !== undefined || opts.mcp !== undefined) {
    agents = opts.agents !== undefined ? parseCsv(opts.agents) : [...AGENT_IDS];
    skillIds = opts.skills !== undefined ? parseCsv(opts.skills) : CATALOG.skills.map((s) => s.id);
    mcpIds = opts.mcp !== undefined ? parseCsv(opts.mcp) : CATALOG.mcpServers.map((m) => m.id);
  } else {
    const { manifest } = loaded;
    if (manifest) {
      agents = manifest.agents.length > 0 ? [...manifest.agents] : [...AGENT_IDS];
      skillIds = [...manifest.skills];
      mcpIds = [...manifest.mcpServers];
      if (opts.scope === undefined) scope = manifest.scope;
    } else {
      agents = [...AGENT_IDS];
      skillIds = CATALOG.skills.map((s) => s.id);
      mcpIds = CATALOG.mcpServers.map((m) => m.id);
    }
  }

  validateAgentsUnknown(agents);
  validateCatalogIds('skill', skillIds);
  validateCatalogIds('mcp', mcpIds);

  let timeoutMs: number | undefined;
  if (opts.timeout !== undefined) {
    const parsed = Number.parseInt(opts.timeout, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new CliError(`Invalid --timeout "${opts.timeout}". Expected a positive integer (ms).`, 2);
    }
    timeoutMs = parsed;
  }

  let tokenBudget = DEFAULT_TOKEN_BUDGET;
  if (opts.tokenBudget !== undefined) {
    const parsed = Number.parseInt(opts.tokenBudget, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new CliError(`Invalid --token-budget "${opts.tokenBudget}". Expected a positive integer.`, 2);
    }
    tokenBudget = parsed;
  }
  if (opts.record && !opts.live) {
    throw new CliError('--record requires --live (a baseline is only written from a real tools/list).', 2);
  }

  // Machine-local state feeds L5 drift; an unreadable/corrupt state file is
  // reported as no baseline rather than aborting doctor.
  let state: ManagedState | null = null;
  try {
    state = await loadState(homeDir);
  } catch {
    state = null;
  }

  const lockDir = manifestDirFor(scope, homeDir, projectRoot);
  const reports = await runDoctor({
    homeDir,
    projectRoot,
    scope,
    agents,
    skillIds,
    mcpIds,
    live: Boolean(opts.live),
    timeoutMs,
    lockEntries: loaded.lock?.entries ?? {},
    state,
  });

  if (opts.record) {
    const { recorded, skipped } = await recordToolsListBaselines(join(lockDir, LOCK_FILENAME), reports);
    if (recorded.length > 0) printOk(`Recorded tools/list baseline for: ${recorded.join(', ')}`);
    if (recorded.length === 0 && skipped.length === 0) {
      printWarn('Nothing recorded: no live tools/list succeeded (run with --live and check L6 first).');
    }
    if (skipped.length > 0) {
      printWarn(`Skipped (not in hackkit.lock.json or lock unreadable): ${skipped.join(', ')}`);
    }
  }

  let anyFail = false;
  const byAgent = new Map<string, typeof reports>();
  for (const r of reports) {
    const list = byAgent.get(r.agentId) ?? [];
    list.push(r);
    byAgent.set(r.agentId, list);
  }
  const adapterName = (id: string) => getAdapter(id)?.displayName ?? id;

  for (const [agentId, list] of byAgent) {
    printOk(bold(`[${agentId}] ${adapterName(agentId)}`));
    for (const r of list) {
      if (r.level1ConfigExists === false || r.level2Valid === false || r.level3RuntimeOk === false) {
        anyFail = true;
      }
      printOk(`  ${r.entryId} (${r.kind})`);
      printOk(`    L1 config exists: ${r.level1ConfigExists ? 'yes' : 'no'}`);
      printOk(
        `    L2 valid: ${r.level2Valid === null ? 'n/a' : r.level2Valid ? 'yes' : 'no'}`,
      );
      printOk(`    L3 runtime: ${r.level3Detail}`);
      printOk(`    L4 auth: ${r.level4Auth}`);
      printOk(`    L5 drift: ${r.level5Drift ?? 'n/a'}`);
      if (r.kind === 'mcp') {
        printOk(
          opts.live
            ? `    L6 handshake: ${r.level6Handshake ?? 'skipped'}`
            : '    L6 handshake: not run (requires --live)',
        );
      } else {
        printOk('    L6 handshake: n/a (skills are not MCP servers)');
      }
      printOk(`    config generated by hackkit: ${r.configGenerated === true ? 'yes' : 'no'}`);
      printOk('    safe probe: not performed (read-only; tools are never invoked)');
      if (r.tokenEstimate) {
        printOk(
          `    tools: ${r.tokenEstimate.toolCount} declared, ~${r.tokenEstimate.tokens} tokens (ESTIMATE: ${r.tokenEstimate.chars} chars / 4; not a tokenizer measurement)`,
        );
      }
      const staticallyOk =
        r.level1ConfigExists && r.level2Valid !== false && r.level3RuntimeOk !== false;
      if (staticallyOk) {
        if (r.kind === 'mcp' && r.level4Auth === 'action-required') {
          printOk('    configured and statically valid; authentication pending (action required)');
        } else if (r.kind === 'mcp' && r.level4Auth === 'not-required') {
          printOk('    configured and statically valid');
        } else {
          printOk('    configured and statically valid');
        }
      }
      for (const d of r.detail) printOk(`    - ${d}`);
    }
  }

  if (reports.length === 0) {
    printOk('No entries to check.');
  }

  const budget = summarizeToolBudget(reports, tokenBudget);
  if (budget.info !== undefined) {
    printOk(budget.info);
    if (budget.warn !== undefined) printWarn(budget.warn);
  } else if (opts.live) {
    printOk('Estimated tool tokens: unavailable (no tools/list succeeded).');
  }

  process.exitCode = anyFail ? 1 : 0;
}

async function runUpdate(opts: SharedOpts): Promise<void> {
  const homeDir = resolveHome(opts);
  const projectRoot = resolveProjectRoot(opts);
  const interactive = isInteractive(opts);

  const { manifest, lock } = await loadManifestAndLock(homeDir, projectRoot);
  if (!manifest || !lock) {
    throw new CliError('no manifest found; run hackkit init', 2);
  }

  const scope = manifest.scope;
  const agents = manifest.agents.length > 0 ? [...manifest.agents] : [...AGENT_IDS];

  const skillById = new Map(CATALOG.skills.map((s) => [s.id, s]));
  const mcpById = new Map(CATALOG.mcpServers.map((m) => [m.id, m]));

  const updates: Array<{ skillId: string; entry: (typeof CATALOG.skills)[number]; newRevision: string }> = [];
  for (const [entryId, lockEntry] of Object.entries(lock.entries)) {
    if (lockEntry.kind !== 'skill' || !lockEntry.revision) continue;
    const entry = skillById.get(entryId);
    if (!entry || entry.upstream.kind !== 'github') continue;
    if (lockEntry.revision !== entry.upstream.revision) {
      updates.push({ skillId: entryId, entry, newRevision: entry.upstream.revision });
    }
  }

  const stdioWarnings: string[] = [];
  for (const entryId of Object.keys(lock.entries)) {
    const lockEntry = lock.entries[entryId]!;
    if (lockEntry.kind !== 'mcp') continue;
    const m = mcpById.get(entryId);
    if (m?.install.kind === 'stdio' && m.install.args.some((arg) => /@latest$/.test(arg))) {
      stdioWarnings.push(
        `${m.id}: "@latest packages are not pinned; updates are unpinned (see roadmap)"`,
      );
    }
  }

  if (updates.length === 0) {
    printOk(redactSecrets('Already up to date.'));
    for (const w of stdioWarnings) printWarn(redactSecrets(w));
    return;
  }

  const ctxs = new Map<string, InstallContext>();
  for (const agentId of agents) ctxs.set(agentId, { homeDir, projectRoot, scope });

  const actions: PlanAction[] = [];
  const fetched = new Map<string, Array<{ relativePath: string; content: string }>>();
  for (const u of updates) {
    const files = await fetchSkillFiles(u.skillId);
    fetched.set(u.skillId, files);
    for (const [agentId, ctx] of ctxs) {
      actions.push(...getAdapter(agentId)!.planSkillInstall(ctx, u.entry, files));
    }
  }
  const plan: Plan = { actions, warnings: [...stdioWarnings] };
  const { apply } = splitPlan(plan);

  const sel: Selection = {
    scope,
    agents,
    skillIds: updates.map((u) => u.skillId),
    mcpIds: [],
  };
  printPlan(plan, sel, homeDir, projectRoot);

  const consent = await enforceConsent(opts, interactive);
  if (consent.dryRun) return;

  const backupDir = backupDirFor(homeDir);
  await applyPlan(apply, { backupDir });
  await mkdir(backupDir, { recursive: true });

  // Update lock revisions + state revisions.
  const dir = manifestDirFor(scope, homeDir, projectRoot);
  const now = new Date().toISOString();
  const nextLock: LockData = {
    schemaVersion: 1,
    entries: { ...lock.entries },
    installedAt: now,
  };
  for (const u of updates) {
    nextLock.entries[u.skillId] = { kind: 'skill', revision: u.newRevision };
  }
  await atomicWrite(join(dir, LOCK_FILENAME), serializeLock(nextLock));

  const state = await loadState(homeDir);
  for (const agentId of agents) {
    if (!state.installs[agentId]) state.installs[agentId] = {};
    for (const u of updates) {
      const files = fetched.get(u.skillId) ?? [];
      const contentHashes: Record<string, string> = {};
      for (const f of files) contentHashes[f.relativePath] = sha256Text(f.content);
      const prev = state.installs[agentId]![u.skillId];
      state.installs[agentId]![u.skillId] = {
        installedAt: prev?.installedAt ?? now,
        revision: u.newRevision,
        contentHashes,
      };
    }
  }
  await saveState(homeDir, state);

  printOk(redactSecrets(`Updated ${updates.length} skill(s). Backups: ${backupDir}`));
  printOk('Next steps: run `hackkit doctor` to verify configuration.');
}

async function runRemove(opts: SharedOpts): Promise<void> {
  const homeDir = resolveHome(opts);
  const projectRoot = resolveProjectRoot(opts);
  const interactive = isInteractive(opts);

  const { manifest } = await loadManifestAndLock(homeDir, projectRoot);

  let scope: Scope = manifest?.scope ?? 'project';
  if (opts.scope !== undefined) {
    if (opts.scope !== 'project' && opts.scope !== 'user') {
      throw new CliError(`Invalid scope "${opts.scope}". Valid scopes: project, user.`, 2);
    }
    scope = opts.scope;
  }

  let agents: string[] = opts.agents !== undefined ? parseCsv(opts.agents) : manifest ? [...manifest.agents] : [];
  if (agents.length === 0) agents = [...AGENT_IDS];

  let skillIds: string[] | undefined = opts.skills !== undefined ? parseCsv(opts.skills) : undefined;
  let mcpIds: string[] | undefined = opts.mcp !== undefined ? parseCsv(opts.mcp) : undefined;

  if (skillIds === undefined && mcpIds === undefined && interactive) {
    const installed = await collectInstalled(homeDir, projectRoot, agents);
    skillIds = await askSkills(CATALOG.skills, installed.skills);
    mcpIds = await askMcpServers(CATALOG.mcpServers, installed.mcpServers);
  }

  if ((skillIds === undefined || mcpIds === undefined) && !interactive) {
    throw new CliError(
      'Non-interactive mode: pass --skills and/or --mcp with ids to remove.',
      2,
    );
  }

  const finalSkills = skillIds ?? [];
  const finalMcp = mcpIds ?? [];

  validateAgentsUnknown(agents);
  validateCatalogIds('skill', finalSkills);
  validateCatalogIds('mcp', finalMcp);

  if (finalSkills.length === 0 && finalMcp.length === 0) {
    throw new CliError('Nothing selected to remove. Pass --skills/--mcp or pick interactively.', 2);
  }

  const ctxs = new Map<string, InstallContext>();
  for (const agentId of agents) ctxs.set(agentId, { homeDir, projectRoot, scope });

  const actions: PlanAction[] = [];
  const overlay = new Map<string, string>();
  const pendingWrites = new Map<string, Extract<PlanAction, { type: 'write-file' }>>();
  const mcpById = new Map(CATALOG.mcpServers.map((m) => [m.id, m]));
  for (const skillId of finalSkills) {
    for (const [agentId, ctx] of ctxs) {
      actions.push(...getAdapter(agentId)!.planRemoveSkill(ctx, skillId));
    }
  }
  for (const mcpId of finalMcp) {
    const entry = mcpById.get(mcpId)!;
    for (const [agentId, ctx] of ctxs) {
      // Sequential removals against an overlay, same contract as install:
      // removing two entries from one config file must plan the second
      // removal against the first removal's pending content, and the
      // surviving write keeps the original on-disk baseHash.
      const planned = getAdapter(agentId)!.planRemoveMcp(ctx, entry, overlay);
      for (const action of planned) {
        if (action.type === 'write-file') {
          const prior = pendingWrites.get(action.path);
          overlay.set(action.path, action.content);
          pendingWrites.set(action.path, {
            ...action,
            baseHash: prior ? prior.baseHash : action.baseHash,
          });
        } else {
          actions.push(action);
        }
      }
    }
  }
  const plan: Plan = { actions: [...actions, ...pendingWrites.values()], warnings: [] };
  const { apply } = splitPlan(plan);

  const sel: Selection = { scope, agents, skillIds: finalSkills, mcpIds: finalMcp };
  printPlan(plan, sel, homeDir, projectRoot);

  const consent = await enforceConsent(opts, interactive);
  if (consent.dryRun) return;

  const backupDir = backupDirFor(homeDir);
  await applyPlan(apply, { backupDir });
  await mkdir(backupDir, { recursive: true });

  // Update manifest/lock/state (delete removed entries).
  const dir = manifestDirFor(scope, homeDir, projectRoot);
  const existingManifest = await loadManifestFromDir(dir);
  const existingLock = await loadLockFromDir(dir);
  const now = new Date().toISOString();
  const remainingSkills = (existingManifest?.skills ?? []).filter((id: string) => !finalSkills.includes(id));
  const remainingMcp = (existingManifest?.mcpServers ?? []).filter((id: string) => !finalMcp.includes(id));
  const manifestNext: ManifestData = {
    schemaVersion: 1,
    scope,
    agents: existingManifest?.agents ?? agents,
    skills: remainingSkills,
    mcpServers: remainingMcp,
    ...(existingManifest?.presets && existingManifest.presets.length > 0
      ? { presets: existingManifest.presets }
      : {}),
    createdAt: existingManifest?.createdAt ?? now,
  };
  const entries: Record<string, { kind: 'skill' | 'mcp'; revision?: string; local?: boolean }> = {
    ...(existingLock?.entries ?? {}),
  };
  for (const id of [...finalSkills, ...finalMcp]) delete entries[id];
  const lockNext: LockData = { schemaVersion: 1, entries, installedAt: now };
  await atomicWrite(join(dir, MANIFEST_FILENAME), serializeManifest(manifestNext));
  await atomicWrite(join(dir, LOCK_FILENAME), serializeLock(lockNext));

  const state = await loadState(homeDir);
  for (const agentId of agents) {
    const agentState = state.installs[agentId];
    if (!agentState) continue;
    for (const id of finalSkills) delete agentState[id];
    for (const id of finalMcp) delete agentState[id];
  }
  await saveState(homeDir, state);

  printOk(redactSecrets(`Removed ${finalSkills.length} skill(s) and ${finalMcp.length} MCP server(s). Backups: ${backupDir}`));
}

function parseTimeoutValue(value: string): string {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0 || String(n) !== value.trim()) {
    throw new InvalidOptionArgumentError(`Invalid timeout "${value}". Expected a positive integer (ms).`);
  }
  return value;
}

/**
 * Shared options exist on the program AND on every subcommand, so users may
 * put them before or after the subcommand (`hackkit --home X init ...` and
 * `hackkit init --home X ...` both work). `enablePositionalOptions()` stops
 * the parent from consuming options placed after the subcommand name; the
 * merge below then fills any subcommand option the user did not repeat
 * after the subcommand from the parent's parsed opts (subcommand wins).
 */
function mergedOpts(program: Command, cmd: Command): SharedOpts {
  const parent = program.opts() as SharedOpts;
  const own = cmd.opts() as SharedOpts;
  const merged: SharedOpts = { ...parent };
  for (const [key, value] of Object.entries(own)) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

export function buildProgram(): Command {
  const program = new Command();
  program.name('hackkit');
  program.version(readVersion(), '-v, --version', 'output the version number');
  program.exitOverride();
  program.enablePositionalOptions();

  // Default action (no subcommand): init.
  addSharedOptions(program).action(async () => {
    const opts = program.opts() as SharedOpts;
    await runInstall(opts, 'init');
  });

  const init = new Command('init').description('Install skills and MCP servers (interactive by default)');
  addSharedOptions(init).action(async () => {
    await runInstall(mergedOpts(program, init), 'init');
  });
  program.addCommand(init);

  const add = new Command('add').description('Add skills/MCP servers, reusing existing manifest selections');
  addSharedOptions(add).action(async () => {
    await runInstall(mergedOpts(program, add), 'add');
  });
  program.addCommand(add);

  const list = new Command('list').description('List catalog entries and installed markers');
  addSharedOptions(list)
    .option('--installed-only', 'only show installed entries')
    .action(async () => {
      await runList(mergedOpts(program, list));
    });
  program.addCommand(list);

  const doctor = new Command('doctor').description('Check installed entries across agents');
  addSharedOptions(doctor)
    .option('--live', 'run live MCP handshakes (initialize + tools/list)')
    .option('--timeout <ms>', 'handshake timeout in milliseconds', parseTimeoutValue)
    .option(
      '--token-budget <n>',
      'warn when the estimated tool tokens exceed this (default: 40000)',
      parseTimeoutValue,
    )
    .option('--record', 'with --live: record each tools/list hash in hackkit.lock.json as the drift baseline')
    .action(async () => {
      await runDoctorCommand(mergedOpts(program, doctor));
    });
  program.addCommand(doctor);

  const update = new Command('update').description('Update installed skills to catalog revisions');
  addSharedOptions(update).action(async () => {
    await runUpdate(mergedOpts(program, update));
  });
  program.addCommand(update);

  const remove = new Command('remove').description('Remove installed skills/MCP servers');
  addSharedOptions(remove).action(async () => {
    await runRemove(mergedOpts(program, remove));
  });
  program.addCommand(remove);

  return program;
}
