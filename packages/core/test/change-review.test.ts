import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChangeReviewConflictError,
  CheckpointManager,
  getChangeReview,
  parseFilePatch,
  rejectChange,
  revertHunkInText,
} from '../src/index.js';

const tmpDirs: string[] = [];

const ORIGINAL = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-review-'));
  tmpDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@local.dev'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'a.txt'), ORIGINAL);
  await fs.writeFile(path.join(dir, 'gone.txt'), 'keep me\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length) await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
});

async function checkpoint(dir: string): Promise<string> {
  const cp = await new CheckpointManager().createCheckpoint(dir, 'sess', 'turn');
  return cp!.commitSha;
}

describe('Change review', () => {
  it('lists modified, added and deleted files with hunks since the checkpoint', async () => {
    const dir = await makeRepo();
    const sha = await checkpoint(dir);
    const edited = ORIGINAL.replace('line 2\n', 'line two\n').replace('line 18\n', 'line eighteen\n');
    await fs.writeFile(path.join(dir, 'a.txt'), edited);
    await fs.writeFile(path.join(dir, 'new file.txt'), 'brand new\n');
    await fs.unlink(path.join(dir, 'gone.txt'));

    const review = await getChangeReview(dir, sha);
    const byPath = Object.fromEntries(review.files.map((f) => [f.path, f]));
    expect(Object.keys(byPath).sort()).toEqual(['a.txt', 'gone.txt', 'new file.txt']);
    expect(byPath['a.txt'].status).toBe('modified');
    expect(byPath['a.txt'].hunks).toHaveLength(2);
    expect(byPath['a.txt'].additions).toBe(2);
    expect(byPath['new file.txt'].status).toBe('added');
    expect(byPath['gone.txt'].status).toBe('deleted');
    expect(review.truncated).toBe(false);
  });

  it('rejects one hunk and keeps the other', async () => {
    const dir = await makeRepo();
    const sha = await checkpoint(dir);
    await fs.writeFile(
      path.join(dir, 'a.txt'),
      ORIGINAL.replace('line 2\n', 'line two\n').replace('line 18\n', 'line eighteen\n')
    );
    const [file] = (await getChangeReview(dir, sha)).files;
    await rejectChange(dir, sha, { path: 'a.txt', hunkId: file.hunks[0].id });

    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe(ORIGINAL.replace('line 18\n', 'line eighteen\n'));
    const after = await getChangeReview(dir, sha);
    expect(after.files[0].hunks).toHaveLength(1);
    expect(after.files[0].hunks[0].id).toBe(file.hunks[1].id);
  });

  it('rejects whole files: new files are removed, deleted files come back', async () => {
    const dir = await makeRepo();
    const sha = await checkpoint(dir);
    await fs.writeFile(path.join(dir, 'new.txt'), 'x\n');
    await fs.unlink(path.join(dir, 'gone.txt'));
    await fs.writeFile(path.join(dir, 'a.txt'), 'rewritten\n');

    await rejectChange(dir, sha, { path: 'new.txt' });
    await rejectChange(dir, sha, { path: 'gone.txt' });
    await rejectChange(dir, sha, { path: 'a.txt' });

    await expect(fs.stat(path.join(dir, 'new.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, 'gone.txt'), 'utf8')).toBe('keep me\n');
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe(ORIGINAL);
    expect((await getChangeReview(dir, sha)).files).toEqual([]);
  });

  it('refuses a stale hunk instead of guessing', async () => {
    const dir = await makeRepo();
    const sha = await checkpoint(dir);
    await fs.writeFile(path.join(dir, 'a.txt'), ORIGINAL.replace('line 2\n', 'line two\n'));
    const [file] = (await getChangeReview(dir, sha)).files;
    await fs.writeFile(path.join(dir, 'a.txt'), ORIGINAL.replace('line 2\n', 'line TWO\n'));
    await expect(rejectChange(dir, sha, { path: 'a.txt', hunkId: file.hunks[0].id })).rejects.toBeInstanceOf(
      ChangeReviewConflictError
    );
  });

  it('refuses paths outside the workspace', async () => {
    const dir = await makeRepo();
    const sha = await checkpoint(dir);
    await expect(rejectChange(dir, sha, { path: '../evil.txt' })).rejects.toThrow();
  });
});

describe('revertHunkInText', () => {
  it('keeps CRLF line endings and handles a missing final newline', () => {
    const patch = [
      'diff --git a/f b/f',
      '--- a/f',
      '+++ b/f',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-two',
      '\\ No newline at end of file',
      '+TWO',
    ].join('\n');
    const { hunks } = parseFilePatch('f', patch);
    expect(revertHunkInText('one\r\nTWO\r\n', hunks[0])).toBe('one\r\ntwo');
  });

  it('reverts a pure insertion', () => {
    const { hunks } = parseFilePatch('f', '@@ -1,0 +2,1 @@\n+inserted\n');
    expect(revertHunkInText('a\ninserted\nb\n', hunks[0])).toBe('a\nb\n');
  });

  it('marks binary patches', () => {
    expect(parseFilePatch('img.png', 'Binary files a/img.png and b/img.png differ\n').binary).toBe(true);
  });
});
