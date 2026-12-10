import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpEntry, SkillEntry } from '../catalog/schema.js';
import { sha256Text, type PlanAction } from '../planner/plan.js';
import { detectByPaths, scopedContexts } from './detect.js';
import type { AgentAdapter, InstallContext } from './types.js';

/**
 * DeepSeek Harness adapter (skills-only; MCP warn-only by design).
 *
 * Verified DeepSeek Harness facts (official deepseek-harness.github.io +
 * repo examples via raw GitHub, accessed 2026-12-09):
 * - Developer preview: the README warns "THERE WILL BE COMPATIBILITY-BREAKING
 *   CHANGES". Latest tag at research time: `dsh-v0.2.3-alpha.4`.
 * - Skills are SAFE to write as plain files:
 *   - project scope `<projectRoot>/.dsh/skills/<id>/SKILL.md` (rank-100 root);
 *   - user scope `<homeDir>/.dsh/skills/<id>/SKILL.md` (rank-400). The product
 *     respects a `DSH_HOME` environment override, but this adapter deliberately
 *     uses the `homeDir`-injected path from `InstallContext` (callers/tests
 *     control it; a custom `DSH_HOME` elsewhere is a documented limitation).
 *   The product requires `name` + `description` frontmatter in `SKILL.md` and
 *   kebab-case skill names; catalog ids comply. This adapter writes the
 *   already-fetched catalog files verbatim and asserts the kebab-case id shape
 *   (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`) before planning any write, so a bad id can
 *   never produce a misplaced or traversal path.
 * - MCP auto-edit is deliberately NOT implemented (warn-only in both scopes):
 *   - the patch `insert` operation is append-not-upsert, so re-installing an
 *     existing entry appends a duplicate `id`/`serverName`, which crashes the
 *     loader;
 *   - config application is full-replacement, so an edit computed from a stale
 *     read silently drops unrelated user patch entries;
 *   - the home patch layer silently outranks the profile layer, so the correct
 *     edit target is ambiguous between scopes;
 *   - the product is a developer preview whose patch format may still break.
 *   Revisit auto-edit only when ALL of the following hold:
 *     1. dsh leaves developer preview and the `cordis.patch.yml` format/schema
 *        is documented as stable for a released version;
 *     2. `insert` becomes upsert/idempotent, or the loader tolerates/replaces
 *        a duplicate `id`/`serverName` instead of crashing;
 *     3. patch-layer merge/precedence semantics (profile vs home vs project)
 *        are documented and stable, so the edit target is unambiguous;
 *     4. there is an official registration CLI/API, or a documented safe
 *        machine-edit procedure, verified against a pinned dsh release.
 *   Until then `planMcpInstall`/`planRemoveMcp` return warn actions only —
 *   zero writes anywhere — and `buildDeepSeekPatchSnippet` produces a
 *   ready-to-paste patch block (plain string building: this adapter's YAML
 *   output is still hand-built strings, though SKILL.md frontmatter is parsed
 *   in src/skills/validation.ts) for the user to merge manually into their
 *   `cordis.patch.yml`.
 * - Snippet safety: `command` is the schema-constrained literal `npx` and
 *   `url` is schema-validated, so both are emitted as plain YAML scalars;
 *   `args` are emitted as single-quoted YAML scalars with `'` escaped by
 *   doubling (`''`). `serverName` must match `/^[A-Za-z0-9_-]{1,32}$/`
 *   (catalog ids comply) and the builder throws otherwise. Env/headers are
 *   NEVER emitted: in patch YAML, secrets must be referenced via
 *   `!!js process.env.NAME`, never pasted as literal values.
 * - `readInstalled().mcpServers` is always `[]`: MCP servers live in
 *   user-managed YAML patch layers that hackkit never writes, and parsing
 *   those layers honestly would require a YAML parser against an unstable
 *   preview format. Skills are read from the real skills directories.
 * - `validateConfig` deliberately always returns valid: there is no
 *   hackkit-owned config file to validate. A missing file simply means no
 *   servers configured; an existing file is a manually managed YAML patch
 *   layer that hackkit does not validate. Doctor L2 for DeepSeek MCP is
 *   therefore n/a (consistent with `mcpConfigPath()` returning null), so
 *   there is nothing honest to report invalid.
 *
 * All plan methods are pure (sync filesystem reads only, and only for skill
 * paths/base hashes); nothing is written here — the planner applies actions.
 */

