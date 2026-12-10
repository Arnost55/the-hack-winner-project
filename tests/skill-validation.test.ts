import { describe, expect, it } from 'vitest';
import {
  parseSkillFrontmatter,
  validateSkillFiles,
  type SkillValidationResult,
} from '../src/skills/validation.js';

function skillMd(frontmatter: string, body = '# Demo\n'): string {
  return ['---', frontmatter, '---', '', body].join('\n');
}

function parse(frontmatter: string, expectedName?: string): SkillValidationResult {
  return parseSkillFrontmatter(skillMd(frontmatter), expectedName ? { expectedName } : undefined);
}

function errorsOf(frontmatter: string, expectedName?: string): string[] {
  return parse(frontmatter, expectedName).errors;
}

function expectInvalid(frontmatter: string, pattern: RegExp, expectedName?: string): void {
  const result = parse(frontmatter, expectedName);
  expect(result.ok).toBe(false);
  expect(result.errors.join('\n')).toMatch(pattern);
}

const VALID = 'name: demo\ndescription: A demo skill for tests';

describe('parseSkillFrontmatter: valid input', () => {
  it('accepts minimal name+description and returns typed frontmatter', () => {
    const result = parse(VALID);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.frontmatter?.name).toBe('demo');
    expect(result.frontmatter?.description).toBe('A demo skill for tests');
  });

  it('accepts every optional spec field and maps allowed-tools to allowedTools', () => {
    const result = parse(
      [
        'name: demo',
        'description: A demo skill',
        'license: MIT',
        'compatibility: Requires bash',
        'metadata:',
        '  author: someone',
        '  version: "1"',
        'allowed-tools: Bash Read',
      ].join('\n'),
    );
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.frontmatter?.license).toBe('MIT');
    expect(result.frontmatter?.compatibility).toBe('Requires bash');
    expect(result.frontmatter?.metadata).toEqual({ author: 'someone', version: '1' });
    expect(result.frontmatter?.allowedTools).toBe('Bash Read');
  });

  it('warns (not errors) about unknown top-level keys', () => {
    const result = parse(`${VALID}\nx-custom: whatever`);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/x-custom/);
  });

  it('tolerates a leading BOM and CRLF line endings', () => {
    const content = `\uFEFF---\r\nname: demo\r\ndescription: A demo skill\r\n---\r\n\r\n# Demo\r\n`;
    const result = parseSkillFrontmatter(content);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.frontmatter?.description).toBe('A demo skill');
  });

  it('accepts a folded block scalar description', () => {
    const result = parse(
      ['name: demo', 'description: >-', '  Folded line one', '  folded line two'].join('\n'),
    );
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.frontmatter?.description).toBe('Folded line one folded line two');
  });

  it('does not treat --- inside the markdown body as frontmatter', () => {
    const content = skillMd('name: demo\ndescription: A demo skill', '# Demo\n---\nmore\n');
    const result = parseSkillFrontmatter(content);
    expect(result.ok).toBe(true);
    expect(result.frontmatter?.description).toBe('A demo skill');
  });

  it('does not accept a closing line like ---foo', () => {
    const content = ['---', 'name: demo', 'description: A demo skill', '---foo', 'body'].join('\n');
    const result = parseSkillFrontmatter(content);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/not terminated/);
  });
});

describe('parseSkillFrontmatter: malformed input', () => {
  it('rejects an unquoted colon in description (the shipped bug)', () => {
    expectInvalid(
      'name: demo\ndescription: Makes a plan: then builds it',
      /invalid YAML in frontmatter/i,
    );
  });

  it('rejects unterminated frontmatter', () => {
    const result = parseSkillFrontmatter('---\nname: demo\ndescription: A demo skill\n# Demo\n');
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/not terminated/);
  });

  it('rejects content without frontmatter', () => {
    const result = parseSkillFrontmatter('# Demo\n');
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/must start with YAML frontmatter/);
  });

  it('rejects a missing name', () => {
    expectInvalid('description: A demo skill', /name is required/);
  });

  it('rejects a missing description', () => {
    expectInvalid('name: demo', /description is required/);
  });

  it('rejects an empty description', () => {
    expectInvalid('name: demo\ndescription: ""', /description is required/);
  });

  it('rejects a description longer than 1024 characters', () => {
    expectInvalid(`name: demo\ndescription: ${'x'.repeat(1025)}`, /description must be at most 1024/);
  });

  it('rejects an uppercase name', () => {
    expectInvalid('name: Demo\ndescription: A demo skill', /lowercase letters, digits and hyphens/);
  });

  it('rejects a name containing --', () => {
    expectInvalid('name: demo--skill\ndescription: A demo skill', /consecutive hyphens/);
  });

  it('rejects a leading hyphen in name', () => {
    expectInvalid('name: -demo\ndescription: A demo skill', /must not start or end with "-"/);
  });

  it('rejects a trailing hyphen in name', () => {
    expectInvalid('name: demo-\ndescription: A demo skill', /must not start or end with "-"/);
  });

  it('rejects a name longer than 64 characters', () => {
    expectInvalid(`name: ${'a'.repeat(65)}\ndescription: A demo skill`, /at most 64 characters/);
  });

  it('rejects a name that does not match the expected directory', () => {
    const result = parse(VALID, 'scope-to-demo');
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(
      /name must match the skill directory "scope-to-demo" \(got "demo"\)/,
    );
  });

  it('accepts a name that matches the expected directory', () => {
    const result = parse(VALID, 'demo');
    expect(result.ok).toBe(true);
  });

  it('rejects non-mapping frontmatter (a bare string)', () => {
    expectInvalid('just a string', /must be a YAML mapping/);
  });

  it('rejects non-mapping frontmatter (a sequence)', () => {
    expectInvalid('- one\n- two', /must be a YAML mapping/);
  });

  it('rejects empty frontmatter', () => {
    expectInvalid('', /must be a YAML mapping/);
  });

  it('rejects metadata values that are not strings', () => {
    expectInvalid(`${VALID}\nmetadata:\n  count: 3`, /metadata\.count must be a string/);
  });

  it('rejects compatibility longer than 500 characters', () => {
    expectInvalid(`${VALID}\ncompatibility: ${'x'.repeat(501)}`, /compatibility must be 1-500/);
  });

  it('rejects duplicate keys (YAML parser error)', () => {
    expectInvalid('name: demo\nname: other\ndescription: A demo skill', /invalid YAML in frontmatter/);
  });
});

describe('validateSkillFiles', () => {
  it('throws when SKILL.md is missing', () => {
    expect(() => validateSkillFiles([{ relativePath: 'README.md', content: '# hi' }])).toThrow(/SKILL\.md/);
  });

  it('throws one aggregated error listing every problem', () => {
    const files = [{ relativePath: 'SKILL.md', content: skillMd('name: Demo\n') }];
    let message = '';
    try {
      validateSkillFiles(files);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/SKILL\.md frontmatter is invalid/);
    expect(message).toMatch(/description is required/);
    expect(message).toMatch(/lowercase letters, digits and hyphens/);
  });

  it('passes a valid skill tree', () => {
    expect(() => validateSkillFiles([{ relativePath: 'SKILL.md', content: skillMd(VALID) }])).not.toThrow();
  });

  it('enforces expectedName', () => {
    const files = [{ relativePath: 'SKILL.md', content: skillMd('name: demo\ndescription: A demo skill') }];
    expect(() => validateSkillFiles(files, { expectedName: 'scope-to-demo' })).toThrow(
      /name must match the skill directory/,
    );
  });
});
