import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveWorkspacePath } from '../src/tools/types.js';

let root: string;
let ws: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-links-'));
  ws = path.join(root, 'ws');
  await fs.mkdir(path.join(ws, 'real'), { recursive: true });
  await fs.writeFile(path.join(root, 'secret.txt'), 'secret');
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// Creating links needs special rights on Windows
describe.skipIf(process.platform === 'win32')('workspace boundary and links', () => {
  it('refuses links that lead out of the folder, also for files that do not exist yet', async () => {
    await fs.symlink(root, path.join(ws, 'out'));
    await fs.symlink(path.join(root, 'secret.txt'), path.join(ws, 'notes.txt'));
    await fs.symlink(path.join(root, 'new.txt'), path.join(ws, 'dangling.txt'));
    for (const p of ['out/secret.txt', 'out/new/file.txt', 'notes.txt', 'dangling.txt', '../secret.txt']) {
      expect(() => resolveWorkspacePath(ws, p), p).toThrow(/boundary/);
    }
  });

  it('allows links inside the folder, new files, and a workspace opened through a link', async () => {
    await fs.symlink(path.join(ws, 'real'), path.join(ws, 'inside'));
    expect(resolveWorkspacePath(ws, 'inside/a.txt').relPath).toBe(path.join('inside', 'a.txt'));
    expect(resolveWorkspacePath(ws, 'new/deep/file.txt').relPath).toBe(path.join('new', 'deep', 'file.txt'));
    await fs.symlink(ws, path.join(root, 'alias'));
    expect(resolveWorkspacePath(path.join(root, 'alias'), 'real/x.txt').relPath).toBe(path.join('real', 'x.txt'));
  });

  it('ends on a link that points to itself', async () => {
    await fs.symlink('loop', path.join(ws, 'loop'));
    expect(() => resolveWorkspacePath(ws, 'loop/x')).toThrow(/Too many links/);
  });
});
