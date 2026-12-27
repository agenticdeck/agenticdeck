import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProjectInstructions,
  DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS,
  loadProjectInstructions,
  loadProjectInstructionsDetailed,
  MAX_PROJECT_INSTRUCTION_CHARS,
  MIN_PROJECT_INSTRUCTION_CHARS,
  projectInstructionsMaxChars,
  type ProjectInstructionFileInfo,
} from '../src/context/system-prompts.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-instr-'));
  tmpDirs.push(d);
  return d;
}

function file(name: ProjectInstructionFileInfo['name'], content: string): ProjectInstructionFileInfo {
  return { name, exists: true, content };
}

describe('projectInstructionsMaxChars', () => {
  it('falls back to default 18k when context window is missing or invalid', () => {
    expect(projectInstructionsMaxChars()).toBe(DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS);
    expect(projectInstructionsMaxChars(0)).toBe(DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS);
    expect(projectInstructionsMaxChars(-100)).toBe(DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS);
    expect(projectInstructionsMaxChars(Number.NaN)).toBe(DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS);
  });

  it('scales with context window and clamps to min/max bounds', () => {
    expect(projectInstructionsMaxChars(4096)).toBe(MIN_PROJECT_INSTRUCTION_CHARS);
    expect(projectInstructionsMaxChars(8192)).toBe(4669);
    expect(projectInstructionsMaxChars(16384)).toBe(9338);
    expect(projectInstructionsMaxChars(32768)).toBe(18677);
    expect(projectInstructionsMaxChars(131072)).toBe(MAX_PROJECT_INSTRUCTION_CHARS);
  });
});

describe('buildProjectInstructions', () => {
  it('returns null text when no instruction files have content', () => {
    const result = buildProjectInstructions([
      { name: 'AGENTS.md', exists: false, content: '' },
      file('CLAUDE.md', '   \n  '),
    ]);
    expect(result.text).toBeNull();
    expect(result.truncated).toBe(false);
    expect(result.omittedSections).toEqual([]);
  });

  it('returns full text without truncation when within adaptive limit', () => {
    const body = ['# Rules', 'Rule A.', '## Testing', 'Run vitest.'].join('\n\n');
    const result = buildProjectInstructions([file('AGENTS.md', body)], { maxContextTokens: 32768 });
    expect(result.truncated).toBe(false);
    expect(result.omittedSections).toEqual([]);
    expect(result.text).toBe(`## AGENTS.md\n${body}`);
    expect(result.limitChars).toBe(18677);
  });

  it('cuts at section boundaries and names omitted sections in the note', () => {
    const section = (title: string, size: number) => `## ${title}\n${'a'.repeat(size)}`;
    const content = [
      section('Overview', 1200),
      section('Testing', 1200),
      section('Local builds', 1200),
      section('Releases', 1200),
    ].join('\n\n');

    const result = buildProjectInstructions([file('AGENTS.md', content)], {
      maxChars: 3000,
      maxContextTokens: 8192,
    });

    expect(result.truncated).toBe(true);
    expect(result.partialSection).toBeUndefined();
    expect(result.text).toContain('## Overview');
    expect(result.text).toContain('## Testing');
    expect(result.text).not.toContain('## Local builds');
    expect(result.text).not.toContain('## Releases');
    expect(result.omittedSections).toEqual(['Local builds', 'Releases']);
    expect(result.text).toContain('omitted sections: Local builds, Releases');
    expect(result.text).toContain('context window: 8,192 tokens');
    expect(result.text!.length).toBeLessThanOrEqual(3000);
  });

  it('does not treat headings inside fenced code blocks as section boundaries', () => {
    const content = [
      '## Setup',
      '```bash',
      '# Not a heading',
      '## Also not a heading',
      'echo hello',
      '```',
      'Still in setup.',
      '## Deploy',
      'd'.repeat(1500),
    ].join('\n');

    const result = buildProjectInstructions([file('AGENTS.md', content)], { maxChars: 600 });
    expect(result.truncated).toBe(true);
    expect(result.omittedSections).toEqual(['Deploy']);
    expect(result.text).toContain('# Not a heading');
    expect(result.text).toContain('## Also not a heading');
    expect(result.text).toContain('Still in setup.');
    expect(result.text).not.toContain('d'.repeat(50));
  });

  it('deduplicates identical files and qualifies section labels across multiple files', () => {
    const shared = '## Alpha\n' + 'x'.repeat(300);
    const second = '## Beta\n' + 'y'.repeat(1000) + '\n\n## Gamma\n' + 'z'.repeat(1000);
    const result = buildProjectInstructions(
      [file('AGENTS.md', shared), file('CLAUDE.md', shared), file('.claude/CLAUDE.md', second)],
      { maxChars: 600 }
    );
    expect(result.truncated).toBe(true);
    expect(result.text).toContain('## AGENTS.md');
    expect(result.text).not.toContain('## CLAUDE.md');
    expect(result.omittedSections).toEqual(['.claude/CLAUDE.md: Beta', '.claude/CLAUDE.md: Gamma']);
  });

  it('falls back to a paragraph/line cut when the very first section exceeds the limit', () => {
    const para = 'Sentence describing rule one. '.repeat(25).trim();
    const content = [
      `## Huge`,
      para,
      para,
      para,
      '## Trailing',
      'Keep this name in omitted list.',
    ].join('\n\n');

    const result = buildProjectInstructions([file('AGENTS.md', content)], { maxChars: 1200 });
    expect(result.truncated).toBe(true);
    expect(result.partialSection).toBe('Huge');
    expect(result.omittedSections).toEqual(['Trailing']);
    expect(result.text).toContain('partial: Huge');
    expect(result.text).toContain('omitted sections: Trailing');
    // Ends on a clean paragraph break (no cut inside the word "Sentence")
    const bodyPart = result.text!.split('\n\n[...')[0];
    expect(bodyPart.endsWith('.')).toBe(true);
  });

  it('caps listed omitted sections at 20 with (+N more)', () => {
    const sections = Array.from({ length: 24 }, (_, i) => `## Sec ${i + 1}\n${'w'.repeat(200)}`).join('\n\n');
    const result = buildProjectInstructions([file('AGENTS.md', sections)], { maxChars: 700 });
    expect(result.truncated).toBe(true);
    expect(result.omittedSections.length).toBeGreaterThan(20);
    expect(result.text).toMatch(/\(\+\d+ more\)/);
  });

  it('loads from disk with loadProjectInstructionsDetailed and loadProjectInstructions', async () => {
    const dir = await tempDir();
    const content = `## First\n${'a'.repeat(500)}\n\n## Second\n${'b'.repeat(500)}`;
    await fs.writeFile(path.join(dir, 'AGENTS.md'), content);

    const detailed = await loadProjectInstructionsDetailed(dir, { maxChars: 700 });
    expect(detailed.truncated).toBe(true);
    expect(detailed.omittedSections).toEqual(['Second']);

    const plain = await loadProjectInstructions(dir, { maxChars: 700 });
    expect(plain).toBe(detailed.text);
  });
});
