import { describe, expect, it } from 'vitest';
import { hasJobList, parseJobBlocks } from '../src/utils/job-blocks';

// Shaped like replies that follow the "Several big jobs" rule in AGENTS.md
const SPLIT_REPLY = `This has three large parts. Separate chats would probably use less quota and keep context cleaner, so here is the split:

**Job 1: Daemon job chains (start now)**
\`\`\`text
Build "Phase 10a: Job chains" in docs/ROADMAP.md (daemon only).
Read the GLOSSARY.md entries for Always push and Turn file tracking.
Out of scope: the UI.
Add tests in packages/daemon/test/job-chains.test.ts and run pnpm typecheck and pnpm test.
\`\`\`

**Job 2: Job chains UI (after Job 1)**
\`\`\`
Build the UI for "Phase 10: Job chains".
- A "Run as chain" button
- A dialog
\`\`\`

**Job 3: Docs and release — after Job 1 and Job 2**
\`\`\`text
Update GLOSSARY.md, then publish a release (minor bump).
\`\`\`

Jobs 2 and 3 can't run at the same time: they change the same files.`;

describe('parseJobBlocks', () => {
  it('reads numbered bold titles, dependency notes and code block prompts', () => {
    const jobs = parseJobBlocks(SPLIT_REPLY);
    expect(jobs).toHaveLength(3);
    expect(jobs[0]).toMatchObject({ number: 1, title: 'Daemon job chains', after: [], afterNote: 'start now' });
    expect(jobs[0]!.prompt.split('\n')[0]).toBe('Build "Phase 10a: Job chains" in docs/ROADMAP.md (daemon only).');
    expect(jobs[0]!.prompt.endsWith('run pnpm typecheck and pnpm test.')).toBe(true);
    expect(jobs[1]).toMatchObject({ number: 2, title: 'Job chains UI', after: [1], afterNote: 'after Job 1' });
    expect(jobs[1]!.prompt).toBe('Build the UI for "Phase 10: Job chains".\n- A "Run as chain" button\n- A dialog');
    expect(jobs[2]).toMatchObject({ number: 3, title: 'Docs and release', after: [1, 2] });
    expect(hasJobList(SPLIT_REPLY)).toBe(true);
  });

  it('accepts list-numbered titles, headings and "waits for" notes', () => {
    const reply = [
      '1. **Phase 1a: slash commands** (start now)',
      '',
      '```',
      'Do the slash commands.',
      '```',
      '',
      '2. **Phase 1b: plan panel** (waits for Job 1)',
      '```md',
      'Do the plan panel.',
      '```',
      '',
      '### Job 3 - Re-run tests',
      '```',
      'Run everything.',
      '```',
    ].join('\n');
    const jobs = parseJobBlocks(reply);
    expect(jobs.map((j) => [j.number, j.title, j.after])).toEqual([
      [1, 'Phase 1a: slash commands', []],
      [2, 'Phase 1b: plan panel', [1]],
      [3, 'Re-run tests', [1, 2]],
    ]);
  });

  it('keeps nested code blocks inside a longer fence', () => {
    const reply = [
      '**Job 1: Write the script**',
      '````text',
      'Create this file:',
      '```ts',
      'export const x = 1;',
      '```',
      '````',
      '**Job 2: Test it (after Job 1)**',
      '~~~',
      'Run the tests.',
      '~~~',
    ].join('\n');
    const jobs = parseJobBlocks(reply);
    expect(jobs).toHaveLength(2);
    expect(jobs[0]!.prompt).toBe('Create this file:\n```ts\nexport const x = 1;\n```');
    expect(jobs[1]!.after).toEqual([1]);
  });

  it('ignores code blocks without a numbered bold title', () => {
    const reply = [
      'Run this:',
      '```bash',
      'pnpm test',
      '```',
      '**Example output**',
      '```',
      '0 failed',
      '```',
      '**Job 1: Only job**',
      '```',
      'Do it.',
      '```',
    ].join('\n');
    expect(parseJobBlocks(reply).map((j) => j.title)).toEqual(['Only job']);
    expect(hasJobList(reply)).toBe(false);
  });

  it("doesn't take the number from the dependency note", () => {
    const reply = ['**Build the UI (after Job 1)**', '```', 'x', '```'].join('\n');
    // "after Job 1" is a dependency, not the job's own number
    expect(parseJobBlocks(reply)).toEqual([]);
  });

  it('skips empty code blocks, handles CRLF and an unclosed last fence', () => {
    const reply = '**Job 1: Empty**\r\n```\r\n```\r\n**Job 2: A**\r\n```\r\nfirst\r\n```\r\n**Job 3: B**\r\n```\r\nlast';
    const jobs = parseJobBlocks(reply);
    expect(jobs.map((j) => [j.number, j.prompt])).toEqual([
      [2, 'first'],
      [3, 'last'],
    ]);
  });

  it('falls back to "Job N" when the title is only a number', () => {
    const jobs = parseJobBlocks('**Job 4**\n```\nx\n```\n**Job 5:** (after Job 4)\n```\ny\n```');
    expect(jobs.map((j) => [j.title, j.after])).toEqual([
      ['Job 4', []],
      ['Job 5', [4]],
    ]);
  });

  it('parses proposed model and effort from title notes and metadata lines', () => {
    const reply = [
      '**Job 1: Core parser (start now; Model: Opus, Effort: high)**',
      '```text',
      'Build the parser.',
      '```',
      '',
      '**Job 2: Build the UI (after Job 1; Model: Sonnet, Effort: medium)**',
      '```text',
      'Build the UI.',
      '```',
      '',
      '**Job 3: Docs and cleanup (Model: Haiku, Effort: lowest)**',
      '```text',
      'Update docs.',
      '```',
      '',
      '**Job 4: Hard bug — after Job 2; Model: claude-opus-5-5, Effort: extra high**',
      '```text',
      'Fix the race.',
      '```',
      '',
      '**Job 5: Model picker UI (after Job 3)**',
      'Model: Gemini Neon (High) | Effort: xhigh',
      '```text',
      'Wire the picker.',
      '```',
    ].join('\n');

    const jobs = parseJobBlocks(reply);
    expect(jobs).toHaveLength(5);
    expect(jobs[0]).toMatchObject({
      number: 1,
      title: 'Core parser',
      after: [],
      afterNote: 'start now',
      proposedModel: 'Opus',
      proposedEffort: 'high',
    });
    expect(jobs[1]).toMatchObject({
      number: 2,
      title: 'Build the UI',
      after: [1],
      afterNote: 'after Job 1',
      proposedModel: 'Sonnet',
      proposedEffort: 'medium',
    });
    expect(jobs[2]).toMatchObject({
      number: 3,
      title: 'Docs and cleanup',
      after: [1, 2],
      afterNote: null,
      proposedModel: 'Haiku',
      proposedEffort: 'none',
    });
    expect(jobs[3]).toMatchObject({
      number: 4,
      title: 'Hard bug',
      after: [2],
      afterNote: 'after Job 2',
      proposedModel: 'claude-opus-5-5',
      proposedEffort: 'xhigh',
    });
    expect(jobs[4]).toMatchObject({
      number: 5,
      title: 'Model picker UI',
      after: [3],
      afterNote: 'after Job 3',
      proposedModel: 'Gemini Neon (High)',
      proposedEffort: 'xhigh',
    });
  });

  it('does not misread the word "Model" in a job title as a model proposal', () => {
    const reply = [
      '**Job 1: Model picker dialog**',
      '```',
      'Build it.',
      '```',
      '**Job 2: Tests (after Job 1)**',
      '```',
      'Test it.',
      '```',
    ].join('\n');
    const jobs = parseJobBlocks(reply);
    expect(jobs[0]).toMatchObject({ title: 'Model picker dialog', proposedModel: null, proposedEffort: null });
    expect(jobs[1]).toMatchObject({ title: 'Tests', proposedModel: null, proposedEffort: null });
  });

  it('parses CLI flag metadata lines, inline CLI flags, and bare "(after N)" dependencies', () => {
    const reply = [
      "**1. Show the coordinates you're looking at (do this first; job 9 needs it)**",
      '`claude --model sonnet --effort medium`',
      '```',
      'Add a coordinates readout.',
      '```',
      '',
      '**2. Bushes: shrinking, variety, clumps (after 1)**',
      '`claude --model opus --effort high`',
      '```',
      'Fix bushes.',
      '```',
      '',
      '**3. Destination names** `claude --model sonnet --effort medium`',
      '```',
      'Remove old city names.',
      '```',
      '',
      '### 4. River flowing away from the ocean (after 1 and 2; add the coordinates first) `agy --model "Gemini Neon (High)" --effort xhigh`',
      '```',
      'Fix the river.',
      '```',
    ].join('\n');

    const jobs = parseJobBlocks(reply);
    expect(hasJobList(reply)).toBe(true);
    expect(jobs).toHaveLength(4);
    expect(jobs[0]).toMatchObject({
      number: 1,
      title: "Show the coordinates you're looking at",
      after: [],
      proposedModel: 'sonnet',
      proposedEffort: 'medium',
    });
    expect(jobs[1]).toMatchObject({
      number: 2,
      title: 'Bushes: shrinking, variety, clumps',
      after: [1],
      afterNote: 'after 1',
      proposedModel: 'opus',
      proposedEffort: 'high',
    });
    expect(jobs[2]).toMatchObject({
      number: 3,
      title: 'Destination names',
      after: [1, 2],
      proposedModel: 'sonnet',
      proposedEffort: 'medium',
    });
    expect(jobs[3]).toMatchObject({
      number: 4,
      title: 'River flowing away from the ocean',
      after: [1, 2],
      proposedModel: 'Gemini Neon (High)',
      proposedEffort: 'xhigh',
    });
  });
});