/** Read a UTF-8 text file, or null when it does not exist. */
function readTextIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function baseHashOf(existing: string | null): string | null {
  return existing === null ? null : sha256Text(existing);
}

/**
 * DeepSeek Harness requires kebab-case skill names (frontmatter `name` must
 * match the directory). Catalog ids comply; throw on anything else before
 * planning a write so a bad id can never escape the skills directory.
 */
function assertValidSkillId(skillId: string): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillId)) {
    throw new Error(
      `Invalid DeepSeek Harness skill id "${skillId}": must be kebab-case matching /^[a-z0-9]+(?:-[a-z0-9]+)*$/.`,
    );
  }
}

/**
 * DeepSeek Harness `serverName` rules (documented): `[A-Za-z0-9_-]{1,32}`.
 * Catalog ids comply; throw before producing a snippet a loader would reject.
 */
function assertValidServerName(name: string): void {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
    throw new Error(
      `Invalid DeepSeek Harness MCP serverName "${name}": must match /^[A-Za-z0-9_-]{1,32}$/.`,
    );
  }
}

/** Single-quoted YAML scalar; embedded `'` is escaped by doubling (`''`). */
function yamlSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Build the ready-to-paste `cordis.patch.yml` insert block for one catalog
 * MCP. String-building only — this never writes a file. Stdio entries emit
 * `command` + single-quoted `args`; remote entries emit `url` with
 * `transport: streamable-http` instead. Env/headers are never emitted.
 * Roadmap entries throw — callers must warn-and-skip them before reaching
 * this helper, and invalid serverNames throw here as well.
 */
export function buildDeepSeekPatchSnippet(mcp: McpEntry): string {
  assertValidServerName(mcp.id);
  switch (mcp.install.kind) {
    case 'roadmap':
      throw new Error(
        `MCP "${mcp.id}" is roadmap-only and has no DeepSeek Harness patch snippet: ${mcp.install.reason}`,
      );
    case 'remote':
      return [
        '- insert:',
        `    - id: mcp-${mcp.id}`,
        `      name: '@deepseek-ai/dsh-mcp-client'`,
        '      config:',
        `        serverName: ${mcp.id}`,
        '        transport: streamable-http',
        `        url: ${mcp.install.url}`,
      ].join('\n');
    case 'stdio': {
      const args = mcp.install.args.map(yamlSingleQuoted).join(', ');
      return [
        '- insert:',
        `    - id: mcp-${mcp.id}`,
        `      name: '@deepseek-ai/dsh-mcp-client'`,
        '      config:',
        `        serverName: ${mcp.id}`,
        '        transport: stdio',
        `        command: ${mcp.install.command}`,
        `        args: [${args}]`,
      ].join('\n');
    }
  }
}

function skillsDirFor(ctx: InstallContext): string {
  // project: rank-100 root `.dsh/skills`; user: rank-400 `.dsh/skills` under
  // the injected homeDir (product's DSH_HOME override is not followed here).
  return ctx.scope === 'user'
    ? join(ctx.homeDir, '.dsh', 'skills')
    : join(ctx.projectRoot, '.dsh', 'skills');
}

