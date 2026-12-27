import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitService, runGit } from '../src/git/git-service.js';

describe('default branch detection', () => {
  const git = new GitService();
  let dir: string;
  let origin: string;
  let clone: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-default-branch-'));
    origin = path.join(dir, 'origin.git');
    clone = path.join(dir, 'clone');
    await runGit(['init', '--bare', '-b', 'feature/first', origin], { cwd: dir });
    await runGit(['init', '-b', 'feature/first', clone], { cwd: dir });
    await runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'x'], { cwd: clone });
    await runGit(['remote', 'add', 'origin', origin], { cwd: clone });
    await runGit(['push', 'origin', 'feature/first', 'feature/first:main'], { cwd: clone });
    await runGit(['remote', 'set-head', 'origin', 'feature/first'], { cwd: clone });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('keeps the whole name of a branch that contains slashes', async () => {
    expect(await git.getDefaultBaseBranch(clone)).toBe('feature/first');
  });

  it('follows a default branch that changed on GitHub after a fetch', async () => {
    const { stdout } = await runGit(['--version'], { cwd: dir });
    const [major, minor] = (/(\d+)\.(\d+)/.exec(stdout) ?? []).slice(1).map(Number);
    await runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: origin });
    await git.fetchOrigin(clone);
    const followsHead = major > 2 || (major === 2 && minor >= 48);
    expect(await git.getDefaultBaseBranch(clone)).toBe(followsHead ? 'main' : 'feature/first');
  });
});
