import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectLocalUrl, ProcessManager } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let repoDir: string | null = null;
let homeDir: string | null = null;
let prevHome: string | undefined;

// Worktrees go under the data folder: never the real one
beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-home-'));
  process.env.LOCAL_CODE_HOME = homeDir;
});

afterEach(async () => {
  if (daemon) {
    await daemon.close();
    daemon = null;
  }
  if (repoDir) {
    await fs.rm(repoDir, { recursive: true, force: true });
    repoDir = null;
  }
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  if (homeDir) await fs.rm(homeDir, { recursive: true, force: true }).catch(() => {});
  homeDir = null;
});

describe('ProcessManager & Live Preview URL detection', () => {
  it('extracts localhost URLs even when wrapped in ANSI colors', () => {
    expect(detectLocalUrl('  \x1b[32m➜\x1b[0m  Local:   http://localhost:5173/')).toBe(
      'http://localhost:5173/'
    );
    expect(detectLocalUrl('Listening on http://0.0.0.0:3000')).toBe('http://localhost:3000');
    expect(detectLocalUrl('no url here')).toBeNull();
  });

  it('starts a managed process, captures logs & detected URL, and stops cleanly', async () => {
    const pm = new ProcessManager();
    const proc = pm.start({
      workspacePath: process.cwd(),
      name: 'echo-server',
      command: `node -e "console.log('Ready at http://127.0.0.1:4321'); setInterval(() => {}, 1000);"`,
    });

    await new Promise((r) => setTimeout(r, 350));
    const latest = pm.get(proc.id);
    expect(latest?.status).toBe('running');
    expect(latest?.detectedUrl).toBe('http://127.0.0.1:4321');
    expect(pm.getLogs(proc.id, 10).join('\n')).toContain('http://127.0.0.1:4321');

    expect(pm.stop(proc.id)).toBe(true);
    expect(pm.get(proc.id)?.status).toBe('stopped');
  });
});

describe('Daemon isolated git worktree sessions & process endpoints', () => {
  it('creates an isolated git worktree session, runs a managed process, and cleans up worktree on delete', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-wt-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'dev@local_code.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Local Dev'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'index.txt'), 'hello\n');
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });

    const { workspace } = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir }),
    }).then((r) => r.json());

    // Create isolated worktree session
    const { session } = await fetch(`${daemon.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.id,
        isolatedWorktree: true,
        branchName: 'feat/isolated-test',
      }),
    }).then((r) => r.json());

    expect(session.worktreeBranch).toBe('feat/isolated-test');
    expect(session.worktreePath).toBeTruthy();
    const wtFile = await fs.readFile(path.join(session.worktreePath, 'index.txt'), 'utf8');
    expect(wtFile.replace(/\r\n/g, '\n')).toBe('hello\n');

    // Start & inspect a managed process via REST API
    const { process: started } = await fetch(`${daemon.url}/api/workspaces/${workspace.id}/processes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        name: 'preview-test',
        command: `node -e "console.log('Server http://localhost:5555'); setInterval(() => {}, 1000)"`,
      }),
    }).then((r) => r.json());

    // Poll instead of a fixed wait: starting node can be slow on a busy machine
    const readLogs = () =>
      fetch(`${daemon.url}/api/workspaces/${workspace.id}/processes/${started.id}/logs`).then((r) => r.json());
    const deadline = Date.now() + 10_000;
    let logsRes = await readLogs();
    while (!logsRes.process?.detectedUrl && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      logsRes = await readLogs();
    }
    expect(logsRes.process.detectedUrl).toBe('http://localhost:5555');
    expect(logsRes.logs.join('\n')).toContain('5555');

    // Stop process
    const stopRes = await fetch(
      `${daemon.url}/api/workspaces/${workspace.id}/processes/${started.id}`,
      { method: 'DELETE' }
    ).then((r) => r.json());
    expect(stopRes.stopped).toBe(true);

    // Delete session and verify worktree directory is removed cleanly
    const delRes = await fetch(`${daemon.url}/api/sessions/${session.id}`, {
      method: 'DELETE',
    }).then((r) => r.json());
    expect(delRes.deleted).toBe(true);
    await expect(fs.access(session.worktreePath)).rejects.toThrow();
  });
});