export const deepseekAdapter: AgentAdapter = {
  id: 'deepseek',
  displayName: 'DeepSeek Harness',

  async detect(ctx) {
    const { user, project } = scopedContexts(ctx);
    // MCP has no hackkit-editable config path in either scope (null).
    return detectByPaths(ctx, 'DeepSeek Harness', [
      skillsDirFor(user),
      skillsDirFor(project),
      null,
      null,
    ]);
  },

  skillsDir(ctx) {
    return skillsDirFor(ctx);
  },

  mcpConfigPath(_ctx) {
    // No hackkit-editable MCP config in either scope: servers live in
    // user-managed YAML patch layers (cordis.patch.yml) that this adapter
    // deliberately never writes (see module header).
    return null;
  },

  planSkillInstall(ctx, skill, files) {
    assertValidSkillId(skill.id);
    const baseDir = join(skillsDirFor(ctx), skill.id);
    return files.map((file) => {
      const path = join(baseDir, file.relativePath);
      return {
        type: 'write-file',
        path,
        content: file.content,
        baseHash: baseHashOf(readTextIfExists(path)),
        description: `Install skill "${skill.id}": ${file.relativePath}`,
      } satisfies PlanAction;
    });
  },

  planMcpInstall(ctx, mcp, _overlay) {
    // Warn-only in BOTH scopes by design (see module header): the overlay is
    // deliberately ignored because no patch file is ever edited here.
    if (mcp.install.kind === 'roadmap') {
      return [
        {
          type: 'warn',
          message: `MCP "${mcp.id}" (${mcp.name}) is not yet installable for DeepSeek Harness (roadmap): ${mcp.install.reason} No patch snippet is provided for roadmap entries.`,
        },
      ];
    }
    // Throws on an invalid serverName before any snippet is produced.
    const snippet = buildDeepSeekPatchSnippet(mcp);
    return [
      {
        type: 'warn',
        message:
          `MCP "${mcp.id}" (${mcp.name}) is not auto-configured for DeepSeek Harness (${ctx.scope} scope): ` +
          `hackkit never edits dsh patch files. Merge the ready-to-paste patch in the next warning into your ` +
          `cordis.patch.yml manually. Reference secrets via !!js process.env.NAME — never paste literal secrets ` +
          `into the patch.`,
      },
      {
        type: 'warn',
        message:
          `Ready-to-paste patch for cordis.patch.yml — merge manually:\n${snippet}\n` +
          `Secrets guidance: reference env via !!js process.env.NAME; never paste literal secrets into cordis.patch.yml.`,
      },
    ];
  },

  planRemoveSkill(ctx, skillId) {
    assertValidSkillId(skillId);
    const dir = join(skillsDirFor(ctx), skillId);
    if (existsSync(join(dir, 'SKILL.md'))) {
      return [
        {
          type: 'delete-dir',
          path: dir,
          description: `Remove skill "${skillId}" from DeepSeek Harness skills directory`,
        },
      ];
    }
    return [
      {
        type: 'warn',
        message: `Skill "${skillId}" not found at ${dir} (no SKILL.md); nothing to remove.`,
      },
    ];
  },

  planRemoveMcp(ctx, mcp, _overlay) {
    // Warn-only in BOTH scopes by design (see module header): hackkit never
    // edited the user's patch files, so it cannot undo the manual merge.
    // The overlay is deliberately ignored — no file is ever touched here.
    return [
      {
        type: 'warn',
        message:
          `hackkit never edited dsh patch files, so MCP "${mcp.id}" (${mcp.name}) was not removed automatically ` +
          `(${ctx.scope} scope). Remove the mcp-${mcp.id} insert block (id: mcp-${mcp.id}) from your ` +
          `cordis.patch.yml manually.`,
      },
    ];
  },

  async readInstalled(ctx) {
    const skills: string[] = [];
    const baseDir = skillsDirFor(ctx);
    try {
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        let isDir = entry.isDirectory();
        if (!isDir) {
          try {
            isDir = statSync(join(baseDir, entry.name)).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (isDir && existsSync(join(baseDir, entry.name, 'SKILL.md'))) {
          skills.push(entry.name);
        }
      }
    } catch {
      // skillsDir absent/unreadable: report no skills.
    }
    skills.sort();
    // MCP servers always report []: they live in manually managed YAML patch
    // layers hackkit never writes (see module header), so there is no
    // hackkit-owned config to read them from.
    return { skills, mcpServers: [] };
  },

  async validateConfig(_path) {
    // Always valid by design (see module header): there is no hackkit-owned
    // config file. A missing file means no servers are configured; an
    // existing file is a manually managed YAML patch layer hackkit does not
    // validate (and doctor L2 is n/a because mcpConfigPath() returns null
    // for DeepSeek Harness in both scopes).
    return { valid: true, errors: [] };
  },
};
