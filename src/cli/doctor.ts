import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import { CATALOG } from '../catalog/catalog.js';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { getAdapter } from '../adapters/registry.js';
import type { InstallContext } from '../adapters/types.js';
import { redactSecrets } from '../security/redact.js';

export interface DoctorEntryReport {
  agentId: string;
  entryId: string;
  kind: 'skill' | 'mcp';
  level1ConfigExists: boolean;
  level2Valid: boolean | null;
  level3RuntimeOk: boolean | null;
  level3Detail: string;
  level4Auth: 'complete' | 'action-required' | 'not-required' | 'unknown';
  level5Handshake?: 'passed' | 'failed' | 'skipped';
  detail: string[];
}

export interface DoctorOptions {
  homeDir: string;
  projectRoot: string;
  scope: 'project' | 'user';
  agents: string[];
  skillIds: string[];
  mcpIds: string[];
  live: boolean;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15000;
const PROTOCOL_VERSION = '2024-11-05';

function truncate(s: string, max = 300): string {
  const clean = redactSecrets(s);
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function readTextIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Resolve a binary name on PATH (honoring PATHEXT on win32). Names only — never executes. */
export function resolveOnPath(name: string): boolean {
  if (name.includes(sep) || name.includes('/')) {
    try {
      return statSync(name).isFile();
    } catch {
      return false;
    }
  }
  const pathEnv = process.env['PATH'] ?? '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? ['', ...(process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        if (statSync(join(dir, name + ext)).isFile()) return true;
      } catch {
        // keep searching
      }
    }
  }
  return false;
}

/** Simple `---` frontmatter parse: true when non-empty name+description present. */
function skillFrontmatterValid(content: string): boolean {
  if (!content.startsWith('---')) return false;
  const end = content.indexOf('\n---', 3);
  if (end === -1) return false;
  const fm = content.slice(3, end);
  const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim() ?? '';
  const desc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim() ?? '';
  return name.length > 0 && desc.length > 0;
}

function envPresenceDetail(entry: McpEntry): string[] {
  return entry.auth.envVarNames.map((n) => `env ${n}: ${process.env[n] !== undefined ? 'set' : 'not set'}`);
}

async function checkSkill(
  ctx: InstallContext,
  agentId: string,
  skill: SkillEntry,
): Promise<DoctorEntryReport> {
  const detail: string[] = [];
  const adapter = getAdapter(agentId)!;
  const skillMd = join(adapter.skillsDir(ctx), skill.id, 'SKILL.md');
  const content = readTextIfExists(skillMd);
  const level1 = content !== null;
  detail.push(level1 ? `L1: found ${skillMd}` : `L1: missing ${skillMd}`);

  let level2: boolean | null = null;
  if (level1) {
    level2 = skillFrontmatterValid(content);
    detail.push(
      level2 ? 'L2: SKILL.md frontmatter has name+description' : 'L2: SKILL.md frontmatter missing name or description',
    );
  } else {
    detail.push('L2: n/a (no SKILL.md)');
  }

  const missing = skill.requiresBinaries.filter((b) => !resolveOnPath(b));
  const level3 = missing.length === 0;
  const level3Detail =
    skill.requiresBinaries.length === 0
      ? 'no required binaries'
      : level3
        ? `required binaries ok: ${skill.requiresBinaries.join(', ')}`
        : `missing binaries: ${missing.join(', ')}`;
  detail.push(`L3: ${level3Detail}`);

  return {
    agentId,
    entryId: skill.id,
    kind: 'skill',
    level1ConfigExists: level1,
    level2Valid: level2,
    level3RuntimeOk: level3,
    level3Detail,
    level4Auth: 'not-required',
    detail,
  };
}

