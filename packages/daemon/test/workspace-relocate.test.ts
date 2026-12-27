import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import {
  defaultFsOps,
  relocateWorkspace,
  RelocateError,
  sameRemote,
  type RelocateFsOps,
} from '../src/runtime/workspace-relocate.js';

let daemon: RunningDaemon | null = null;
const tmpDirs: string[] = [];
let prevHome: string | undefined;

async function tmp(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await tmp('local-code-home-');
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();

async function makeRepo(dir: string, remote = 'https://github.com/example/sample-app.git'): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@local_code.local');
  git(dir, 'config', 'user.name', 'Local Dev');
  git(dir, 'remote', 'add', 'origin', remote);
  await fs.mkdir(path.join(dir, '.localcode', 'prompts'), { recursive: true });
  await fs.writeFile(path.join(dir, '.localcode', 'prompts', 'review.md'), 'Review $ARGUMENTS\n');
  await fs.writeFile(path.join(dir, 'index.ts'), 'export const hello = 1;\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
}

interface Setup {
  base: string;
  wsId: string;
  repo: string;
  chatId: string;
  worktreeChatId: string;
}

async function setup(): Promise<Setup> {
  const root = await tmp('local-code-reloc-');
  const repo = path.join(root, 'wrong-place', 'sample-app');
  await makeRepo(repo);
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  const post = (url: string, body: unknown) =>
    fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(
      (r) => r.json() as Promise<any>
    );
  const { workspace } = await post('/api/workspaces', { path: repo });
  // Name, order and rules that must survive the move
  await fetch(`${base}/api/workspaces/${workspace.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: 'Sample app' }),
  });
  await fetch(`${base}/api/workspaces/${workspace.id}/permission-rules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: [{ id: 'r1', kind: 'command', action: 'allow', pattern: 'pnpm test', createdAt: 1 }] }),
  });
  const { session: chat } = await post('/api/sessions', { workspaceId: workspace.id, title: 'Main chat' });
  daemon.db.updateSession(chat.id, { claudeSessionId: 'claude-123' } as never);
  // A worktree chat living inside the folder (moves with it)
  const insideWt = path.join(repo, '.wt', 'feature');
  const { session: wtChat } = await post('/api/sessions', {
    workspaceId: workspace.id,
    isolatedWorktree: true,
    branchName: 'feat/x',
  });
  // Re-home the app-made worktree inside the repo so the "inside" path rewrite is exercised
  await fs.mkdir(path.dirname(insideWt), { recursive: true });
  git(repo, 'worktree', 'move', wtChat.worktreePath, insideWt);
  (daemon.db as any).db.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(insideWt, wtChat.id);
  return { base, wsId: workspace.id, repo, chatId: chat.id, worktreeChatId: wtChat.id };
}