describe('Parallel chain job worktree merge (SessionManager.mergeJobWorktree)', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const tryGit = (cwd: string, ...args: string[]) => {
    try {
      return git(cwd, ...args);
    } catch {
      return null;
    }
  };

  it('reports conflicting files and keeps the main checkout clean, refuses unfinished resolutions, then merges', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-wt-merge-'));
    git(repoDir, 'init', '-b', 'main');
    git(repoDir, 'config', 'user.email', 'dev@local_code.local');
    git(repoDir, 'config', 'user.name', 'Local Dev');
    git(repoDir, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repoDir, 'index.txt'), 'hello\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-m', 'init');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { workspace } = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir }),
    }).then((r) => r.json());
    const sessions = daemon.sessions;
    const wt = (await sessions.createJobWorktree(workspace.id, 'sess_merge', 'agenticdeck-chain/t-1'))!;
    expect(wt.branch).toBe('agenticdeck-chain/t-1');

    await fs.writeFile(path.join(wt.path, 'index.txt'), 'from job\n');
    git(wt.path, 'commit', '-am', 'job edit');
    await fs.writeFile(path.join(repoDir, 'index.txt'), 'from main\n');
    git(repoDir, 'commit', '-am', 'main edit');

    const mainClean = () => {
      expect(git(repoDir!, 'status', '--porcelain')).toBe('');
      expect(tryGit(repoDir!, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toBeNull();
    };

    // 1. Conflict: aborted in the main checkout, files and target branch reported, worktree kept
    const conflict = await sessions.mergeJobWorktree(workspace.id, wt.path, wt.branch, 'Job');
    expect(conflict).toMatchObject({ ok: false, conflict: true, files: ['index.txt'], targetBranch: 'main' });
    mainClean();
    await expect(fs.access(wt.path)).resolves.toBeUndefined();
    expect(await sessions.isJobBranchMerged(workspace.id, wt.branch)).toBe(false);

    // 2. Unfinished merge in the worktree: refused, nothing committed or merged
    expect(tryGit(wt.path, 'merge', 'main')).toBeNull();
    const unfinished = await sessions.mergeJobWorktree(workspace.id, wt.path, wt.branch, 'Job', { conflictFiles: ['index.txt'] });
    expect(unfinished).toMatchObject({ ok: false, conflict: true, unresolved: true });
    mainClean();

    // 3. Markers committed by mistake: refused
    git(wt.path, 'add', '-A');
    git(wt.path, 'commit', '--no-edit');
    const marked = await sessions.mergeJobWorktree(workspace.id, wt.path, wt.branch, 'Job', { conflictFiles: ['index.txt'] });
    expect(marked).toMatchObject({ ok: false, unresolved: true });
    expect(marked.ok ? '' : marked.message).toContain('Conflict markers are still in: index.txt');
    mainClean();

    // 4. Resolved: merged, worktree and branch removed
    await fs.writeFile(path.join(wt.path, 'index.txt'), 'from main\nfrom job\n');
    git(wt.path, 'commit', '-am', 'resolve');
    const merged = await sessions.mergeJobWorktree(workspace.id, wt.path, wt.branch, 'Job', { conflictFiles: ['index.txt'] });
    expect(merged.ok).toBe(true);
    mainClean();
    expect((await fs.readFile(path.join(repoDir, 'index.txt'), 'utf8')).replace(/\r\n/g, '\n')).toBe('from main\nfrom job\n');
    await expect(fs.access(wt.path)).rejects.toThrow();
    expect(git(repoDir, 'branch', '--list', wt.branch)).toBe('');
    // A branch that is gone counts as merged (nothing left to merge)
    expect(await sessions.isJobBranchMerged(workspace.id, wt.branch)).toBe(true);
  });

  it('sees a branch merged by hand as merged', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-wt-hand-'));
    git(repoDir, 'init', '-b', 'main');
    git(repoDir, 'config', 'user.email', 'dev@local_code.local');
    git(repoDir, 'config', 'user.name', 'Local Dev');
    git(repoDir, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'a\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-m', 'init');
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { workspace } = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir }),
    }).then((r) => r.json());
    const wt = (await daemon.sessions.createJobWorktree(workspace.id, 'sess_hand', 'agenticdeck-chain/t-2'))!;
    await fs.writeFile(path.join(wt.path, 'b.txt'), 'b\n');
    git(wt.path, 'add', '-A');
    git(wt.path, 'commit', '-m', 'job');
    expect(await daemon.sessions.isJobBranchMerged(workspace.id, wt.branch)).toBe(false);
    git(repoDir, 'merge', '--no-edit', wt.branch);
    expect(await daemon.sessions.isJobBranchMerged(workspace.id, wt.branch)).toBe(true);
    await daemon.sessions.removeJobWorktree(workspace.id, wt.path, wt.branch);
  });

  it('reports worktreeRemoved and commitSha when merge succeeds but auto-push fails', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-wt-pushfail-'));
    git(repoDir, 'init', '-b', 'work');
    git(repoDir, 'config', 'user.email', 'dev@local_code.local');
    git(repoDir, 'config', 'user.name', 'Local Dev');
    git(repoDir, 'config', 'commit.gpgsign', 'false');
    // Unreachable local remote path so push fails fast without network
    git(repoDir, 'remote', 'add', 'origin', path.join(repoDir, 'missing-origin.git'));
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'a\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-m', 'init');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { workspace } = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir }),
    }).then((r) => r.json());
    daemon.db.updateWorkspaceGitSync(workspace.id, { autoPush: true, workBranch: 'work' });

    const wt = (await daemon.sessions.createJobWorktree(workspace.id, 'sess_pushfail', 'agenticdeck-chain/t-3'))!;
    await fs.writeFile(path.join(wt.path, 'b.txt'), 'b\n');
    git(wt.path, 'add', '-A');
    git(wt.path, 'commit', '-m', 'job work');

    const res = await daemon.sessions.mergeJobWorktree(workspace.id, wt.path, wt.branch, 'Push fail job');
    expect(res).toMatchObject({ ok: false, conflict: false, worktreeRemoved: true });
    expect(!res.ok ? res.commitSha : null).toBe(git(repoDir, 'rev-parse', 'HEAD'));
    await expect(fs.access(wt.path)).rejects.toThrow();
    expect(git(repoDir, 'branch', '--list', wt.branch)).toBe('');
    expect((await fs.readFile(path.join(repoDir, 'b.txt'), 'utf8')).replace(/\r\n/g, '\n')).toBe('b\n');
  });

  it('recreates a worktree on an existing branch after its folder was deleted outside git', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-wt-recreate-'));
    git(repoDir, 'init', '-b', 'main');
    git(repoDir, 'config', 'user.email', 'dev@local_code.local');
    git(repoDir, 'config', 'user.name', 'Local Dev');
    git(repoDir, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'a\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-m', 'init');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { workspace } = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir }),
    }).then((r) => r.json());

    const wt = (await daemon.sessions.createJobWorktree(workspace.id, 'sess_gone', 'agenticdeck-chain/t-4'))!;
    await fs.writeFile(path.join(wt.path, 'saved.txt'), 'kept\n');
    git(wt.path, 'add', '-A');
    git(wt.path, 'commit', '-m', 'wip commit');

    // Delete the worktree directory without `git worktree remove`
    await fs.rm(wt.path, { recursive: true, force: true });

    const recreated = (await daemon.sessions.createJobWorktree(workspace.id, 'sess_gone', wt.branch))!;
    expect(recreated.path).toBe(wt.path);
    expect((await fs.readFile(path.join(recreated.path, 'saved.txt'), 'utf8')).replace(/\r\n/g, '\n')).toBe('kept\n');
    await daemon.sessions.removeJobWorktree(workspace.id, recreated.path, recreated.branch);
  });
});
