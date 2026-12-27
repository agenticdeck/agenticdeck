import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CheckpointManager,
  editFileTool,
  GitService,
  parseGitHubRemote,
  readFileTool,
  resolveWorkspacePath,
  writeFileTool,
} from '@local-code/core';

const tmpDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-test-'));
  tmpDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@local.dev'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'hello.ts'), 'export function greet() {\n  return "hi";\n}\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('File tools & path boundary', () => {
  it('blocks paths escaping the workspace boundary', () => {
    expect(() => resolveWorkspacePath('/tmp/project', '../../etc/passwd')).toThrow(/escapes/);
  });

  it('supports exact and whitespace-fuzzy edit_file with unified diff', async () => {
    const repo = await makeTempGitRepo();
    const git = new GitService();
    const ctx = {
      workspacePath: repo,
      sessionId: 's1',
      turnId: 't1',
      overflowDir: path.join(repo, '.tmp'),
      git,
    };

    // Fuzzy indentation match (4 spaces vs 2 spaces in file)
    const editRes = await editFileTool.execute(
      {
        path: 'hello.ts',
        old_text: 'export function greet() {\n    return "hi";\n}',
        new_text: 'export function greet() {\n  return "hello local_code";\n}',
      },
      ctx,
      'call_1'
    );

    expect(editRes.isError).toBeFalsy();
    expect(editRes.diff).toContain('-  return "hi";');
    expect(editRes.diff).toContain('+  return "hello local_code";');

    const readRes = await readFileTool.execute({ path: 'hello.ts' }, ctx, 'call_2');
    expect(readRes.content).toContain('hello local_code');
  });
});

describe('CheckpointManager & GitService', () => {
  it('snapshots and cleanly restores modified, deleted, and untracked files without polluting history', async () => {
    const repo = await makeTempGitRepo();
    const manager = new CheckpointManager();
    const git = new GitService();

    // Create an untracked file before checkpoint
    await fs.writeFile(path.join(repo, 'notes.txt'), 'before\n');

    const cp = await manager.createCheckpoint(repo, 'sess_1', 'turn_1', 'Before edits');
    expect(cp).not.toBeNull();

    // Simulate agent mutating files
    await fs.writeFile(path.join(repo, 'hello.ts'), 'export const broken = true;\n');
    await fs.unlink(path.join(repo, 'notes.txt'));
    await writeFileTool.execute(
      { path: 'src/extra.ts', content: 'export const extra = 1;\n' },
      { workspacePath: repo, sessionId: 'sess_1', turnId: 'turn_1', overflowDir: os.tmpdir(), git },
      'call_w'
    );

    // Restore checkpoint
    const restored = await manager.restoreCheckpoint(repo, cp!.commitSha);
    expect(restored.removedFiles).toBe(1);

    // Verify original files are back and new file is gone
    const hello = await fs.readFile(path.join(repo, 'hello.ts'), 'utf8');
    expect(hello).toContain('return "hi";');
    const notes = await fs.readFile(path.join(repo, 'notes.txt'), 'utf8');
    expect(notes.replace(/\r\n/g, '\n')).toBe('before\n');
    await expect(fs.access(path.join(repo, 'src/extra.ts'))).rejects.toThrow();

    // Real commit history should still have only the single 'init' commit
    const log = execFileSync('git', ['log', '--oneline'], { cwd: repo, encoding: 'utf8' });
    expect(log.trim().split('\n')).toHaveLength(1);
  });

  it('parses SSH and HTTPS GitHub remote URLs', () => {
    expect(parseGitHubRemote('git@github.com:example/demo-repo.git')).toEqual({
      owner: 'example',
      repo: 'demo-repo',
    });
    expect(parseGitHubRemote('https://github.com/example/demo-repo')).toEqual({
      owner: 'example',
      repo: 'demo-repo',
    });
    expect(parseGitHubRemote('https://gitlab.com/foo/bar.git')).toBeNull();
  });
});
