import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyProjectPlanPhaseStatus,
  parseProjectPlan,
  ProjectPlanWriteError,
  readProjectPlanFile,
  setProjectPlanPhaseStatus,
} from '../src/index.js';

const PLAN = `# Plan: Offline mode

The app works without a connection and syncs when it is back.

## Phases

### P1: Local cache

- Status: done (2027-01-04, 1a2b3c4)
- Continue: always

**Goal:** Reads work offline.

**Scope:** Cache layer and its settings. Not in this phase: writes.

**Done when:**

- P1-C1 [auto]: \`pnpm vitest run packages/core/test/cache.test.ts\`
- P1-C2 [review]: Every read path goes through the cache.
- P1-C3 [you, blocking]: Turn Wi-Fi off, open the app, and see yesterday's notes.

### P2: Offline writes

- Status: open
`;

const crlf = (text: string) => text.replace(/\n/g, '\r\n');
const done = { state: 'done', date: '2027-02-01', commit: 'abc1234' } as const;
const issues = (text: string) =>
  parseProjectPlan(text).errors.map((error) => [error.code, error.line]);
const phases = (body: string) => `# Plan: X\n\n## Phases\n\n${body}`;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function planFile(content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-plan-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'offline.md');
  fs.writeFileSync(file, content);
  return file;
}

function writeErrorCode(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof ProjectPlanWriteError) return error.code;
    throw error;
  }
  return undefined;
}

describe('parseProjectPlan', () => {
  it.each([
    ['LF', PLAN],
    ['CRLF', crlf(PLAN)],
    ['BOM', `\uFEFF${PLAN}`],
  ])('reads a whole plan (%s)', (_name, text) => {
    const plan = parseProjectPlan(text);
    expect(plan.errors).toEqual([]);
    expect(plan.title).toBe('Offline mode');
    expect(plan.intro).toBe('The app works without a connection and syncs when it is back.');
    expect(plan.phases.map((phase) => [phase.id, phase.title, phase.line])).toEqual([
      ['P1', 'Local cache', 7],
      ['P2', 'Offline writes', 22],
    ]);
    const [first, second] = plan.phases;
    expect(first).toMatchObject({
      status: { state: 'done', date: '2027-01-04', commit: '1a2b3c4' },
      continueMode: 'always',
      goal: 'Reads work offline.',
      scope: 'Cache layer and its settings. Not in this phase: writes.',
    });
    expect(first!.checks).toEqual([
      {
        id: 'P1-C1',
        kind: 'auto',
        blocking: false,
        text: '`pnpm vitest run packages/core/test/cache.test.ts`',
        command: 'pnpm vitest run packages/core/test/cache.test.ts',
        line: 18,
      },
      {
        id: 'P1-C2',
        kind: 'review',
        blocking: false,
        text: 'Every read path goes through the cache.',
        line: 19,
      },
      expect.objectContaining({ id: 'P1-C3', kind: 'you', blocking: true }),
    ]);
    expect(second).toMatchObject({
      status: { state: 'open' },
      continueMode: 'when-clean',
      checks: [],
    });
  });

  it('keeps unknown text for agents', () => {
    const plan = parseProjectPlan(
      phases(
        '### P1: One\n\n**Goal:** First line\nsecond line.\n\n**Risks:** Slow disks.\n\n' +
          '#### Detail\n\n- P1-C1 [review]: Works\n  on both systems.\n\n## Later\n\nIdeas.\n',
      ),
    );
    expect(plan.errors).toEqual([]);
    expect(plan.phases[0]!.goal).toBe('First line\nsecond line.');
    expect(plan.phases[0]!.text).toContain('**Risks:** Slow disks.');
    expect(plan.phases[0]!.text).toContain('#### Detail');
    expect(plan.phases[0]!.checks[0]!.text).toBe('Works\non both systems.');
    expect(plan.notes).toBe('## Later\n\nIdeas.');
  });

  it('ignores structure inside code blocks', () => {
    const plan = parseProjectPlan(
      phases('### P1: One\n\n```md\n### P2: Example\n- Status: done\n- P1-C1 [auto]: none\n```\n'),
    );
    expect(plan.errors).toEqual([]);
    expect(plan.phases).toHaveLength(1);
    expect(plan.phases[0]!.status).toEqual({ state: 'open' });
    expect(plan.phases[0]!.checks).toEqual([]);
  });
});

describe('plan validation', () => {
  it('reports duplicate phase and check ids on the second use', () => {
    const text = phases(
      '### P1: One\n\n- P1-C1 [review]: a\n- P1-C1 [review]: b\n\n### P1: Again\n',
    );
    expect(issues(text)).toEqual([
      ['duplicate-check-id', 8],
      ['duplicate-phase-id', 10],
    ]);
    expect(parseProjectPlan(text).phases).toHaveLength(2);
  });

  it('reports a plan without phases', () => {
    expect(issues('# Plan: X\n\n## Phases\n\nNothing yet.\n')).toEqual([['no-phases', 3]]);
    expect(issues('')).toEqual([['no-phases', 1]]);
  });

  it.each([
    'Run the tests.',
    '',
    '``',
    'Run `pnpm test` twice.',
    '`pnpm test` and `pnpm typecheck`',
  ])('reports an auto check without one command: "%s"', (value) => {
    const text = phases(`### P1: One\n\n- P1-C1 [auto]: ${value}\n`);
    expect(issues(text)).toEqual([['auto-without-command', 7]]);
    expect(parseProjectPlan(text).phases[0]!.checks[0]!.command).toBeUndefined();
  });

  it.each([
    ['- P1-C1 [manual]: x', 'invalid-check'],
    ['- P1-C1 [auto, blocking]: `x`', 'invalid-check'],
    ['- P1-C1: x', 'invalid-check'],
    ['- Status: finished', 'invalid-status'],
    ['- Continue: never', 'invalid-continue'],
  ])('does not silently drop "%s"', (line, code) => {
    expect(issues(phases(`### P1: One\n\n${line}\n`))).toEqual([[code, 7]]);
  });

  it('reports repeated fields, mistyped headings and unclosed code blocks', () => {
    expect(issues(phases('### P1: One\n- Status: open\n- Status: done\n'))).toEqual([
      ['duplicate-field', 7],
    ]);
    expect(issues(phases('### P1: One\n\n### P2 - Two\n'))).toEqual([['invalid-phase-heading', 7]]);
    expect(issues(phases('### P1: One\n\n```\n### P2: Two\n'))).toEqual([['unclosed-fence', 7]]);
  });
});