function mcpLevel1(ctx: InstallContext, agentId: string, entryId: string): boolean {
  const text = (path: string) => readTextIfExists(path);
  try {
    if (agentId === 'claude-code') {
      if (ctx.scope === 'project') {
        const raw = text(join(ctx.projectRoot, '.mcp.json'));
        if (raw === null) return false;
        const parsed = JSON.parse(raw) as unknown;
        const servers = isPlainObject(parsed) ? parsed['mcpServers'] : undefined;
        return isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, entryId);
      }
      // User scope: best effort over the Claude-managed ~/.claude.json.
      const raw = text(join(ctx.homeDir, '.claude.json'));
      if (raw === null) return false;
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return false;
      const has = (v: unknown) =>
        isPlainObject(v) &&
        isPlainObject(v['mcpServers']) &&
        Object.prototype.hasOwnProperty.call(v['mcpServers'], entryId);
      if (has(parsed)) return true;
      const projects = parsed['projects'];
      if (isPlainObject(projects)) {
        for (const p of Object.values(projects)) if (has(p)) return true;
      }
      return false;
    }
    if (agentId === 'codex' || agentId === 'grok') {
      // TOML-backed agents: [mcp_servers.<name>] section presence.
      const adapter = getAdapter(agentId)!;
      const path = adapter.mcpConfigPath(ctx);
      if (path === null) return false;
      const raw = text(path);
      if (raw === null) return false;
      const re = new RegExp(`^\\s*\\[mcp_servers\\.${entryId.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\]`, 'm');
      return re.test(raw);
    }
    if (agentId === 'opencode' || agentId === 'kilo') {
      // OpenCode/Kilo use mcp.servers (V2), not mcpServers. JSON.parse also
      // refuses JSONC-with-comments files, matching the adapters' behavior.
      const adapter = getAdapter(agentId)!;
      const path = adapter.mcpConfigPath(ctx);
      if (path === null) return false;
      const raw = text(path);
      if (raw === null) return false;
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return false;
      const mcpSection = parsed['mcp'];
      const servers = isPlainObject(mcpSection) ? mcpSection['servers'] : undefined;
      return isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, entryId);
    }
    if (agentId === 'zed') {
      // Zed keeps MCP servers under the top-level `context_servers` key.
      const adapter = getAdapter(agentId)!;
      const path = adapter.mcpConfigPath(ctx);
      if (path === null) return false;
      const raw = text(path);
      if (raw === null) return false;
      const parsed = JSON.parse(raw) as unknown;
      const servers = isPlainObject(parsed) ? parsed['context_servers'] : undefined;
      return isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, entryId);
    }
    if (agentId === 'amp') {
      // Amp nests the server map under the literal top-level key "amp.mcpServers".
      const adapter = getAdapter(agentId)!;
      const path = adapter.mcpConfigPath(ctx);
      if (path === null) return false;
      const raw = text(path);
      if (raw === null) return false;
      const parsed = JSON.parse(raw) as unknown;
      const servers = isPlainObject(parsed) ? parsed['amp.mcpServers'] : undefined;
      return isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, entryId);
    }
    if (agentId === 't3code') {
      // T3 Code MCP is user-scope-only (~/.t3/userdata/settings.json).
      if (ctx.scope !== 'user') return false;
      const adapter = getAdapter(agentId)!;
      const path = adapter.mcpConfigPath(ctx);
      if (path === null) return false;
      const raw = text(path);
      if (raw === null) return false;
      const parsed = JSON.parse(raw) as unknown;
      const servers = isPlainObject(parsed) ? parsed['mcpServers'] : undefined;
      return isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, entryId);
    }
    // Generic fallback for JSON-file agents whose config carries a top-level
    // mcpServers map (gemini, cursor, copilot): parse structurally rather
    // than substring-matching, so an unrelated mention of the id (e.g. in a
    // description string) cannot false-positive L1.
    const adapter = getAdapter(agentId);
    const path = adapter?.mcpConfigPath(ctx) ?? null;
    if (path === null) return false;
    const raw = text(path);
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as unknown;
    const servers = isPlainObject(parsed) ? parsed['mcpServers'] : undefined;
    return isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, entryId);
  } catch {
    return false;
  }
}

interface HandshakeResult {
  passed: boolean;
  detail: string;
}

function initializeParams(): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'hackkit', version: '0.1.0' },
  };
}

function extractJsonRpcMessages(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s) as unknown;
      if (isPlainObject(v)) out.push(v);
    } catch {
      // not JSON
    }
  };
  tryParse(text.trim());
  if (out.length > 0) return out;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('data:')) tryParse(t.slice(5).trim());
  }
  return out;
}

function toolsListPassed(msg: Record<string, unknown> | undefined): boolean {
  if (!msg) return false;
  const result = msg['result'];
  return isPlainObject(result) && Array.isArray(result['tools']);
}

