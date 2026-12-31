import { describe, expect, it } from 'vitest';
import {
  MAX_GENERATED_PLAN_JOBS,
  parseJobBlocks,
  validateGeneratedJobList,
} from '../src/index.js';

function makeJobs(count: number, depFor?: (n: number) => string): string {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const note = depFor ? depFor(n) : n === 1 ? 'waits for: nothing' : `after Job ${n - 1}`;
    return `**Job ${n}: Step ${n} (${note})**\n\`\`\`text\nDo step ${n}.\n\`\`\``;
  }).join('\n\n');
}

describe('validateGeneratedJobList', () => {
  it('accepts a valid DAG and exposes MAX_GENERATED_PLAN_JOBS = 12', () => {
    expect(MAX_GENERATED_PLAN_JOBS).toBe(12);
    const reply = [
      '**Job 1: Core types (waits for: nothing; Model: Sonnet, Effort: medium)**',
      '```text',
      'Add core types.',
      '```',
      '',
      '**Job 2: Backend (after Job 1)**',
      '```text',
      'Add daemon route.',
      '```',
      '',
      '**Job 3: Frontend (after Job 1)**',
      '```text',
      'Add UI panel.',
      '```',
      '',
      '**Job 4: Integration (after Job 2 and 3)**',
      '```text',
      'Verify end-to-end.',
      '```',
    ].join('\n');

    const result = validateGeneratedJobList(reply);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.jobs.map((j) => [j.number, j.after])).toEqual([
      [1, []],
      [2, [1]],
      [3, [1]],
      [4, [2, 3]],
    ]);
  });

  it('rejects empty or unreadable job lists', () => {
    expect(validateGeneratedJobList('')).toEqual({
      ok: false,
      errors: [expect.objectContaining({ code: 'empty' })],
    });
    expect(validateGeneratedJobList('Just some prose with no job blocks.')).toEqual({
      ok: false,
      errors: [expect.objectContaining({ code: 'empty' })],
    });
  });

  it('rejects an unclosed code fence around a job block while keeping parseJobBlocks intact', () => {
    const reply = [
      '**Job 1: First (waits for: nothing)**',
      '```text',
      'Do first.',
      '```',
      '',
      '**Job 2: Unclosed (after Job 1)**',
      '```text',
      'Never closed',
    ].join('\n');

    // Manual parser still keeps the unclosed block
    expect(parseJobBlocks(reply)).toHaveLength(2);

    // Hands-off validator rejects it strictly
    const result = validateGeneratedJobList(reply);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'unclosed-fence', jobNumber: 2 })]),
    );
  });

  it('rejects duplicate job numbers', () => {
    const reply = [
      '**Job 1: First (waits for: nothing)**',
      '```text',
      'Do first.',
      '```',
      '',
      '**Job 1: Duplicate (waits for: nothing)**',
      '```text',
      'Do duplicate.',
      '```',
    ].join('\n');

    const result = validateGeneratedJobList(reply);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'duplicate-job-number', jobNumber: 1 })]),
    );
  });

  it('rejects unknown dependency references instead of falling back to earlier jobs', () => {
    const reply = [
      '**Job 1: First (waits for: nothing)**',
      '```text',
      'Do first.',
      '```',
      '',
      '**Job 2: Bad ref (after Job 1 and Job 99)**',
      '```text',
      'Wait for nonexistent job.',
      '```',
    ].join('\n');

    const result = validateGeneratedJobList(reply);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unknown-dependency', jobNumber: 2, dependency: 99 }),
      ]),
    );
  });

  it('rejects self-dependencies', () => {
    const reply = [
      '**Job 1: Self (after Job 1)**',
      '```text',
      'Impossible.',
      '```',
    ].join('\n');

    const result = validateGeneratedJobList(reply);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'self-dependency', jobNumber: 1, dependency: 1 }),
      ]),
    );
  });

  it('detects 2-node and 3-node circular dependency graphs', () => {
    const twoNode = [
      '**Job 1: A (after Job 2)**',
      '```text',
      'Do A.',
      '```',
      '',
      '**Job 2: B (after Job 1)**',
      '```text',
      'Do B.',
      '```',
    ].join('\n');

    const res2 = validateGeneratedJobList(twoNode);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.errors.some((e) => e.code === 'circular-dependency')).toBe(true);
    }

    const threeNode = [
      '**Job 1: A (after Job 3)**',
      '```text',
      'Do A.',
      '```',
      '',
      '**Job 2: B (after Job 1)**',
      '```text',
      'Do B.',
      '```',
      '',
      '**Job 3: C (after Job 2)**',
      '```text',
      'Do C.',
      '```',
    ].join('\n');

    const res3 = validateGeneratedJobList(threeNode);
    expect(res3.ok).toBe(false);
    if (!res3.ok) {
      expect(res3.errors.some((e) => e.code === 'circular-dependency')).toBe(true);
      expect(res3.errors[0]!.message).toContain('->');
    }
  });

  it('allows exactly 12 jobs and rejects 13 jobs by default (and respects custom maxJobs)', () => {
    const twelve = validateGeneratedJobList(makeJobs(12));
    expect(twelve.ok).toBe(true);
    if (twelve.ok) expect(twelve.jobs).toHaveLength(12);

    const thirteen = validateGeneratedJobList(makeJobs(13));
    expect(thirteen.ok).toBe(false);
    if (!thirteen.ok) {
      expect(thirteen.errors).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'too-many-jobs' })]),
      );
    }

    const custom = validateGeneratedJobList(makeJobs(4), { maxJobs: 3 });
    expect(custom.ok).toBe(false);
    if (!custom.ok) {
      expect(custom.errors).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'too-many-jobs' })]),
      );
    }
  });
});
