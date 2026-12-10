import { parseDocument, isMap } from 'yaml';

/** Parsed SKILL.md frontmatter (Agent Skills spec fields plus extensions). */
export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
  [key: string]: unknown;
}

/** Outcome of validating one SKILL.md frontmatter block. */
export interface SkillValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  frontmatter?: SkillFrontmatter;
}

/** Context for validation that cannot be derived from the SKILL.md text itself. */
export interface SkillValidationOptions {
  /** Directory name the skill lives in; `name` must match it when provided. */
  expectedName?: string;
}

const KNOWN_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_COMPATIBILITY_LENGTH = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

/** Split into lines, tolerating CRLF by dropping the trailing `\r` of each line. */
function splitLines(content: string): string[] {
  return content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

interface FrontmatterExtraction {
  yamlText?: string;
  errors: string[];
}

/**
 * Extract the YAML between the opening `---` line and the next line that is
 * exactly `---`. A leading BOM and CRLF line endings are tolerated.
 */
function extractFrontmatter(content: string): FrontmatterExtraction {
  const lines = splitLines(stripBom(content));
  if (lines.length === 0 || lines[0] !== '---') {
    return { errors: ['SKILL.md must start with YAML frontmatter (a line containing only "---")'] };
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    return { errors: ['SKILL.md frontmatter is not terminated (missing a closing "---" line)'] };
  }
  return { yamlText: lines.slice(1, closeIndex).join('\n'), errors: [] };
}

function toFrontmatter(raw: Record<string, unknown>): SkillFrontmatter {
  const frontmatter: SkillFrontmatter = {
    name: typeof raw['name'] === 'string' ? raw['name'] : '',
    description: typeof raw['description'] === 'string' ? raw['description'] : '',
  };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'name' || key === 'description') continue;
    if (key === 'allowed-tools') {
      if (typeof value === 'string') frontmatter.allowedTools = value;
      continue;
    }
    frontmatter[key] = value;
  }
  return frontmatter;
}

function validateName(
  raw: Record<string, unknown>,
  opts: SkillValidationOptions,
  errors: string[],
): void {
  const value = raw['name'];
  if (value === undefined || value === null) {
    errors.push('name is required (1-64 characters of lowercase letters, digits and hyphens)');
    return;
  }
  if (typeof value !== 'string') {
    errors.push(`name must be a string (got ${describeType(value)})`);
    return;
  }
  if (value.length === 0) {
    errors.push('name is required (1-64 characters of lowercase letters, digits and hyphens)');
    return;
  }
  if (value.length > MAX_NAME_LENGTH) {
    errors.push(`name must be at most ${MAX_NAME_LENGTH} characters (got ${value.length})`);
  }
  if (!/^[a-z0-9-]+$/.test(value)) {
    errors.push(
      `name may only contain lowercase letters, digits and hyphens ([a-z0-9-]) (got ${JSON.stringify(value)})`,
    );
  }
  if (value.startsWith('-') || value.endsWith('-')) {
    errors.push(`name must not start or end with "-" (got ${JSON.stringify(value)})`);
  }
  if (value.includes('--')) {
    errors.push(`name must not contain consecutive hyphens ("--") (got ${JSON.stringify(value)})`);
  }
  if (opts.expectedName !== undefined && value !== opts.expectedName) {
    errors.push(
      `name must match the skill directory ${JSON.stringify(opts.expectedName)} (got ${JSON.stringify(value)})`,
    );
  }
}

function validateDescription(raw: Record<string, unknown>, errors: string[]): void {
  const value = raw['description'];
  if (value === undefined || value === null) {
    errors.push('description is required (1-1024 characters)');
    return;
  }
  if (typeof value !== 'string') {
    errors.push(`description must be a string (got ${describeType(value)})`);
    return;
  }
  if (value.length === 0) {
    errors.push('description is required (1-1024 characters)');
    return;
  }
  if (value.length > MAX_DESCRIPTION_LENGTH) {
    errors.push(`description must be at most ${MAX_DESCRIPTION_LENGTH} characters (got ${value.length})`);
  }
}