function runStdioHandshake(entry: McpEntry, timeoutMs: number): Promise<HandshakeResult> {
  return new Promise((resolve) => {
    const inst = entry.install;
    if (inst.kind !== 'stdio') {
      resolve({ passed: false, detail: 'not a stdio entry' });
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(inst.command, [...inst.args], {
        shell: process.platform === 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ passed: false, detail: truncate(err instanceof Error ? err.message : String(err)) });
      return;
    }
    let settled = false;
    let buffer = '';
    let stage: 'init' | 'list' | 'done' = 'init';
    const finish = (passed: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ passed, detail: truncate(detail) });
    };
    const timer = setTimeout(
      () => finish(false, `timed out after ${timeoutMs}ms waiting for tools/list`),
      timeoutMs,
    );
    child.on('error', (err) => finish(false, err.message));
    child.on('exit', (code) => {
      if (!settled) finish(false, `process exited (code ${String(code)}) before tools/list responded`);
    });
    const send = (obj: unknown) => {
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // handled by error/exit/timeout
      }
    };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initializeParams() });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        for (const msg of extractJsonRpcMessages(line)) {
          if (stage === 'init' && msg['id'] === 1) {
            stage = 'list';
            send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
          } else if (stage === 'list' && msg['id'] === 2) {
            stage = 'done';
            if (toolsListPassed(msg)) {
              const tools = (msg['result'] as Record<string, unknown>)['tools'] as unknown[];
              finish(true, `initialize + tools/list ok (${tools.length} tool(s))`);
            } else {
              finish(false, 'tools/list response had no tools array');
            }
            return;
          }
        }
      }
    });
  });
}

