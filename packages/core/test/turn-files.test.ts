import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  commitAndPushAll,
  filesChangedSince,
  GitService,
  listDirtyFiles,
  planTurnCommit,
  toolCallFilePaths,
  TurnFileRegistry,
  CheckpointManager,
} from '../src/index.js';

const tmpDirs: string[] = [];
afterEach(async () => {
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function makeRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-turnfiles-'));
  tmpDirs.push(dir);
  git(dir, 'init', '-b', 'work');
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(dir, 'config', k, v);
  await fs.writeFile(path.join(dir, 'keep.txt'), 'keep\n');
  await fs.writeFile(path.join(dir, 'gone.txt'), 'gone\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

describe('Turn file tracking', () => {
  it('reads write paths from local, Claude Code and Antigravity tool calls', () => {
    expect(toolCallFilePaths({ name: 'write_file', arguments: { path: 'a.ts' } })).toEqual(['a.ts']);
    expect(toolCallFilePaths({ name: 'edit_file', arguments: { path: 'b.ts' } })).toEqual(['b.ts']);
    expect(toolCallFilePaths({ name: 'read_file', arguments: { path: 'b.ts' } })).toEqual([]);
    expect(toolCallFilePaths({ name: 'run_command', arguments: { command: 'rm x' } })).toEqual([]);
    for (const name of ['Edit', 'Write', 'MultiEdit']) {
      expect(toolCallFilePaths({ name, arguments: { file_path: '/repo/c.ts' } })).toEqual(['/repo/c.ts']);
    }
    expect(toolCallFilePaths({ name: 'NotebookEdit', arguments: { notebook_path: 'n.ipynb' } })).toEqual(['n.ipynb']);
    expect(toolCallFilePaths({ name: 'Read', arguments: { file_path: 'c.ts' } })).toEqual([]);
    expect(toolCallFilePaths({ name: 'write_to_file', arguments: { TargetFile: 'd.ts' } })).toEqual(['d.ts']);
    expect(toolCallFilePaths({ name: 'replace_file_content', arguments: { AbsolutePath: 'e.ts' } })).toEqual(['e.ts']);
    expect(toolCallFilePaths({ name: 'view_file', arguments: { AbsolutePath: 'e.ts' } })).toEqual([]);
  });

  it('keeps folders apart and reports each overlap once', () => {
    const reg = new TurnFileRegistry();
    const repo = path.resolve('/tmp/repo');
    const wt = path.resolve('/tmp/worktree');
    reg.begin(repo, 's1', 't1');
    reg.begin(repo, 's2', 't2');
    reg.begin(wt, 's3', 't3');
    expect(reg.recordToolCall('t1', { name: 'Write', arguments: { file_path: path.join(repo, 'src', 'x.ts') } })).toEqual([]);
    expect(reg.record('t3', ['src/x.ts'])).toEqual([]); // worktree: a different folder
    expect(reg.record('t1', ['../outside.ts'])).toEqual([]); // outside the folder: ignored
    expect([...reg.get('t1')!.files.values()]).toEqual(['src/x.ts']);
    const conflicts = reg.record('t2', ['src/x.ts']);
    expect(conflicts).toEqual([
      { folder: repo, path: 'src/x.ts', sessionId: 's2', turnId: 't2', otherSessionId: 's1', otherTurnId: 't1' },
    ]);
    expect(reg.record('t2', ['src/x.ts'])).toEqual([]);
    expect(reg.record('t1', ['src/x.ts'])).toEqual([]);
    expect(reg.others('t1').map((t) => t.turnId)).toEqual(['t2']);
    expect(reg.others('t3')).toEqual([]);
    reg.end('t2');
    expect(reg.others('t1')).toEqual([]);
  });

  it('plans a scoped commit: own files, held-back shared files, and changes outside any turn', () => {
    const base = { dirty: ['a.txt', 'b.txt', 'shared.txt', 'outside.txt', 'old.txt'], changed: ['a.txt', 'b.txt', 'shared.txt', 'outside.txt'] };
    expect(planTurnCommit({ ...base, mine: ['a.txt', 'shared.txt', 'denied.txt'], others: [], otherTurnsRunning: false })).toMatchObject({
      all: true,
      unchanged: ['denied.txt'],
    });
    const plan = planTurnCommit({ ...base, mine: ['a.txt', 'shared.txt', 'old.txt'], others: ['b.txt', 'shared.txt'], otherTurnsRunning: true });
    expect(plan).toMatchObject({
      all: false,
      paths: ['a.txt'],
      heldBack: ['shared.txt'],
      // old.txt was dirty before the turn's checkpoint, so it isn't this turn's change
      leftUncommitted: ['outside.txt', 'old.txt'],
    });
  });

  it('commits only the given paths (new, changed, deleted) and finds changes since a checkpoint', async () => {
    const repo = await makeRepo();
    const cp = await new CheckpointManager().createCheckpoint(repo, 's', 't');
    await fs.mkdir(path.join(repo, 'new dir'));
    await fs.writeFile(path.join(repo, 'new dir', 'mine[1].txt'), 'mine\n');
    await fs.writeFile(path.join(repo, 'keep.txt'), 'changed\n');
    await fs.rm(path.join(repo, 'gone.txt'));
    await fs.writeFile(path.join(repo, 'other.txt'), 'other\n');
    git(repo, 'add', 'other.txt'); // staged by someone else: must stay out of the commit

    expect((await listDirtyFiles(repo)).sort()).toEqual(['gone.txt', 'keep.txt', 'new dir/mine[1].txt', 'other.txt']);
    expect((await filesChangedSince(repo, cp!.commitSha)).sort()).toEqual(['gone.txt', 'keep.txt', 'new dir/mine[1].txt', 'other.txt']);

    const res = await commitAndPushAll(new GitService(), repo, { message: 'scoped', paths: ['new dir/mine[1].txt', 'gone.txt'] });
    expect(res.status).toBe('committed');
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['gone.txt', 'new dir/mine[1].txt']);
    expect(git(repo, 'status', '--porcelain').split('\n').map((l) => l.trim()).sort()).toEqual(['A  other.txt', 'M keep.txt']);

    // Nothing of these paths left to commit → no new commit
    const again = await commitAndPushAll(new GitService(), repo, { message: 'again', paths: ['gone.txt'] });
    expect(again.status).toBe('nothing');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('scoped');
  });
});