const relocate = (base: string, wsId: string, body: unknown, preview = false) =>
  fetch(`${base}/api/workspaces/${wsId}/relocate${preview ? '?preview=1' : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /api/workspaces/:id/relocate', () => {
  it('previews, then moves the folder and everything stored by its path', async () => {
    const s = await setup();
    const target = path.join(await tmp('local-code-target-'), 'projects', 'sample-app');
    const proc = daemon!.sessions.processes.start({
      workspacePath: s.repo,
      name: 'dev',
      command: `node -e "setInterval(() => {}, 1000)"`,
    });

    const preview = await relocate(s.base, s.wsId, { path: target, mode: 'move' }, true);
    expect(preview.status).toBe(200);
    const { plan } = (await preview.json()) as any;
    expect(plan.processes).toBe(1);
    expect(plan.worktrees).toHaveLength(1);
    expect(plan.steps.join('\n')).toContain('Move everything');
    expect(fsSync.existsSync(s.repo)).toBe(true); // preview changes nothing

    const res = await relocate(s.base, s.wsId, { path: target, mode: 'move' });
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(200);

    // Folder moved with .git, old one gone
    expect(fsSync.existsSync(s.repo)).toBe(false);
    expect(fsSync.existsSync(path.join(target, '.git'))).toBe(true);
    expect(fsSync.existsSync(path.join(target, '.localcode', 'prompts', 'review.md'))).toBe(true);
    // Group kept its id, name, chats, rules and GitHub link
    expect(body.workspace.id).toBe(s.wsId);
    expect(body.workspace.path).toBe(path.resolve(target));
    expect(body.workspace.displayName).toBe('Sample app');
    expect(body.workspace.repoFullName).toBe('example/sample-app');
    const sessions = (await (await fetch(`${s.base}/api/sessions?workspaceId=${s.wsId}`)).json()) as any;
    expect(sessions.sessions).toHaveLength(2);
    const rules = (await (await fetch(`${s.base}/api/workspaces/${s.wsId}/permission-rules`)).json()) as any;
    expect(rules.rules).toHaveLength(1);
    // Saved prompts are read from the new folder
    const prompts = (await (await fetch(`${s.base}/api/workspaces/${s.wsId}/prompts`)).json()) as any;
    expect(JSON.stringify(prompts)).toContain('review');
    // Worktree chat path rewritten and reconnected to the moved repo
    const wt = daemon!.db.getSession(s.worktreeChatId)!;
    expect(wt.worktreePath).toBe(path.join(target, '.wt', 'feature'));
    expect(git(wt.worktreePath!, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/x');
    expect(git(target, 'worktree', 'list')).toContain('feature');
    // CLI conversation dropped (it was keyed by the old folder); dev process stopped
    expect(daemon!.db.getSession(s.chatId)!.claudeSessionId).toBeNull();
    expect(daemon!.sessions.processes.get(proc.id)?.status).toBe('stopped');
    // Checkpoint refs live in .git, so they moved too
    expect(git(target, 'log', '--oneline')).toContain('init');
  });

  it('links an existing folder and warns when its remote differs', async () => {
    const s = await setup();
    const other = path.join(await tmp('local-code-other-'), 'sample-app');
    // Same repo cloned elsewhere, but a different remote
    git(path.dirname(other), 'clone', '--quiet', s.repo, other);
    git(other, 'remote', 'set-url', 'origin', 'https://github.com/someone/other.git');
    git(other, 'branch', 'feat/x', 'origin/feat/x');
    // The worktree inside the old folder must exist in the new one too
    git(other, 'worktree', 'add', path.join(other, '.wt', 'feature'), 'feat/x');

    const preview = (await (await relocate(s.base, s.wsId, { path: other, mode: 'link' }, true)).json()) as any;
    expect(preview.plan.remoteDiffers).toBe(true);
    expect(preview.plan.steps.join('\n')).toContain('Warning');

    const res = await relocate(s.base, s.wsId, { path: other, mode: 'link' });
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.warnings.join('\n')).toContain('differs');
    expect(body.workspace.path).toBe(path.resolve(other));
    expect(body.workspace.displayName).toBe('Sample app');
    expect(fsSync.existsSync(s.repo)).toBe(true); // link never moves or deletes
    expect(daemon!.db.getSession(s.worktreeChatId)!.worktreePath).toBe(path.join(other, '.wt', 'feature'));
  });

  it('refuses while a chat runs or has queued messages, and when the target is not empty', async () => {
    const s = await setup();
    const target = path.join(await tmp('local-code-target-'), 'sample-app');

    const spy = vi.spyOn(daemon!.sessions, 'isRunning').mockImplementation((id) => id === s.chatId);
    let res = await relocate(s.base, s.wsId, { path: target, mode: 'move' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe('running');
    spy.mockRestore();

    const item = daemon!.sessions.queue.add(s.chatId, 'later');
    res = await relocate(s.base, s.wsId, { path: target, mode: 'move' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe('queued');
    daemon!.sessions.queue.remove(item.id);

    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'keep.txt'), 'mine');
    res = await relocate(s.base, s.wsId, { path: target, mode: 'move' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe('target_not_empty');
    expect(fsSync.existsSync(path.join(s.repo, '.git'))).toBe(true);

    res = await relocate(s.base, s.wsId, { path: path.join(s.repo, 'sub'), mode: 'move' });
    expect(res.status).toBe(400);
    res = await relocate(s.base, s.wsId, { path: path.join(target, 'missing'), mode: 'link' });
    expect(res.status).toBe(400);
    expect(daemon!.db.getWorkspace(s.wsId)!.path).toBe(path.resolve(s.repo));
  });

  it('moves across drives by copy, verify, then delete (into an existing empty folder)', async () => {
    const s = await setup();
    const target = path.join(await tmp('local-code-target-'), 'sample-app');
    await fs.mkdir(target);
    const statusBefore = git(s.repo, 'status', '--porcelain');
    const calls: string[] = [];
    const ops: RelocateFsOps = {
      ...defaultFsOps,
      rename: async (from, to) => {
        calls.push('rename');
        // Simulate another drive for the direct move only
        if (path.resolve(to) === path.resolve(target)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        return defaultFsOps.rename(from, to);
      },
      cp: async (from, to) => {
        calls.push('cp');
        return defaultFsOps.cp(from, to);
      },
      rm: async (t) => {
        calls.push('rm');
        return defaultFsOps.rm(t);
      },
    };
    const result = await relocateWorkspace(daemon!.db, daemon!.sessions, s.wsId, { path: target, mode: 'move' }, ops);
    expect(result.warnings).toEqual([]);
    expect(calls).toEqual(['rename', 'rename', 'cp', 'rm']);
    expect(fsSync.existsSync(s.repo)).toBe(false);
    expect(fsSync.readdirSync(path.dirname(s.repo))).toEqual([]); // no leftover aside copy
    expect(git(target, 'status', '--porcelain')).toBe(statusBefore);
    expect(git(path.join(target, '.wt', 'feature'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/x');
    expect(daemon!.db.getWorkspace(s.wsId)!.path).toBe(path.resolve(target));
  });

  it('rolls back when the copy fails or files are locked, and leaves no half move', async () => {
    const s = await setup();
    const target = path.join(await tmp('local-code-target-'), 'sample-app');
    const before = git(s.repo, 'status', '--porcelain');

    // Copy breaks half way (e.g. disk full)
    const failingCopy: RelocateFsOps = {
      ...defaultFsOps,
      rename: async (from, to) => {
        if (path.resolve(to) === path.resolve(target)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        return defaultFsOps.rename(from, to);
      },
      cp: async (from, to) => {
        await fs.mkdir(to, { recursive: true });
        await fs.writeFile(path.join(to, 'partial.txt'), 'x');
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      },
    };
    await expect(
      relocateWorkspace(daemon!.db, daemon!.sessions, s.wsId, { path: target, mode: 'move' }, failingCopy)
    ).rejects.toMatchObject({ code: 'copy_failed' });
    expect(fsSync.existsSync(target)).toBe(false);
    expect(fsSync.readdirSync(path.dirname(s.repo))).toEqual(['sample-app']);
    expect(git(s.repo, 'status', '--porcelain')).toBe(before);
    expect(daemon!.db.getWorkspace(s.wsId)!.path).toBe(path.resolve(s.repo));

    // A file is locked (Windows): the rename fails, nothing moves
    const locked: RelocateFsOps = {
      ...defaultFsOps,
      rename: async () => {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      },
    };
    const err = await relocateWorkspace(daemon!.db, daemon!.sessions, s.wsId, { path: target, mode: 'move' }, locked).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(RelocateError);
    expect(err.code).toBe('locked');
    expect(fsSync.existsSync(path.join(s.repo, '.git'))).toBe(true);

    // Failure after the move (worktree repair breaks): the folder is moved back
    const repair = vi.spyOn(daemon!.sessions.git, 'repairWorktrees').mockRejectedValueOnce(new Error('repair broke'));
    await expect(
      relocateWorkspace(daemon!.db, daemon!.sessions, s.wsId, { path: target, mode: 'move' })
    ).rejects.toMatchObject({ code: 'worktree_repair' });
    repair.mockRestore();
    expect(fsSync.existsSync(path.join(s.repo, '.git'))).toBe(true);
    expect(fsSync.existsSync(target)).toBe(false);
    expect(daemon!.db.getWorkspace(s.wsId)!.path).toBe(path.resolve(s.repo));
    expect(daemon!.db.getSession(s.worktreeChatId)!.worktreePath).toBe(path.join(s.repo, '.wt', 'feature'));
    // New turns are allowed again after the hold
    expect(daemon!.sessions.isRelocating(s.wsId)).toBe(false);
  });

  it('compares remotes loosely', () => {
    expect(sameRemote('https://github.com/a/b.git', 'git@github.com:a/b')).toBe(true);
    expect(sameRemote('https://github.com/a/b', 'https://github.com/a/c')).toBe(false);
    expect(sameRemote(null, null)).toBe(true);
  });
});