describe('job dependencies', () => {
  const list = (...notes: string[]) =>
    parseJobBlocks(
      notes.map((note, i) => `**Job ${i + 1}: Thing${note ? ` (${note})` : ''}**\n\`\`\`\nx\n\`\`\``).join('\n\n')
    );
  const fourth = (note: string) => list('waits for: nothing', 'after Job 1', 'after Job 1', note)[3]!.after;

  it('reads lists, ranges and references to earlier jobs', () => {
    expect(fourth('after Job 1 and 2')).toEqual([1, 2]);
    expect(fourth('after Jobs 1-3')).toEqual([1, 2, 3]);
    expect(fourth('after Jobs 1 to 3')).toEqual([1, 2, 3]);
    expect(fourth('waits for: Job 2')).toEqual([2]);
    expect(fourth('after all previous jobs')).toEqual([1, 2, 3]);
    expect(fourth('after the previous job')).toEqual([3]);
  });

  it('runs a job early only when the note says so', () => {
    expect(fourth('waits for: nothing')).toEqual([]);
    expect(fourth('can run with Job 3')).toEqual([]);
  });

  it('waits for every earlier job when the note is missing or unclear', () => {
    expect(fourth('')).toEqual([1, 2, 3]);
    expect(fourth('after the UI work')).toEqual([1, 2, 3]);
    expect(fourth('after Job 9')).toEqual([1, 2, 3]);
  });

  it('keeps a list without any note free of dependencies, and cleans "waits for" from titles', () => {
    expect(list('', '').map((j) => j.after)).toEqual([[], []]);
  });
});