async function runHttpHandshake(url: string, timeoutMs: number): Promise<HandshakeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const post = async (body: unknown) =>
      fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    const initRes = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initializeParams() });
    if (!initRes.ok) {
      return { passed: false, detail: truncate(`initialize HTTP ${initRes.status}`) };
    }
    const sessionId = initRes.headers.get('mcp-session-id');
    if (sessionId) headers['mcp-session-id'] = sessionId;
    await initRes.text();
    const listRes = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    if (!listRes.ok) {
      return { passed: false, detail: truncate(`tools/list HTTP ${listRes.status}`) };
    }
    const body = await listRes.text();
    const msgs = extractJsonRpcMessages(body);
    const listMsg = msgs.find((m) => m['id'] === 2) ?? msgs[msgs.length - 1];
    if (toolsListPassed(listMsg)) {
      const tools = (listMsg!['result'] as Record<string, unknown>)['tools'] as unknown[];
      return { passed: true, detail: `initialize + tools/list ok (${tools.length} tool(s))` };
    }
    return { passed: false, detail: 'tools/list response had no tools array' };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return {
      passed: false,
      detail: truncate(aborted ? `timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkMcp(
  ctx: InstallContext,
  agentId: string,
  entry: McpEntry,
  live: boolean,
  timeoutMs: number,
): Promise<DoctorEntryReport> {
  const detail: string[] = [];
  const adapter = getAdapter(agentId)!;

  const configPath = adapter.mcpConfigPath(ctx);
  // Some adapters deliberately have no config surface for a given scope
  // (e.g. Cline has no project-scope MCP file). That is "not applicable",
  // not a failure: report L1 as configured-by-design so a successful init
  // does not fail doctor.
  if (
    configPath === null &&
    ((agentId === 'cline' && ctx.scope === 'project') || (agentId === 'muse' && ctx.scope === 'project'))
  ) {
    detail.push(`L1: n/a (${adapter.displayName} has no MCP file for scope "${ctx.scope}"); use another scope`);
    return {
      agentId,
      entryId: entry.id,
      kind: 'mcp',
      level1ConfigExists: true,
      level2Valid: null,
      level3RuntimeOk: null,
      level3Detail: 'not applicable at this scope',
      level4Auth: 'unknown',
      detail,
    };
  }

  const level1 = mcpLevel1(ctx, agentId, entry.id);
  detail.push(level1 ? `L1: configured in ${adapter.displayName} config` : `L1: not found in ${adapter.displayName} config`);
  let level2: boolean | null = null;
  if (configPath === null) {
    detail.push('L2: n/a (no editable config file for this agent/scope)');
  } else {
    const v = await adapter.validateConfig(configPath);
    level2 = v.valid;
    detail.push(v.valid ? 'L2: config valid' : `L2: config invalid — ${v.errors.join('; ')}`);
  }

  let level3: boolean | null = null;
  let level3Detail = '';
  if (entry.install.kind === 'stdio') {
    const ok = resolveOnPath(entry.install.command);
    level3 = ok;
    level3Detail = ok
      ? `command "${entry.install.command}" found on PATH`
      : `command "${entry.install.command}" (package ${entry.install.packageName}) not found on PATH`;
  } else if (entry.install.kind === 'remote') {
    let ok = false;
    try {
      ok = new URL(entry.install.url).protocol === 'https:';
    } catch {
      ok = false;
    }
    level3 = ok;
    level3Detail = ok ? `https endpoint ${entry.install.url}` : `remote URL is not a valid https URL: ${entry.install.url}`;
  } else {
    level3Detail = `roadmap (not installable): ${entry.install.reason}`;
  }
  detail.push(`L3: ${level3Detail}`);
  for (const line of envPresenceDetail(entry)) detail.push(line);

  let level4: DoctorEntryReport['level4Auth'];
  const method = entry.auth.method;
  if (method === 'none') {
    level4 = 'not-required';
    detail.push('L4: no authentication required');
  } else {
    level4 = 'action-required';
    detail.push(`L4: authentication action required (${method}): ${entry.auth.guidance}`);
    if (entry.auth.envVarNames.length > 0) {
      detail.push(`L4: env var names to set: ${entry.auth.envVarNames.join(', ')}`);
    }
    detail.push('L4: configuring does not complete authentication');
  }

  let level5: DoctorEntryReport['level5Handshake'];
  if (live) {
    let hs: HandshakeResult;
    if (entry.install.kind === 'stdio') {
      hs = await runStdioHandshake(entry, timeoutMs);
    } else if (entry.install.kind === 'remote') {
      hs = await runHttpHandshake(entry.install.url, timeoutMs);
    } else {
      hs = { passed: false, detail: 'roadmap entry cannot be handshaked' };
    }
    level5 = hs.passed ? 'passed' : 'failed';
    detail.push(`L5: handshake ${level5} — ${hs.detail}`);
    // Even a successful live handshake never upgrades oauth/api-key entries:
    // completing authentication happens in the agent, not here.
    if (hs.passed && method === 'none') level4 = 'not-required';
  }

  return {
    agentId,
    entryId: entry.id,
    kind: 'mcp',
    level1ConfigExists: level1,
    level2Valid: level2,
    level3RuntimeOk: level3,
    level3Detail,
    level4Auth: level4,
    ...(level5 !== undefined ? { level5Handshake: level5 } : {}),
    detail,
  };
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorEntryReport[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctx: InstallContext = { homeDir: opts.homeDir, projectRoot: opts.projectRoot, scope: opts.scope };
  const skillById = new Map(CATALOG.skills.map((s) => [s.id, s]));
  const mcpById = new Map(CATALOG.mcpServers.map((m) => [m.id, m]));
  const reports: DoctorEntryReport[] = [];

  for (const agentId of opts.agents) {
    if (!getAdapter(agentId)) continue;
    for (const skillId of opts.skillIds) {
      const skill = skillById.get(skillId);
      if (!skill) continue;
      try {
        reports.push(await checkSkill(ctx, agentId, skill));
      } catch (err) {
        const msg = truncate(err instanceof Error ? err.message : String(err));
        reports.push({
          agentId,
          entryId: skill.id,
          kind: 'skill',
          level1ConfigExists: false,
          level2Valid: null,
          level3RuntimeOk: null,
          level3Detail: msg,
          level4Auth: 'unknown',
          detail: [`check failed: ${msg}`],
        });
      }
    }
    for (const mcpId of opts.mcpIds) {
      const entry = mcpById.get(mcpId);
      if (!entry) continue;
      try {
        reports.push(await checkMcp(ctx, agentId, entry, opts.live, timeoutMs));
      } catch (err) {
        const msg = truncate(err instanceof Error ? err.message : String(err));
        reports.push({
          agentId,
          entryId: entry.id,
          kind: 'mcp',
          level1ConfigExists: false,
          level2Valid: null,
          level3RuntimeOk: null,
          level3Detail: msg,
          level4Auth: 'unknown',
          ...(opts.live ? { level5Handshake: 'failed' as const } : {}),
          detail: [`check failed: ${msg}`],
        });
      }
    }
  }
  return reports;
}
