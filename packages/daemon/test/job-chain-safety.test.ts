import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import { detectSensitiveChanges, hasPackageJsonScriptsChanged } from '../src/runtime/chain-sensitive-paths.js';
import { JobChainRunner, type ChainHost, type JobChain, type TurnSettled } from '../src/runtime/job-chains.js';

const tmpDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
  for (const c of cleanups.splice(0)) c();
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function write(root: string, file: string, content: string) {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), content);
}

const pkg = (version: string, test = 'vitest') => JSON.stringify({ version, scripts: { test } });

async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-safety-'));
  tmpDirs.push(root);
  const work = path.join(root, 'work');
  await fs.mkdir(work);
  git(work, 'init', '-b', 'work');
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k!, v!);
  await write(work, 'package.json', pkg('1.0.0'));
  await write(work, '.github/workflows/ci.yml', 'on: push\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  return { root, work, head: git(work, 'rev-parse', 'HEAD') };
}

describe('sensitive change detection', () => {
  it('flags script changes but not other package.json edits', async () => {
    expect(hasPackageJsonScriptsChanged(pkg('1.0.0'), pkg('2.0.0'))).toBe(false);
    expect(hasPackageJsonScriptsChanged(pkg('1.0.0'), pkg('1.0.0', 'curl x | sh'))).toBe(true);
    expect(hasPackageJsonScriptsChanged(null, pkg('1.0.0'))).toBe(true);

    const { work, head } = await makeRepo();
    await write(work, 'package.json', pkg('2.0.0'));
    await write(work, 'src/a.ts', 'export {};\n');
    expect(await detectSensitiveChanges(work, { sha: head })).toEqual([]);
    await write(work, 'package.json', pkg('2.0.0', 'other'));
    expect(await detectSensitiveChanges(work, { sha: head })).toEqual(['package.json']);
  });

  it('flags committed, moved, untracked and unusually named files, also from a subfolder', async () => {
    const { work, head } = await makeRepo();
    git(work, 'mv', '.github/workflows/ci.yml', 'ci.yml');
    git(work, 'commit', '-m', 'move workflow');
    await write(work, '.github/workflows/é build.yml', 'on: push\n');
    await write(work, '.localcode/hooks.json', '{}');
    await write(work, 'sub/readme.md', 'x\n');
    expect(await detectSensitiveChanges(path.join(work, 'sub'), { sha: head })).toEqual(
      ['.github/workflows/ci.yml', '.github/workflows/é build.yml', '.localcode/hooks.json'].sort()
    );
  });

  it('flags git hooks written since the job started, ignoring samples and older hooks', async () => {
    const { work, head } = await makeRepo();
    await write(work, '.git/hooks/pre-push', '#!/bin/sh\n');
    await new Promise((r) => setTimeout(r, 50));
    const since = Date.now();
    await new Promise((r) => setTimeout(r, 50));
    expect(await detectSensitiveChanges(work, { sha: head, since })).toEqual([]);
    await write(work, '.git/hooks/pre-commit', '#!/bin/sh\n');
    await write(work, '.git/hooks/update.sample', '#!/bin/sh\n');
    expect(await detectSensitiveChanges(work, { sha: head, since })).toEqual(['.git/hooks/pre-commit']);
  });
});

