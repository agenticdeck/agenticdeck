import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, StoredMessage } from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  JobChainRunner,
  MAX_VERIFY_RETRIES,
  runVerifyCommand,
  type ChainHost,
  type JobChain,
  type TurnSettled,
} from '../src/runtime/job-chains.js';

const tmpDirs: string[] = [];

beforeEach(async () => {
  tmpDirs.length = 0;
});

afterEach(async () => {
  for (const d of tmpDirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function makeRepo() {
  const root = await makeTempDir('lc-verify-repo-');
  await fs.mkdir(path.join(root, 'main'));
  const main = path.join(root, 'main');
  git(main, 'init', '-b', 'work');
  git(main, 'config', 'user.email', 't@local');
  git(main, 'config', 'user.name', 'T');
  git(main, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(main, 'README.md'), '# verify\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-m', 'init');
  return { root, main };
}

interface HarnessOptions {
  workspacePath: string;
  autoPush?: boolean;
  onTurn?: (prompt: string, sessionId: string, attempt: number) => Promise<string> | string;
  createJobWorktree?: ChainHost['createJobWorktree'];
  mergeJobWorktree?: ChainHost['mergeJobWorktree'];
}

function createHarness(opts: HarnessOptions) {
  const db = new LocalCodeDatabase(':memory:');
  const workspace = db.createOrOpenWorkspace(opts.workspacePath);
  db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  if (opts.autoPush) db.updateWorkspaceGitSync(workspace.id, { autoPush: true });
  const source = db.createSession({
    workspaceId: workspace.id,
    title: 'source',
    backend: 'lmstudio',
  });

  const eventListeners = new Set<(e: AgentEvent) => void>();
  const settledListeners = new Set<(s: TurnSettled) => void>();
  const turns: Array<{ sessionId: string; prompt: string; modelNote?: string }> = [];
  const running = new Set<string>();
  let turnSeq = 0;

  const host: ChainHost = {
    subscribe: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onTurnSettled: (fn) => {
      settledListeners.add(fn);
      return () => settledListeners.delete(fn);
    },
    startTurn: async (sessionId, prompt, _overrideModelId, _attachments, options) => {
      const turnId = `t_${++turnSeq}`;
      const attempt = turns.filter((t) => t.sessionId === sessionId).length + 1;
      turns.push({ sessionId, prompt, modelNote: options?.modelNote });
      running.add(sessionId);
      const userMsg: StoredMessage = {
        id: `u_${turnId}`,
        sessionId,
        turnId,
        role: 'user',
        content: prompt,
        createdAt: Date.now(),
      };
      db.insertMessage(userMsg);
      for (const fn of eventListeners) fn({ type: 'turn_start', sessionId, turnId, userMessage: userMsg });

      setTimeout(async () => {
        const reply = opts.onTurn ? await opts.onTurn(prompt, sessionId, attempt) : 'Done.\n\nJOB DONE';
        const asstMsg: StoredMessage = {
          id: `a_${turnId}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: reply,
          createdAt: Date.now(),
        };
        db.insertMessage(asstMsg);
        running.delete(sessionId);
        for (const fn of eventListeners) fn({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
        for (const fn of settledListeners) fn({ sessionId, turnId, push: null });
      }, 10);

      return { turnId };
    },
    abortTurn: (sessionId) => running.delete(sessionId),
    isRunning: (sessionId) => running.has(sessionId),
    createJobWorktree: opts.createJobWorktree,
    mergeJobWorktree: opts.mergeJobWorktree,
    isStopping: false,
    turnFiles: { inFolder: () => [] },
  };

  const runner = new JobChainRunner(db, host);
  return { db, workspace, source, runner, turns };
}

async function waitForChain(runner: JobChainRunner, chainId: string, predicate: (c: JobChain) => boolean) {
  await vi.waitFor(
    () => {
      const c = runner.get(chainId);
      if (!c) throw new Error('chain missing');
      expect(predicate(c)).toBe(true);
    },
    { timeout: 10_000 }
  );
  return runner.get(chainId)!;
}

describe('Job chain verification gate', () => {
  it('advances normally when verifyCommand exits 0 and keeps the opted-in auto-all default', async () => {
    const { main } = await makeRepo();
    const h = createHarness({ workspacePath: main });
    await h.runner.start();

    const chain = h.runner.create({
      sourceSessionId: h.source.id,
      verifyCommand: 'node -e "process.exit(0)"',
      jobs: [
        { title: 'Job A', prompt: 'first' },
        { title: 'Job B', prompt: 'second' },
      ],
    });
    expect(chain.jobs[0]!.approvalMode).toBe('auto-all');
    expect(chain.maxVerifyRetries).toBe(MAX_VERIFY_RETRIES);

    const finished = await waitForChain(h.runner, chain.id, (c) => c.status === 'done');
    expect(finished.jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(finished.jobs[0]!.verifyAttempts ?? 0).toBe(0);
    expect(h.turns).toHaveLength(2);
    h.runner.dispose();
  });

  it('retries once on failure with filtered output and advances when retry 1 passes', async () => {
    const { main } = await makeRepo();
    const marker = path.join(main, 'fixed.ok');
    const script = path.join(main, 'verify-retry.cjs');
    await fs.writeFile(
      script,
      [
        "const fs = require('node:fs');",
        `if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0);`,
        "console.log('\\x1b[32m✓ pass 1\\x1b[0m\\n✓ pass 2\\n✓ pass 3\\n✓ pass 4');",
        "console.error('FAIL src/widget.test.ts:42 AssertionError: expected 1 to be 2');",
        'process.exit(1);',
      ].join('\n')
    );
    const verifyCmd = `node "${script}"`;

    const h = createHarness({
      workspacePath: main,
      onTurn: async (prompt, _sessionId, attempt) => {
        if (attempt === 2 && prompt.includes('verification gate failed')) {
          await fs.writeFile(marker, 'ok');
        }
        return 'Done.\n\nJOB DONE';
      },
    });
    await h.runner.start();

    const chain = h.runner.create({
      sourceSessionId: h.source.id,
      verifyCommand: verifyCmd,
      maxVerifyRetries: 2,
      jobs: [
        { title: 'Job A', prompt: 'implement widget' },
        { title: 'Job B', prompt: 'followup' },
      ],
    });

    const finished = await waitForChain(h.runner, chain.id, (c) => c.status === 'done');
    expect(finished.jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(finished.jobs[0]!.verifyAttempts).toBe(1);
    expect(h.turns).toHaveLength(3);
    // Retry turn ran in the same chat as Job A with filtered failure output (ANSI stripped, passing lines collapsed)
    expect(h.turns[1]!.sessionId).toBe(h.turns[0]!.sessionId);
    expect(h.turns[1]!.prompt).toContain('retry 1 of 2');
    expect(h.turns[1]!.prompt).toContain('AssertionError: expected 1 to be 2');
    expect(h.turns[1]!.prompt).toContain('passing test lines collapsed');
    expect(h.turns[1]!.prompt).not.toContain('\x1b[');
    h.runner.dispose();
  });

  it('caps retries at 2 and pauses with verify_failed when exhausted, then resets on resume', async () => {
    const { main } = await makeRepo();
    const flag = path.join(main, 'allow-pass');
    const script = path.join(main, 'verify-cap.cjs');
    await fs.writeFile(
      script,
      [
        "const fs = require('node:fs');",
        `if (fs.existsSync(${JSON.stringify(flag)})) process.exit(0);`,
        "console.error('ERROR: broken build');",
        'process.exit(2);',
      ].join('\n')
    );
    const verifyCmd = `node "${script}"`;

    const h = createHarness({ workspacePath: main });
    await h.runner.start();

    const chain = h.runner.create({
      sourceSessionId: h.source.id,
      verifyCommand: verifyCmd,
      maxVerifyRetries: 99, // must be clamped to MAX_VERIFY_RETRIES (2)
      jobs: [
        { title: 'Job A', prompt: 'break build' },
        { title: 'Job B', prompt: 'should not start yet' },
      ],
    });
    expect(chain.maxVerifyRetries).toBe(MAX_VERIFY_RETRIES);

    const paused = await waitForChain(h.runner, chain.id, (c) => c.status === 'paused');
    expect(paused.pauseReason).toBe('verify_failed');
    expect(paused.pauseMessage).toContain('exited with code 2');
    expect(paused.pauseMessage).toContain('ERROR: broken build');
    expect(paused.jobs[0]!.status).toBe('paused');
    expect(paused.jobs[0]!.reason).toBe('verify_failed');
    expect(paused.jobs[0]!.verifyAttempts).toBe(MAX_VERIFY_RETRIES);
    expect(paused.jobs[1]!.status).toBe('pending');
    // 1 initial turn + 2 retry turns = 3 turns total for Job A
    expect(h.turns).toHaveLength(1 + MAX_VERIFY_RETRIES);

    // Fix the repo and resume: verifyAttempts resets to 0 and chain completes
    await fs.writeFile(flag, 'ok');
    h.runner.resume(chain.id);
    const done = await waitForChain(h.runner, chain.id, (c) => c.status === 'done');
    expect(done.jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(done.jobs[0]!.verifyAttempts).toBe(0);
    h.runner.dispose();
  });

  it('runs verifyCommand in the job worktree cwd before merging and skips merge on verify_failed', async () => {
    const { root, main } = await makeRepo();
    const wtDir = path.join(root, 'wt-job-1');
    await fs.mkdir(wtDir);
    // File exists ONLY in the worktree, not in main checkout
    await fs.writeFile(path.join(wtDir, 'worktree-only.txt'), 'wt');

    const mergeCalls: string[] = [];
    const seenCwds: string[] = [];
    const h = createHarness({
      workspacePath: main,
      autoPush: true,
      createJobWorktree: async (_wsId, _sessId, branch) => ({ path: wtDir, branch }),
      mergeJobWorktree: async (_wsId, _wtPath, branch) => {
        mergeCalls.push(branch);
        return { ok: true, commitSha: 'abc1234' };
      },
    });
    const realRunner = h.runner.verifyRunner;
    h.runner.verifyRunner = async (cmd, cwd, options) => {
      seenCwds.push(cwd);
      return realRunner(cmd, cwd, options);
    };
    await h.runner.start();

    // Parallel mode with 2 independent jobs forces isolated worktrees
    const wtCheck = path.join(root, 'check-wt.cjs');
    await fs.writeFile(
      wtCheck,
      "const fs = require('node:fs'); process.exit(fs.existsSync('worktree-only.txt') ? 0 : 1);"
    );
    const passChain = h.runner.create({
      sourceSessionId: h.source.id,
      allowParallel: true,
      maxParallel: 2,
      verifyCommand: `node "${wtCheck}"`,
      maxVerifyRetries: 0,
      jobs: [
        { title: 'Job A', prompt: 'wt job A' },
        { title: 'Job B', prompt: 'wt job B' },
      ],
    });

    const passDone = await waitForChain(h.runner, passChain.id, (c) => c.status === 'done');
    expect(passDone.jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(seenCwds.length).toBe(2);
    expect(seenCwds.every((cwd) => cwd === wtDir)).toBe(true);
    expect(mergeCalls).toHaveLength(2);

    // Now verify that failing in the worktree skips mergeJobWorktree completely
    mergeCalls.length = 0;
    const failChain = h.runner.create({
      sourceSessionId: h.source.id,
      allowParallel: true,
      maxParallel: 2,
      verifyCommand: 'node -e "console.error(\'wt check failed\'); process.exit(1)"',
      maxVerifyRetries: 0,
      jobs: [
        { title: 'Job C', prompt: 'wt job C' },
        { title: 'Job D', prompt: 'wt job D' },
      ],
    });

    const failPaused = await waitForChain(h.runner, failChain.id, (c) => c.status === 'paused');
    expect(failPaused.pauseReason).toBe('verify_failed');
    expect(mergeCalls).toHaveLength(0);
    h.runner.dispose();
  });

  it('bounds very long failure output while keeping the tail', async () => {
    const { main } = await makeRepo();
    const res = await runVerifyCommand(
      'node -e "for (let i=0;i<300;i++) console.log(\'line \' + i + \' \' + \'x\'.repeat(30)); console.error(\'FINAL_FAILURE_MARKER\'); process.exit(1);"',
      main
    );
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('FINAL_FAILURE_MARKER');
    expect(res.output).toContain('earlier output omitted');
    expect(res.output.length).toBeLessThanOrEqual(4_000);
  });
});