describe('applyProjectPlanPhaseStatus', () => {
  it.each([
    ['LF', PLAN],
    ['CRLF', crlf(PLAN)],
    ['BOM and no final newline', `\uFEFF${PLAN.trimEnd()}`],
  ])('changes only the status line (%s)', (_name, text) => {
    expect(applyProjectPlanPhaseStatus(text, 'P2', done)).toBe(
      text.replace('- Status: open', '- Status: done (2027-02-01, abc1234)'),
    );
    expect(applyProjectPlanPhaseStatus(text, 'P1', { state: 'skipped', date: '2027-02-01' })).toBe(
      text.replace('done (2027-01-04, 1a2b3c4)', 'skipped (2027-02-01)'),
    );
  });

  it('keeps mixed line endings', () => {
    const text = phases('### P1: One\r\n- Status: open\n\r\ntext\r');
    expect(applyProjectPlanPhaseStatus(text, 'P1', done)).toBe(
      text.replace('Status: open', 'Status: done (2027-02-01, abc1234)'),
    );
  });

  it.each([
    ['before the Continue line', '### P1: One\n\n- Continue: wait\n', '### P1: One\n\n- Status: open\n- Continue: wait\n'],
    ['before a blank line', '### P1: One\n\n**Goal:** g\n', '### P1: One\n- Status: open\n\n**Goal:** g\n'],
    ['apart from following text', '### P1: One\n**Goal:** g\n', '### P1: One\n- Status: open\n\n**Goal:** g\n'],
    ['after a last-line heading', '### P1: One', '### P1: One\n- Status: open'],
    ['under a heading ending the file', '### P1: One\n', '### P1: One\n- Status: open\n'],
  ])('adds a missing status line %s', (_name, before, after) => {
    for (const convert of [(text: string) => text, crlf]) {
      const updated = applyProjectPlanPhaseStatus(convert(phases(before)), 'P1', { state: 'open' });
      expect(updated).toBe(convert(phases(after)));
      expect(parseProjectPlan(updated).phases[0]!.statusLine).toBeDefined();
    }
  });

  it('refuses an unknown or ambiguous phase and an unsafe value', () => {
    const code = (text: string, id: string, status = done as Parameters<typeof applyProjectPlanPhaseStatus>[2]) =>
      writeErrorCode(() => applyProjectPlanPhaseStatus(text, id, status));
    expect(code(PLAN, 'P9')).toBe('unknown-phase');
    expect(code(phases('### P1: a\n### P1: b\n'), 'P1')).toBe('ambiguous');
    expect(code(phases('### P1: a\n- Status: open\n- Status: open\n'), 'P1')).toBe('ambiguous');
    expect(code(phases('### P1: a\n- status: open\n- status: open\n'), 'P1')).toBe('ambiguous');
    expect(code(PLAN, 'P2', { state: 'done', date: '2027-02-01\n### P3', commit: 'abc1234' })).toBe(
      'invalid-status',
    );
    expect(code(PLAN, 'P2', { state: 'done', commit: 'abc1234' })).toBe('invalid-status');
  });
});

describe('setProjectPlanPhaseStatus', () => {
  it('writes a CRLF file and returns the new revision', () => {
    const file = planFile(crlf(PLAN));
    const { revision } = readProjectPlanFile(file);
    const result = setProjectPlanPhaseStatus(file, 'P2', done, revision);
    expect(fs.readFileSync(file, 'utf8')).toBe(
      crlf(PLAN).replace('- Status: open', '- Status: done (2027-02-01, abc1234)'),
    );
    expect(result.revision).toBe(readProjectPlanFile(file).revision);
    expect(result.plan.phases[1]!.status).toEqual(done);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['offline.md']);
  });

  it('refuses a file that changed or disappeared since it was read', () => {
    const file = planFile(PLAN);
    const { revision } = readProjectPlanFile(file);
    const edited = crlf(PLAN);
    fs.writeFileSync(file, edited);
    const set = () => setProjectPlanPhaseStatus(file, 'P2', done, revision);
    expect(writeErrorCode(set)).toBe('stale');
    expect(fs.readFileSync(file, 'utf8')).toBe(edited);
    fs.rmSync(file);
    expect(writeErrorCode(set)).toBe('stale');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses to rewrite a file that is not UTF-8', () => {
    const bytes = Buffer.concat([Buffer.from(PLAN), Buffer.from([0xe9, 0x0a])]);
    const file = planFile(bytes);
    const { revision } = readProjectPlanFile(file);
    expect(writeErrorCode(() => setProjectPlanPhaseStatus(file, 'P2', done, revision))).toBe(
      'encoding',
    );
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });
});