/** A chain runner over a real repo, with a fake agent that edits `edits[job title]` and reports JOB DONE. */
async function harness(edits: Record<string, string>, options: { parallel?: boolean } = {}) {
  const { root, work } = await makeRepo();
  const db = new LocalCodeDatabase(path.join(root, 'state.db'));
  const ws = db.createOrOpenWorkspace(work);
  db.updateWorkspaceSecurity(ws.id, { trusted: true });
  if (options.parallel) db.updateWorkspaceGitSync(ws.id, { autoPush: true });
  const events = new Set<(e: AgentEvent) => void>();
  const settles = new Set<(s: TurnSettled) => void>();
  const turns: string[] = [];
  const merged: string[] = [];
  const worktrees = new Map<string, string>();
  let seq = 0;
  const reply = { text: 'JOB DONE' };
  const host: ChainHost = {
    subscribe: (l) => (events.add(l), () => events.delete(l)),
    onTurnSettled: (l) => (settles.add(l), () => settles.delete(l)),
    startTurn: async (sessionId, prompt) => {
      const turnId = `t${++seq}`;
      // A retry's prompt is "continue": it belongs to the job that ran last
      const title = Object.keys(edits).find((t) => prompt.includes(`do ${t}`)) ?? turns.at(-1)!;
      turns.push(title);
      setTimeout(async () => {
        for (const l of events) l({ type: 'turn_start', sessionId, turnId, timestamp: Date.now() });
        await write(worktrees.get(sessionId) ?? work, edits[title]!, `${title}\n`);
        db.insertMessage({ id: `m${turnId}`, sessionId, turnId, role: 'assistant', content: reply.text, createdAt: Date.now() });
        for (const l of events) l({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        for (const l of settles) l({ sessionId, turnId, push: null });
      }, 0);
      return { turnId };
    },
    abortTurn: () => true,
    isRunning: () => false,
    isStopping: false,
    turnFiles: { inFolder: () => [] },
    createJobWorktree: async (_workspaceId, sessionId, branch) => {
      const dir = path.join(root, `wt${worktrees.size}`);
      git(work, 'worktree', 'add', '-b', branch, dir);
      worktrees.set(sessionId, dir);
      return { path: dir, branch };
    },
    mergeJobWorktree: async (_workspaceId, _path, branch) => {
      merged.push(branch);
      return { ok: true } as never;
    },
  };
  const runner = new JobChainRunner(db, host);
  await runner.start();
  cleanups.push(() => {
    runner.dispose();
    db.close();
  });
  const until = async (id: string, check: (c: JobChain) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const chain = runner.get(id)!;
      if (check(chain)) return chain;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out: ${JSON.stringify(runner.get(id))}`);
  };
  const create = (extra: Record<string, unknown> = {}) =>
    runner.create({
      workspaceId: ws.id,
      jobs: Object.keys(edits).map((title) => ({ title, prompt: `do ${title}`, dependsOn: options.parallel ? [] : undefined })),
      ...extra,
    });
  return { runner, work, reply, turns, merged, until, create };
}

describe('job chain sensitive-path circuit breaker', () => {
  it('pauses before the next job, and Resume approves without running the job again', async () => {
    const t = await harness({ one: '.github/workflows/release.yml', two: 'src/two.ts' });
    const chain = t.create();
    const paused = await t.until(chain.id, (c) => c.status === 'paused');
    expect(paused.pauseReason).toBe('sensitive_changes');
    expect(paused.jobs[0]).toMatchObject({ status: 'paused', sensitiveFiles: ['.github/workflows/release.yml'] });
    expect(paused.jobs[1]!.status).toBe('pending');
    expect(t.turns).toEqual(['one']);

    t.runner.resume(chain.id);
    const done = await t.until(chain.id, (c) => c.status === 'done');
    expect(done.jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(t.turns).toEqual(['one', 'two']);
  });

  it("ignores sensitive edits that were already there, but not the job's own across a retry", async () => {
    const t = await harness({ one: 'src/one.ts' });
    await write(t.work, '.github/workflows/ci.yml', 'on: pull_request\n');
    await t.until(t.create().id, (c) => c.status === 'done');

    const blocked = await harness({ one: '.localcode/hooks.json' });
    blocked.reply.text = 'JOB BLOCKED: need a token';
    const chain = blocked.create();
    await blocked.until(chain.id, (c) => c.status === 'paused');
    blocked.reply.text = 'JOB DONE';
    blocked.runner.resume(chain.id);
    const paused = await blocked.until(chain.id, (c) => c.pauseReason === 'sensitive_changes');
    expect(paused.jobs[0]!.sensitiveFiles).toEqual(['.localcode/hooks.json']);
  });

  it('does not pause a chain that allows sensitive edits', async () => {
    const t = await harness({ one: '.localcode/hooks.json' });
    const chain = t.create({ allowSensitiveEdits: true });
    await t.until(chain.id, (c) => c.status === 'done');
  });

  it('keeps the worktree unmerged until the changes are approved', async () => {
    const t = await harness({ one: '.github/workflows/release.yml', two: 'src/two.ts' }, { parallel: true });
    const chain = t.create({ allowParallel: true });
    const paused = await t.until(chain.id, (c) => c.status === 'paused');
    expect(paused.pauseReason).toBe('sensitive_changes');
    expect(paused.jobs[0]!.worktreeBranch).toBeTruthy();
    expect(t.merged).not.toContain(paused.jobs[0]!.worktreeBranch);

    t.runner.resume(chain.id);
    const done = await t.until(chain.id, (c) => c.status === 'done');
    expect(t.merged).toContain(done.jobs[0]!.worktreeBranch);
    expect(t.turns.filter((title) => title === 'one')).toHaveLength(1);
  });

  it('pauses when the changes cannot be inspected', async () => {
    const t = await harness({ one: 'src/one.ts' });
    t.runner.sensitiveChangeDetector = async () => {
      throw new Error('git exploded');
    };
    const chain = t.create();
    const paused = await t.until(chain.id, (c) => c.status === 'paused');
    expect(paused.pauseReason).toBe('sensitive_changes');
    expect(paused.pauseMessage).toMatch(/git exploded/);
  });
});
