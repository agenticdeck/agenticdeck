import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitService } from '@local-code/core';
import { computeLineHash, editFileTool, parseLineAnchor, readFileTool } from '../src/tools/file-tools.js';
import type { ToolContext } from '../src/tools/types.js';

const tmpDirs: string[] = [];

async function makeTempWorkspace(): Promise<{ dir: string; ctx: ToolContext }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-hashline-'));
  tmpDirs.push(dir);
  return {
    dir,
    ctx: {
      workspacePath: dir,
      sessionId: 's-hash',
      turnId: 't-hash',
      overflowDir: path.join(dir, '.overflow'),
      git: new GitService(),
    },
  };
}

function anchorOf(lines: string[], lineNumber: number): string {
  return `${lineNumber}:${computeLineHash(lines[lineNumber - 1])}`;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Hashline line-anchored editing', () => {
  it('computes deterministic 2-char hex hashes ignoring surrounding whitespace', () => {
    const h1 = computeLineHash('  const x = 1;');
    const h2 = computeLineHash('const x = 1;   ');
    const h3 = computeLineHash('const x = 2;');

    expect(h1).toMatch(/^[0-9a-f]{2}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(parseLineAnchor(`42:${h1}|`)).toEqual({ line: 42, hash: h1 });
    expect(parseLineAnchor('invalid')).toBeNull();
  });

  it('prefixes read_file lines with line:hash| anchors', async () => {
    const { dir, ctx } = await makeTempWorkspace();
    const content = 'alpha\n  beta\ngamma';
    await fs.writeFile(path.join(dir, 'sample.txt'), content, 'utf8');

    const res = await readFileTool.execute({ path: 'sample.txt' }, ctx, 'r1');
    expect(res.isError).toBeFalsy();
    const expectedLines = content.split('\n');
    expect(res.content).toContain(`1:${computeLineHash(expectedLines[0])}| alpha`);
    expect(res.content).toContain(`2:${computeLineHash(expectedLines[1])}|   beta`);
    expect(res.content).toContain(`3:${computeLineHash(expectedLines[2])}| gamma`);
  });

  it('replaces a single line and a line range using start_anchor/end_anchor', async () => {
    const { dir, ctx } = await makeTempWorkspace();
    const initial = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'];
    await fs.writeFile(path.join(dir, 'notes.txt'), initial.join('\n'), 'utf8');

    // Single-line replace
    const single = await editFileTool.execute(
      {
        path: 'notes.txt',
        start_anchor: anchorOf(initial, 2),
        new_text: 'LINE TWO',
      },
      ctx,
      'e1'
    );
    expect(single.isError).toBeFalsy();
    expect(single.diff).toContain('-line 2');
    expect(single.diff).toContain('+LINE TWO');

    // Range replace (lines 3..4)
    const afterSingle = ['line 1', 'LINE TWO', 'line 3', 'line 4', 'line 5'];
    const ranged = await editFileTool.execute(
      {
        path: 'notes.txt',
        start_anchor: anchorOf(afterSingle, 3),
        end_anchor: anchorOf(afterSingle, 4),
        new_text: 'replaced A\nreplaced B\nreplaced C',
      },
      ctx,
      'e2'
    );
    expect(ranged.isError).toBeFalsy();
    const disk = await fs.readFile(path.join(dir, 'notes.txt'), 'utf8');
    expect(disk).toBe('line 1\nLINE TWO\nreplaced A\nreplaced B\nreplaced C\nline 5');

    // Delete anchored line with empty new_text
    const afterRange = disk.split('\n');
    const del = await editFileTool.execute(
      {
        path: 'notes.txt',
        start_anchor: anchorOf(afterRange, 2),
        new_text: '',
      },
      ctx,
      'e3'
    );
    expect(del.isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, 'notes.txt'), 'utf8')).toBe(
      'line 1\nreplaced A\nreplaced B\nreplaced C\nline 5'
    );
  });

  it('rejects stale or out-of-range anchors and returns nearby current anchors', async () => {
    const { dir, ctx } = await makeTempWorkspace();
    const lines = ['first', 'second', 'third', 'fourth', 'fifth'];
    await fs.writeFile(path.join(dir, 'drift.txt'), lines.join('\n'), 'utf8');

    const badHash = computeLineHash('something else') === computeLineHash('third') ? 'ff' : computeLineHash('something else');
    const stale = await editFileTool.execute(
      {
        path: 'drift.txt',
        start_anchor: `3:${badHash}`,
        new_text: 'updated',
      },
      ctx,
      'e-stale'
    );
    expect(stale.isError).toBe(true);
    expect(stale.content).toMatch(/Stale anchor/i);
    expect(stale.content).toContain(`3:${computeLineHash('third')}| third`);
    expect(stale.content).toContain(`2:${computeLineHash('second')}| second`);

    // File must remain untouched
    expect(await fs.readFile(path.join(dir, 'drift.txt'), 'utf8')).toBe(lines.join('\n'));

    const oob = await editFileTool.execute(
      {
        path: 'drift.txt',
        start_anchor: '99:aa',
        new_text: 'nope',
      },
      ctx,
      'e-oob'
    );
    expect(oob.isError).toBe(true);
    expect(oob.content).toMatch(/only has 5 lines/i);
    expect(oob.content).toContain(`5:${computeLineHash('fifth')}| fifth`);
  });

  it('applies multiple anchored edits atomically in bottom-to-top order and rejects overlaps/partial drift', async () => {
    const { dir, ctx } = await makeTempWorkspace();
    const lines = ['a', 'b', 'c', 'd', 'e', 'f'];
    await fs.writeFile(path.join(dir, 'multi.txt'), lines.join('\n'), 'utf8');

    // Out-of-order hunks that also change line counts
    const multi = await editFileTool.execute(
      {
        path: 'multi.txt',
        edits: [
          { start_anchor: anchorOf(lines, 1), new_text: 'A1\nA2' },
          { start_anchor: anchorOf(lines, 5), end_anchor: anchorOf(lines, 6), new_text: 'EF' },
        ],
      },
      ctx,
      'e-multi'
    );
    expect(multi.isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, 'multi.txt'), 'utf8')).toBe('A1\nA2\nb\nc\nd\nEF');

    // Overlapping hunks rejected
    const current = (await fs.readFile(path.join(dir, 'multi.txt'), 'utf8')).split('\n');
    const overlap = await editFileTool.execute(
      {
        path: 'multi.txt',
        edits: [
          { start_anchor: anchorOf(current, 1), end_anchor: anchorOf(current, 3), new_text: 'x' },
          { start_anchor: anchorOf(current, 3), end_anchor: anchorOf(current, 4), new_text: 'y' },
        ],
      },
      ctx,
      'e-overlap'
    );
    expect(overlap.isError).toBe(true);
    expect(overlap.content).toMatch(/Overlapping/i);

    // One valid hunk + one stale hunk must apply neither
    const wrongHash = computeLineHash(current[3]) === '00' ? 'ff' : '00';
    const partial = await editFileTool.execute(
      {
        path: 'multi.txt',
        edits: [
          { start_anchor: anchorOf(current, 1), new_text: 'SHOULD_NOT_APPLY' },
          { start_anchor: `4:${wrongHash}`, new_text: 'bad' },
        ],
      },
      ctx,
      'e-partial'
    );
    expect(partial.isError).toBe(true);
    expect(await fs.readFile(path.join(dir, 'multi.txt'), 'utf8')).toBe('A1\nA2\nb\nc\nd\nEF');
  });

  it('keeps backward-compatible old_text/new_text and trimmed-line fuzzy fallback working', async () => {
    const { dir, ctx } = await makeTempWorkspace();
    await fs.writeFile(path.join(dir, 'compat.ts'), 'export function run() {\n  return 1;\n}\n', 'utf8');

    // Exact replace
    const exact = await editFileTool.execute(
      {
        path: 'compat.ts',
        old_text: '  return 1;',
        new_text: '  return 2;',
      },
      ctx,
      'e-exact'
    );
    expect(exact.isError).toBeFalsy();

    // Fuzzy indentation replace
    const fuzzy = await editFileTool.execute(
      {
        path: 'compat.ts',
        old_text: 'export function run() {\n      return 2;\n}',
        new_text: 'export function run() {\n  return 3;\n}',
      },
      ctx,
      'e-fuzzy'
    );
    expect(fuzzy.isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, 'compat.ts'), 'utf8')).toContain('return 3;');
  });
});