function validateOptionalFields(raw: Record<string, unknown>, errors: string[]): void {
  const license = raw['license'];
  if (license !== undefined && typeof license !== 'string') {
    errors.push(`license must be a string (got ${describeType(license)})`);
  }

  const compatibility = raw['compatibility'];
  if (compatibility !== undefined) {
    if (typeof compatibility !== 'string') {
      errors.push(`compatibility must be a string (got ${describeType(compatibility)})`);
    } else if (compatibility.length === 0 || compatibility.length > MAX_COMPATIBILITY_LENGTH) {
      errors.push(
        `compatibility must be 1-${MAX_COMPATIBILITY_LENGTH} characters (got ${compatibility.length})`,
      );
    }
  }

  const metadata = raw['metadata'];
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) {
      errors.push(`metadata must be a mapping of string keys to string values (got ${describeType(metadata)})`);
    } else {
      for (const [key, value] of Object.entries(metadata)) {
        if (typeof value !== 'string') {
          errors.push(`metadata.${key} must be a string (got ${describeType(value)})`);
        }
      }
    }
  }

  const allowedTools = raw['allowed-tools'];
  if (allowedTools !== undefined && typeof allowedTools !== 'string') {
    errors.push(`allowed-tools must be a space-separated string (got ${describeType(allowedTools)})`);
  }
}

/**
 * Parse and validate SKILL.md frontmatter against the Agent Skills spec
 * (https://agentskills.io/specification). Unknown top-level keys produce
 * warnings, since the spec does not forbid extensions.
 */
export function parseSkillFrontmatter(
  content: string,
  opts: SkillValidationOptions = {},
): SkillValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const extracted = extractFrontmatter(content);
  if (extracted.yamlText === undefined) {
    return { ok: false, errors: [...errors, ...extracted.errors], warnings };
  }

  const doc = parseDocument(extracted.yamlText);
  for (const err of doc.errors) {
    errors.push(`invalid YAML in frontmatter: ${err.message.split('\n')[0]}`);
  }
  for (const warn of doc.warnings) {
    warnings.push(`YAML warning: ${warn.message.split('\n')[0]}`);
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  let raw: unknown;
  try {
    raw = doc.toJS();
  } catch (err) {
    const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
    errors.push(`invalid YAML in frontmatter: ${message}`);
    return { ok: false, errors, warnings };
  }

  if (!isPlainObject(raw) || !isMap(doc.contents)) {
    errors.push(
      `frontmatter must be a YAML mapping of keys to values (got ${describeType(raw)}${raw === null ? '/empty' : ''})`,
    );
    return { ok: false, errors, warnings };
  }

  validateName(raw, opts, errors);
  validateDescription(raw, errors);
  validateOptionalFields(raw, errors);

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      warnings.push(`unknown frontmatter key ${JSON.stringify(key)} (ignored; the spec allows extensions)`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    frontmatter: toFrontmatter(raw),
  };
}

/**
 * Validate a fetched skill tree: SKILL.md must exist at the root and its
 * frontmatter must satisfy the Agent Skills spec. Throws one Error that
 * aggregates every validation error when invalid.
 */
export function validateSkillFiles(
  files: Array<{ relativePath: string; content: string }>,
  opts: SkillValidationOptions = {},
): void {
  const skillMd = files.find((f) => f.relativePath === 'SKILL.md');
  if (!skillMd) {
    throw new Error('Skill is missing SKILL.md at its root');
  }
  const result = parseSkillFrontmatter(skillMd.content, opts);
  if (!result.ok) {
    throw new Error(
      ['SKILL.md frontmatter is invalid:', ...result.errors.map((e) => `  - ${e}`)].join('\n'),
    );
  }
}
