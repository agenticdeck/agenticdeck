import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitService, type AgentEvent, type GitHubService, type PrChecksStatus, type PullRequestInfo } from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import { recordAuditEvent } from '../src/runtime/audit-log.js';
import {
  buildPrSection,
  mergePrBody,
  pushChainBranch,
  upsertChainPr,
  type ChainPrInput,
} from '../src/runtime/job-chain-delivery.js';
import { JobChainRunner, type ChainHost, type JobChain, type TurnSettled } from '../src/runtime/job-chains.js';

const cleanups: Array<() => unknown> = [];
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await tmp('local-code-home-');
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

async function tmp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const checks = (state: PrChecksStatus['state']): PrChecksStatus => ({
  state,
  checks: [
    {
      name: 'build',
      status: state === 'pending' ? 'in_progress' : 'completed',
      conclusion: state === 'pending' ? null : state === 'passed' ? 'success' : 'failure',
      url: 'https://github.com/o/r/runs/1',
    },
  ],
});

/** A chain runner with a mocked host: every job reports JOB DONE, PR and CI calls are recorded. */
async function harness(ci: PrChecksStatus[] = [checks('passed')]) {
  const root = await tmp('local-code-pr-chain-');
  const work = path.join(root, 'work');
  await fs.mkdir(work);
  git(work, 'init', '-q', '-b', 'work');
  const db = new LocalCodeDatabase(path.join(root, 'state.db'));
  const ws = db.createOrOpenWorkspace(work);
  db.updateWorkspaceSecurity(ws.id, { trusted: true });
  const source = db.createSession({ workspaceId: ws.id, title: 'source', backend: 'lmstudio' });

  const events = new Set<(e: AgentEvent) => void>();
  const settles = new Set<(s: TurnSettled) => void>();
  const opened: ChainPrInput[] = [];
  const refs: string[] = [];
  const notes: string[] = [];
  const fail = { open: null as Error | null };
  let seq = 0;
  const host: ChainHost = {
    subscribe: (l) => (events.add(l), () => events.delete(l)),
    onTurnSettled: (l) => (settles.add(l), () => settles.delete(l)),
    startTurn: async (sessionId) => {
      const turnId = `t${++seq}`;
      setTimeout(() => {
        for (const l of events) l({ type: 'turn_start', sessionId, turnId, timestamp: Date.now() });
        db.insertMessage({ id: `m${turnId}`, sessionId, turnId, role: 'assistant', content: 'JOB DONE', createdAt: Date.now() });
        for (const l of events) l({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        for (const l of settles) l({ sessionId, turnId, push: null });
      }, 0);
      return { turnId };
    },
    abortTurn: () => true,
    isRunning: () => false,
    isStopping: false,
    turnFiles: { inFolder: () => [] },
    openChainPullRequest: async (_workspaceId, input) => {
      if (fail.open) throw fail.open;
      opened.push(input);
      return { number: 3, url: 'https://github.com/o/r/pull/3', headSha: 'abc123' };
    },
    getPrChecksStatus: async (_workspaceId, ref) => {
      refs.push(ref);
      return ci.length > 1 ? ci.shift()! : ci[0]!;
    },
  };
  const runner = new JobChainRunner(db, host);
  runner.ciTiming = { intervalMs: 5, timeoutMs: 2_000, appearMs: 2_000 };
  runner.subscribe((e) => e.type === 'job_chain_updated' && e.note && notes.push(e.note.content));
  await runner.start();
  cleanups.push(() => {
    runner.dispose();
    db.close();
  });
  const until = async (id: string, check: (c: JobChain) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const chain = runner.get(id)!;
      if (check(chain)) return chain;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out: ${JSON.stringify(runner.get(id))}`);
  };
  const create = (extra: Record<string, unknown> = {}) =>
    runner.create({ sourceSessionId: source.id, title: 'Ship it', jobs: [{ title: 'one', prompt: 'do one' }], ...extra });
  return { db, ws, runner, opened, refs, notes, fail, until, create };
}

describe('job chain Pull Request delivery', () => {
  it('leaves the default branch delivery unchanged', async () => {
    const h = await harness();
    const created = h.create();
    expect(created.deliveryMode).toBe('branch');
    const chain = await h.until(created.id, (c) => c.status === 'done');
    expect(chain.prUrl).toBeUndefined();
    expect(chain.ciStatus).toBeUndefined();
    expect(chain).not.toHaveProperty('waitForCiChecks');
    expect(h.opened).toEqual([]);
    expect(h.refs).toEqual([]);
  });

  it('refuses a base that is not a branch name instead of using the default one', async () => {
    const h = await harness();
    expect(() => h.create({ deliveryMode: 'pr', prBaseBranch: 'release candidate' })).toThrow('Not a branch name');
  });

  it('gives chains stored before this feature the branch delivery', async () => {
    const h = await harness();
    const stored = { ...h.create(), status: 'done' as const };
    delete (stored as Partial<JobChain>).deliveryMode;
    h.db.saveJobChain(stored);
    const again = new JobChainRunner(h.db, { subscribe: () => () => {}, onTurnSettled: () => () => {} } as never);
    expect(again.get(stored.id)!.deliveryMode).toBe('branch');
  });

  it('opens a PR with the chain and audit summary, without waiting for CI unless asked', async () => {
    const h = await harness();
    const created = h.create({ deliveryMode: 'pr', prBaseBranch: 'develop', prDraft: true });
    recordAuditEvent(h.db, {
      workspaceId: h.ws.id,
      chainId: created.id,
      eventType: 'verify_gate',
      actor: 'job-chain',
      details: { command: 'pnpm test', exitCode: 0, retryCount: 0, ok: true },
    });
    const chain = await h.until(created.id, (c) => c.status === 'done');
    expect(chain).toMatchObject({ prNumber: 3, prUrl: 'https://github.com/o/r/pull/3' });
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toMatchObject({ chainId: created.id, title: 'Ship it', base: 'develop', draft: true });
    expect(h.opened[0]!.section).toContain('1. one: done');
    expect(h.opened[0]!.section).toContain('### Verification Gates');
    expect(h.refs).toEqual([]);
    expect(h.notes.at(-1)).toContain('[#3](https://github.com/o/r/pull/3)');
  });

  it('is done once the checks pass', async () => {
    const h = await harness([checks('pending'), checks('passed')]);
    const created = h.create({ deliveryMode: 'pr', waitForCiChecks: true });
    const chain = await h.until(created.id, (c) => c.status === 'done');
    expect(chain.ciStatus).toBe('passed');
    // One pending poll, then two passing ones in a row
    expect(h.refs).toEqual(['abc123', 'abc123', 'abc123']);
    expect(h.notes.at(-1)).toContain('CI checks: passed');
  });

  it('pauses with ci_failed and the failing links, and checks again on Resume', async () => {
    const ci = [checks('failed')];
    const h = await harness(ci);
    const created = h.create({ deliveryMode: 'pr', waitForCiChecks: true });
    const paused = await h.until(created.id, (c) => c.status === 'paused');
    expect(paused).toMatchObject({ pauseReason: 'ci_failed', ciStatus: 'failed' });
    expect(paused.pauseMessage).toContain('build (failure): https://github.com/o/r/runs/1');
    expect(paused.jobs[0]!.status).toBe('done');

    ci[0] = checks('passed');
    h.runner.resume(created.id);
    const done = await h.until(created.id, (c) => c.status === 'done');
    expect(done.ciStatus).toBe('passed');
    expect(h.opened).toHaveLength(2);
  });

  it('pauses with ci_failed when the checks time out or never appear', async () => {
    const h = await harness([checks('pending')]);
    h.runner.ciTiming = { intervalMs: 5, timeoutMs: 40, appearMs: 40 };
    const slow = h.create({ deliveryMode: 'pr', waitForCiChecks: true });
    const timedOut = await h.until(slow.id, (c) => c.status === 'paused');
    expect(timedOut.pauseReason).toBe('ci_failed');
    expect(timedOut.pauseMessage).toContain("didn't finish");

    const none = await harness([{ state: 'pending', checks: [] }]);
    none.runner.ciTiming = { intervalMs: 5, timeoutMs: 5_000, appearMs: 40 };
    const chain = none.create({ deliveryMode: 'pr', waitForCiChecks: true });
    expect((await none.until(chain.id, (c) => c.status === 'paused')).pauseMessage).toContain('No CI checks appeared');
  });

  it('pauses with error when the PR cannot be opened', async () => {
    const h = await harness();
    h.fail.open = new Error('Failed to create pull request (422)');
    const created = h.create({ deliveryMode: 'pr' });
    const chain = await h.until(created.id, (c) => c.status === 'paused');
    expect(chain.pauseReason).toBe('error');
    expect(chain.pauseMessage).toContain('422');
  });

  it('stops watching CI when the chain is paused or cancelled', async () => {
    const h = await harness([checks('pending')]);
    const created = h.create({ deliveryMode: 'pr', waitForCiChecks: true });
    await h.until(created.id, (c) => c.ciStatus === 'pending');
    expect(h.runner.pause(created.id)).toMatchObject({ status: 'paused', pauseReason: 'user' });
    const polls = h.refs.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(h.refs.length).toBe(polls);
    h.runner.resume(created.id);
    await h.until(created.id, (c) => c.ciStatus === 'pending');
    expect(h.runner.cancel(created.id).status).toBe('cancelled');
  });
});

describe('Pull Request delivery git and API steps', () => {
  async function repoWithOrigin() {
    const root = await tmp('local-code-pr-git-');
    const origin = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, work);
    for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k!, v!);
    const commit = async (file: string) => {
      await fs.writeFile(path.join(work, file), file);
      git(work, 'add', '-A');
      git(work, 'commit', '-q', '-m', file);
      return git(work, 'rev-parse', 'HEAD');
    };
    await commit('a');
    git(work, 'push', '-q', '-u', 'origin', 'main');
    return { work, origin, commit };
  }

  it('never pushes to main or the target branch', async () => {
    const { work, origin, commit } = await repoWithOrigin();
    const main = git(origin, 'rev-parse', 'main');
    const sha = await commit('b');
    const fromMain = await pushChainBranch(new GitService(), work, { chainId: 'c1' });
    expect(fromMain).toEqual({ head: 'agenticdeck-pr/c1', base: 'main', headSha: sha });
    expect(git(origin, 'rev-parse', 'main')).toBe(main);
    expect(git(origin, 'rev-parse', 'agenticdeck-pr/c1')).toBe(sha);

    git(work, 'switch', '-q', '-c', 'develop');
    expect((await pushChainBranch(new GitService(), work, { chainId: 'c2', base: 'develop' })).head).toBe('agenticdeck-pr/c2');
    git(work, 'switch', '-q', '-c', 'work');
    expect((await pushChainBranch(new GitService(), work, { chainId: 'c3' })).head).toBe('work');
    expect(git(origin, 'rev-parse', 'main')).toBe(main);
  });

  it('never forces: a remote branch with other commits stops the delivery', async () => {
    const { work, origin, commit } = await repoWithOrigin();
    git(work, 'switch', '-q', '-c', 'work');
    const first = await commit('b');
    const remoteTip = await commit('c');
    git(work, 'push', '-q', 'origin', 'work');
    // Behind the remote: it already holds this work
    git(work, 'reset', '-q', '--hard', first);
    expect((await pushChainBranch(new GitService(), work, { chainId: 'c1' })).headSha).toBe(remoteTip);
    // Diverged
    await commit('d');
    await expect(pushChainBranch(new GitService(), work, { chainId: 'c1' })).rejects.toMatchObject({ reason: 'push_conflict' });
    expect(git(origin, 'rev-parse', 'work')).toBe(remoteTip);
  });

  it('updates its own section of an open PR and keeps the rest of the body', async () => {
    const pr = (body: string) => ({ number: 5, htmlUrl: 'https://github.com/o/r/pull/5', body }) as PullRequestInfo;
    let body = 'Written by a person.';
    let exists = false;
    const calls: string[] = [];
    const github = {
      findOpenPullRequest: async () => (exists ? pr(body) : null),
      createPullRequest: async (_t: string, _o: string, _r: string, input: { body: string }) => {
        calls.push('create');
        return pr(input.body);
      },
      updatePullRequest: async (_t: string, _o: string, _r: string, _n: number, patch: { body: string }) => {
        calls.push('update');
        body = patch.body;
        return pr(body);
      },
    } as unknown as GitHubService;
    const send = (section: string) =>
      upsertChainPr(github, 't', { owner: 'o', repo: 'r' }, { head: 'work', base: 'main' }, {
        chainId: 'c1',
        title: 'x',
        draft: false,
        section,
      });

    await send('first');
    exists = true;
    await send('second');
    await send('third');
    expect(calls).toEqual(['create', 'update', 'update']);
    expect(body).toBe('Written by a person.\n\n<!-- agenticdeck-chain:c1 -->\nthird\n<!-- /agenticdeck-chain:c1 -->');
  });

  it('keeps the body within GitHub limits and mentions nobody', () => {
    expect(mergePrBody('', 'c1', 'x'.repeat(100_000)).length).toBeLessThanOrEqual(65_536);
    const section = buildPrSection({ title: 'Bump @someone', jobs: [] }, '`@types/node` and @other');
    expect(section).not.toContain('Bump @someone');
    expect(section).not.toContain('and @other');
    expect(section).toContain('`@types/node`');
  });
});
