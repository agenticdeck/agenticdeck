import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, SessionBackend, StoredMessage } from '@local-code/core';
import { GitService, runGit } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  JobChainRunner,
  fallbackOrder,
  jobFooter,
  jobSettingsFrom,
  parseJobMarker,
  resetFromError,
  isLimitReply,
  usageResetAt,
  type ChainHost,
  type JobChain,
  type JobChainUpdatedEvent,
  type TurnSettled,
} from '../src/runtime/job-chains.js';
import { branchAlreadyMerged, mergeWorktreeBranch } from '../src/runtime/job-worktree-merge.js';

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-home-'));
  tmpDirs.push(home);
  process.env.LOCAL_CODE_HOME = home;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) {
    mockLlm.closeAllConnections?.();
    await new Promise<void>((r) => mockLlm!.close(() => r()));
  }
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repo on `work`, optionally cloned from a bare origin (for Always push). */
async function makeRepo(withOrigin = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-chain-'));
  tmpDirs.push(root);
  const work = path.join(root, 'work');
  const origin = path.join(root, 'origin.git');
  if (withOrigin) {
    git(root, 'init', '--bare', '-b', 'main', origin);
    git(root, 'clone', origin, work);
  } else {
    await fs.mkdir(work);
    git(work, 'init', '-b', 'work');
  }
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
  await fs.writeFile(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  if (withOrigin) git(work, 'push', '-u', 'origin', 'main');
  return { root, work, origin };
}

type LlmMessage = { role: string; content: unknown };

/**
 * Mock LM Studio. The tag in the newest user message picks the reply:
 * `[ok:<file>]` writes the file and ends with JOB DONE, `[blocked]`, `[nomark]`, `[err]` (HTTP 500),
 * `[quota:<unix s>]` (HTTP 429 usage limit), `[gate]` (waits for `release()`), and the
 * continue prompt ends with JOB DONE.
 */
async function startMockLlm() {
  const requests: LlmMessage[][] = [];
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let atGate!: () => void;
  const gateReached = new Promise<void>((r) => (atGate = r));
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const messages = (JSON.parse(body || '{}') as { messages?: LlmMessage[] }).messages ?? [];
      requests.push(messages);
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const text = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '');
      const toolSteps = messages.filter((m) => m.role === 'tool').length;
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const reply = (content: string) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        send({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      };
      const quota = /\[quota:(\d+)\]/.exec(text);
      const ok = /\[ok:([\w.]+)\]/.exec(text);
      if (/Continue this job where it stopped/.test(text)) return reply('Finished the rest.\n\nJOB DONE');
      if (quota) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Claude AI usage limit reached|${quota[1]}` }));
        return;
      }
      if (text.includes('[err]')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'model crashed' }));
        return;
      }
      if (text.includes('[blocked]')) return reply('I need a GitHub token.\n\nJOB BLOCKED: missing token');
      if (text.includes('[nomark]')) return reply('All done, I think.');
      const limitReply = /\[limitreply:(\d+)\]/.exec(text);
      if (limitReply) return reply(`You've hit your 5-hour limit · resets ${new Date(Number(limitReply[1]) * 1000).toISOString()}`);
      if (text.includes('[gate]')) {
        atGate();
        await released;
        if (!res.writableEnded && !res.destroyed) reply('Gate passed.\n\nJOB DONE');
        return;
      }
      if (ok && toolSteps === 0) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        send({
          choices: [{
            delta: { tool_calls: [{ index: 0, id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: ok[1], content: `${ok[1]}\n` }) } }] },
            finish_reason: 'tool_calls',
          }],
        });
        res.end('data: [DONE]\n\n');
        return;
      }
      reply('Wrote it.\n\n**JOB DONE**');
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`, requests, release, gateReached };
}

const json = { 'Content-Type': 'application/json' };

async function setup(llmUrl: string, work: string, dbPath = ':memory:') {
  daemon = await startDaemon({ port: 0, dbPath });
  const base = daemon.url;
  const events: AgentEvent[] = [];
  const chainEvents: JobChainUpdatedEvent[] = [];
  daemon.sessions.subscribe((e) => events.push(e));
  daemon.sessions.chains.subscribe((e) => {
    if (e.type === 'job_chain_updated') chainEvents.push(e);
  });
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });
  const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })).json()) as { workspace: { id: string } };
  daemon.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  const source = ((await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id, approvalMode: 'auto-all' }) })).json()) as {
    session: { id: string };
  }).session;
  await fetch(`${base}/api/sessions/${source.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ thinkingMode: 'low' }) });
  const create = async (jobs: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}/api/job-chains`, { method: 'POST', headers: json, body: JSON.stringify({ sourceSessionId: source.id, jobs, ...extra }) });
    expect(res.status).toBe(201);
    return ((await res.json()) as { chain: JobChain }).chain;
  };
  const get = async (id: string) => ((await (await fetch(`${base}/api/job-chains/${id}`)).json()) as { chain: JobChain }).chain;
  const post = async (id: string, action: string, body: unknown = {}) =>
    fetch(`${base}/api/job-chains/${id}/${action}`, { method: 'POST', headers: json, body: JSON.stringify(body) });
  const messages = async (sessionId: string) =>
    ((await (await fetch(`${base}/api/sessions/${sessionId}/messages`)).json()) as { messages: StoredMessage[] }).messages;
  const waitFor = async (check: () => boolean | Promise<boolean>, what: string, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  const waitStatus = async (id: string, status: JobChain['status']) => {
    await waitFor(async () => (await get(id)).status === status, `chain ${status}`);
    return get(id);
  };
  return { base, workspace, source, events, chainEvents, create, get, post, messages, waitFor, waitStatus };
}

describe('Job chains: helpers', () => {
  it('reads the final marker line, ignoring markdown emphasis', () => {
    expect(parseJobMarker('Did it.\n\nJOB DONE')).toEqual({ kind: 'done' });
    expect(parseJobMarker('Did it.\n**JOB DONE**\n')).toEqual({ kind: 'done' });
    expect(parseJobMarker('`JOB BLOCKED: no token`')).toEqual({ kind: 'blocked', reason: 'no token' });
    expect(parseJobMarker('JOB DONE\nthen more text')).toEqual({ kind: 'none' });
    expect(parseJobMarker('')).toEqual({ kind: 'none' });
  });

  it('finds the usage-limit reset time in the error or the usage windows', () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    expect(resetFromError('Claude AI usage limit reached|1798000000', now)).toBe(1798000000 * 1000);
    expect(resetFromError('limit reached, resets 2026-12-22T15:00:00Z', now)).toBe(Date.parse('2026-12-22T15:00:00Z'));
    expect(resetFromError('usage limit reached', now)).toBeNull();
    // Claude CLI wall-clock form, in the named zone (Sao Paulo is UTC-3): next 1am there is 04:00Z tomorrow
    expect(resetFromError("You've hit your 5-hour limit · resets 1am (America/Sao_Paulo)", now)).toBe(Date.parse('2026-12-23T04:00:00Z'));
    expect(resetFromError('resets 11:30pm (UTC)', now)).toBe(Date.parse('2026-12-22T23:30:00Z'));
    expect(resetFromError('resets 9am (UTC)', now)).toBe(Date.parse('2026-12-23T09:00:00Z'));
    expect(resetFromError('resets Dec 24, 1am (America/Sao_Paulo)', now)).toBe(Date.parse('2026-12-24T04:00:00Z'));
    expect(isLimitReply("You've hit your 5-hour limit · resets 1am (America/Sao_Paulo)")).toBe(true);
    expect(isLimitReply('Claude AI usage limit reached|1798000000')).toBe(true);
    expect(isLimitReply('All done, I think.')).toBe(false);
    expect(isLimitReply(`Long report about rate limits. ${'x'.repeat(500)}`)).toBe(false);
    const windows = [
      { group: 'Claude', label: '5-hour limit', usedPercent: 100, resetsAt: '2026-12-22T12:00:00Z' },
      { group: 'Claude', label: 'Weekly limit', usedPercent: 40, resetsAt: '2026-12-25T00:00:00Z' },
    ];
    expect(usageResetAt(windows, now)).toBe(Date.parse('2026-12-22T12:00:00Z'));
    expect(usageResetAt([{ ...windows[1]! }], now)).toBeNull();
    expect(usageResetAt(null, now)).toBeNull();
  });

  it('tells only the last job to do the local build', () => {
    expect(jobFooter(1, 3, 'A')).toContain('Skip the local build');
    expect(jobFooter(3, 3, 'C')).toContain('This is the last job');
    expect(jobFooter(2, 3, 'B')).toContain('`JOB DONE`');
  });

  it('defaults chain job approvalMode to auto-edit unless the workspace is trusted and opted into Auto-All', () => {
    expect(jobSettingsFrom(null).approvalMode).toBe('auto-edit');
    expect(jobSettingsFrom({ approvalMode: 'auto-all', backend: 'claude-code' } as never)).toMatchObject({
      backend: 'claude-code',
      approvalMode: 'auto-edit',
    });
    expect(jobSettingsFrom(null, { trusted: true, allowAutonomousAutoAll: false }).approvalMode).toBe('auto-edit');
    expect(jobSettingsFrom(null, { trusted: false, allowAutonomousAutoAll: true }).approvalMode).toBe('auto-edit');
    expect(jobSettingsFrom(null, { trusted: true, allowAutonomousAutoAll: true }).approvalMode).toBe('auto-all');
  });
});

describe('Job chains', () => {
  it('runs 3 jobs one after another in new chats, with the footer only in the model request, and notes the result in the source chat', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { source, events, chainEvents, create, waitStatus, messages, base } = await setup(llm.url, work);
    const chain = await create([
      { title: 'First job', prompt: 'Do one [ok:one.txt]' },
      { title: 'Second job', prompt: 'Do two [ok:two.txt]' },
      { title: 'Third job', prompt: 'Do three [ok:three.txt]' },
    ]);
    expect(chain).toMatchObject({ status: 'running', sourceSessionId: source.id, title: 'First job + 2 more' });
    expect(chain.jobs.map((j) => j.status)).toEqual(['pending', 'pending', 'pending']);
    // Defaults copied from the source chat
    expect(chain.jobs[0]).toMatchObject({ backend: 'lmstudio', approvalMode: 'auto-all', thinkingMode: 'low' });

    const done = await waitStatus(chain.id, 'done');
    expect(done.jobs.map((j) => j.status)).toEqual(['done', 'done', 'done']);
    const sessions = done.jobs.map((j) => j.sessionId!);
    expect(new Set(sessions).size).toBe(3);
    expect(sessions).not.toContain(source.id);
    for (const f of ['one.txt', 'two.txt', 'three.txt']) await expect(fs.readFile(path.join(work, f), 'utf8')).resolves.toBe(`${f}\n`);

    // Never two chain turns at once: each job starts after the previous one completed
    const starts = sessions.map((id) => events.findIndex((e) => e.type === 'turn_start' && e.sessionId === id));
    const ends = sessions.map((id) => events.findIndex((e) => e.type === 'turn_complete' && e.sessionId === id));
    expect(starts[1]!).toBeGreaterThan(ends[0]!);
    expect(starts[2]!).toBeGreaterThan(ends[1]!);

    // Chat named after the job, prompt stored as typed, footer only sent to the model
    const listed = (await (await fetch(`${base}/api/sessions`)).json()) as { sessions: Array<{ id: string; title: string }> };
    expect(listed.sessions.find((s) => s.id === sessions[0])?.title).toBe('First job');
    const firstMessages = await messages(sessions[0]!);
    const userMsg = firstMessages.find((m) => m.role === 'user')!;
    expect(userMsg.content).toBe('Do one [ok:one.txt]');
    expect(userMsg.content).not.toContain('JOB DONE');
    const firstRequest = llm.requests.find((r) => JSON.stringify(r).includes('Do one'))!;
    const sentUser = firstRequest.filter((m) => m.role === 'user').pop()!;
    expect(String(sentUser.content)).toContain('AgenticDeck job chain: job 1 of 3');
    expect(String(sentUser.content)).toContain('Skip the local build');
    const lastRequest = llm.requests.find((r) => JSON.stringify(r).includes('Do three'))!;
    expect(JSON.stringify(lastRequest)).toContain('This is the last job');

    // Summary note in the source chat: a stored system note, not a turn
    const notes = (await messages(source.id)).filter((m) => m.role === 'system');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content).toContain('Job chain "First job + 2 more": done');
    expect(notes[0]!.content).toContain('| 3 | Third job | Third job |');
    expect(events.some((e) => e.type === 'turn_start' && e.sessionId === source.id)).toBe(false);
    expect(chainEvents.some((e) => e.note?.sessionId === source.id)).toBe(true);
    // Each job's commit is recorded when HEAD moves (none here: Always push is off and the mock doesn't commit)
    expect(done.jobs.every((j) => j.commitSha === null)).toBe(true);
  });

  it('pauses on JOB BLOCKED, then resumes in the same chat; cancel stops the rest', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { create, waitStatus, post, get, messages, source } = await setup(llm.url, work);
    const chain = await create([
      { title: 'Needs token', prompt: 'Publish [blocked]' },
      { title: 'After', prompt: 'Later [gate]' },
      { title: 'Last', prompt: 'Last [ok:last.txt]' },
    ]);
    const paused = await waitStatus(chain.id, 'paused');
    expect(paused).toMatchObject({ pauseReason: 'blocked', pauseMessage: 'missing token' });
    expect(paused.jobs.map((j) => j.status)).toEqual(['paused', 'pending', 'pending']);
    const note = (await messages(source.id)).filter((m) => m.role === 'system').pop()!;
    expect(note.content).toContain('paused (blocked)');
    expect(note.content).toContain('paused: blocked');

    // Resume: the blocked job continues in its own chat
    expect((await post(chain.id, 'resume')).status).toBe(200);
    await llm.gateReached;
    const running = await get(chain.id);
    expect(running.jobs[0]).toMatchObject({ status: 'done', sessionId: paused.jobs[0]!.sessionId, attempts: 2 });
    expect(running.jobs[1]!.status).toBe('running');
    const firstChat = await messages(paused.jobs[0]!.sessionId!);
    expect(firstChat.filter((m) => m.role === 'user').map((m) => m.content)[1]).toMatch(/^Continue this job where it stopped\. It stopped before \(blocked: missing token\)/);

    // Cancel while job 2 runs: its turn is stopped and job 3 never starts
    const cancelled = (await (await post(chain.id, 'cancel')).json()) as { chain: JobChain };
    expect(cancelled.chain.status).toBe('cancelled');
    expect(cancelled.chain.jobs.map((j) => j.status)).toEqual(['done', 'cancelled', 'cancelled']);
    llm.release();
    await new Promise((r) => setTimeout(r, 300));
    const after = await get(chain.id);
    expect(after.status).toBe('cancelled');
    expect(after.jobs[2]!.sessionId).toBeNull();
    await expect(fs.stat(path.join(work, 'last.txt'))).rejects.toThrow();
    expect((await post(chain.id, 'resume')).status).toBe(409);
  });

  it('pauses on a missing marker and on an error; resume from a given job skips the earlier one', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { create, waitStatus, post, base } = await setup(llm.url, work);
    const chain = await create([
      { title: 'No marker', prompt: 'Work [nomark]' },
      { title: 'Crash', prompt: 'Work [err]' },
      { title: 'Fine', prompt: 'Work [ok:fine.txt]' },
    ]);
    const noMarker = await waitStatus(chain.id, 'paused');
    expect(noMarker.pauseReason).toBe('missing_marker');

    // Edit pending jobs: change job 3's title, then resume from job 2 (job 1 is skipped)
    const edit = await fetch(`${base}/api/job-chains/${chain.id}/pending-jobs`, {
      method: 'PUT', headers: json,
      body: JSON.stringify({ jobs: [{ id: noMarker.jobs[1]!.id }, { id: noMarker.jobs[2]!.id, title: 'Fine, renamed' }] }),
    });
    expect(edit.status).toBe(200);
    const badEdit = await fetch(`${base}/api/job-chains/${chain.id}/pending-jobs`, { method: 'PUT', headers: json, body: JSON.stringify({ jobs: [{ id: noMarker.jobs[0]!.id }] }) });
    expect(badEdit.status).toBe(409);
    expect((await post(chain.id, 'resume', { fromJobId: noMarker.jobs[1]!.id })).status).toBe(200);
    const errored = await waitStatus(chain.id, 'paused');
    expect(errored.pauseReason).toBe('error');
    expect(errored.pauseMessage).toContain('model crashed');
    expect(errored.jobs.map((j) => j.status)).toEqual(['skipped', 'paused', 'pending']);
    expect(errored.jobs[2]!.title).toBe('Fine, renamed');

    // Resume from job 3 in a fresh state
    await post(chain.id, 'resume', { fromJobId: errored.jobs[2]!.id });
    const done = await waitStatus(chain.id, 'done');
    expect(done.jobs.map((j) => j.status)).toEqual(['skipped', 'skipped', 'done']);
  });

  it('starts no new job while unstarted jobs are being edited', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { create, waitStatus, base } = await setup(llm.url, work);
    const chain = await create([{ title: 'One', prompt: 'Write [ok:one.txt]' }, { title: 'Two', prompt: 'Write [ok:two.txt]' }]);
    const url = `${base}/api/job-chains/${chain.id}/job-edit`;
    const save = (jobs: unknown[]) => fetch(url, { method: 'PUT', headers: json, body: JSON.stringify({ jobs }) });
    const read = async () => ((await (await fetch(`${base}/api/job-chains/${chain.id}`)).json()) as { chain: typeof chain }).chain;
    expect((await fetch(url, { method: 'POST' })).status).toBe(200);
    const second = chain.jobs[1]!.id;
    // The first job may already be running: it finishes, the second is held back
    let held = await read();
    for (let i = 0; i < 200 && held.jobs.some((j) => j.status === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 25));
      held = await read();
    }
    await new Promise((r) => setTimeout(r, 100));
    expect((await read()).jobs[1]!.status).toBe('pending');
    expect((await save([{ id: second, backend: 'nope' }])).status).toBe(400);
    expect((await read()).editingJobs).toBe(true);
    expect((await save([{ id: second, thinkingMode: 'high' }])).status).toBe(200);
    const done = await waitStatus(chain.id, 'done');
    expect(done.editingJobs).toBeUndefined();
    expect(done.jobs[1]!.thinkingMode).toBe('high');
    expect((await save([{ id: second, thinkingMode: 'low' }])).status).toBe(409);
  });

  it('pauses on a push failure from Always push', async () => {
    const { work, root } = await makeRepo(true);
    const llm = await startMockLlm();
    const { create, waitStatus, workspace, base } = await setup(llm.url, work);
    const on = await fetch(`${base}/api/workspaces/${workspace.id}/git-sync`, { method: 'PUT', headers: json, body: JSON.stringify({ autoPush: true, workBranch: 'work', writeRules: false }) });
    expect(on.status).toBe(200);
    // GitHub becomes unreachable: the turn-end push fails
    git(work, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
    const chain = await create([{ title: 'Push me', prompt: 'Write [ok:pushed.txt]' }, { title: 'Next', prompt: 'Next [ok:next.txt]' }]);
    const paused = await waitStatus(chain.id, 'paused');
    expect(paused.pauseReason).toBe('push_conflict');
    expect(paused.pauseMessage).toContain('push failed');
    // The turn-end commit is the job's commit
    expect(paused.jobs[0]!.commitSha).toBe(git(work, 'rev-parse', 'HEAD'));
    expect(paused.jobs[1]!.status).toBe('pending');
  });

  it('stores the usage-limit reset time and resumes by itself then when auto-resume is on', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { create, waitStatus, get, source, messages } = await setup(llm.url, work);
    const resetSec = Math.floor(Date.now() / 1000) + 2;
    const chain = await create([{ title: 'Quota', prompt: `Work [quota:${resetSec}]` }], { autoResume: true });
    const paused = await waitStatus(chain.id, 'paused');
    expect(paused).toMatchObject({ pauseReason: 'usage_limit', resumeAt: resetSec * 1000, autoResume: true });
    const note = (await messages(source.id)).filter((m) => m.role === 'system').pop()!;
    expect(note.content).toContain('The chain resumes by itself then.');
    // At the reset time it continues in the same chat (the continue prompt finishes the job)
    const done = await waitStatus(chain.id, 'done');
    expect(done.jobs[0]).toMatchObject({ status: 'done', sessionId: paused.jobs[0]!.sessionId, attempts: 2 });
    expect((await get(chain.id)).resumeAt).toBeNull();
  });

  it('treats a reply that is only a usage-limit notice as a usage-limit pause, also for chains stored before', async () => {
    const { root, work } = await makeRepo();
    const llm = await startMockLlm();
    const dbPath = path.join(root, 'state.db');
    const first = await setup(llm.url, work, dbPath);
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    const chain = await first.create([{ title: 'Limit', prompt: `Work [limitreply:${resetSec}]` }], { autoResume: true });
    const paused = await first.waitStatus(chain.id, 'paused');
    expect(paused).toMatchObject({ pauseReason: 'usage_limit', resumeAt: resetSec * 1000 });
    expect(paused.jobs[0]).toMatchObject({ status: 'paused', reason: 'usage_limit' });

    // A chain stored as "no JOB DONE line" by an older version is fixed on the next start
    await daemon!.close();
    daemon = null;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT chain_json FROM job_chains WHERE id = ?').get(chain.id) as { chain_json: string };
    const stored = JSON.parse(row.chain_json);
    stored.pauseReason = 'missing_marker';
    stored.resumeAt = null;
    stored.jobs[0].reason = 'missing_marker';
    db.prepare('UPDATE job_chains SET chain_json = ? WHERE id = ?').run(JSON.stringify(stored), chain.id);
    db.close();
    const second = await setup(llm.url, work, dbPath);
    const fixed = await second.get(chain.id);
    expect(fixed).toMatchObject({ status: 'paused', pauseReason: 'usage_limit', resumeAt: resetSec * 1000 });
    expect(fixed.jobs[0]!.reason).toBe('usage_limit');
  });

  it('counts a running chain in runningTurns, and continues after a restart', async () => {
    const { root, work } = await makeRepo();
    const llm = await startMockLlm();
    const dbPath = path.join(root, 'state.db');
    const first = await setup(llm.url, work, dbPath);
    const chain = await first.create([
      { title: 'Long job', prompt: 'Slow [gate]' },
      { title: 'Second', prompt: 'Then [ok:second.txt]' },
    ]);
    await llm.gateReached;
    const turns = daemon!.sessions.runningTurns();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ chainId: chain.id, title: 'Long job: Job chain "Long job + 1 more" (job 1 of 2)' });
    const jobChat = (await first.get(chain.id)).jobs[0]!.sessionId!;

    // Close mid-job: the chain stays running in the database (not paused as "stopped")
    await daemon!.close();
    daemon = null;
    const second = await setup(llm.url, work, dbPath);
    const done = await second.waitStatus(chain.id, 'done');
    expect(done.jobs[0]).toMatchObject({ status: 'done', sessionId: jobChat });
    expect(done.jobs[1]!.status).toBe('done');
    const userMessages = (await second.messages(jobChat)).filter((m) => m.role === 'user').map((m) => m.content);
    expect(userMessages[0]).toBe('Slow [gate]');
    expect(userMessages[1]).toMatch(/^Continue this job where it stopped/);
    expect(daemon!.sessions.runningTurns()).toEqual([]);
    llm.release();
  });

  it('flags a chain that waits for another chat to finish, and clears the flag when the job starts', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { create, get, waitFor, waitStatus } = await setup(llm.url, work);
    const busy = await create([{ title: 'Busy', prompt: 'Slow [gate]' }]);
    await llm.gateReached;
    const waiting = await create([{ title: 'Next', prompt: 'Then [ok:next.txt]' }]);
    await waitFor(async () => (await get(waiting.id)).waitingForChat === true, 'the waiting flag', 3000);
    expect((await get(waiting.id)).jobs[0]!.status).toBe('pending');

    llm.release();
    await waitStatus(busy.id, 'done');
    expect((await waitStatus(waiting.id, 'done')).waitingForChat).toBe(false);
  });

  it('rejects bad requests', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, workspace, source } = await setup(llm.url, work);
    const post = (body: unknown) => fetch(`${base}/api/job-chains`, { method: 'POST', headers: json, body: JSON.stringify(body) });
    expect((await post({ workspaceId: workspace.id, jobs: [] })).status).toBe(400);
    expect((await post({ workspaceId: workspace.id, jobs: [{ title: 'x', prompt: '  ' }] })).status).toBe(400);
    expect((await post({ sourceSessionId: source.id, jobs: [{ prompt: 'x', backend: 'nope' }] })).status).toBe(400);
    expect((await post({ sourceSessionId: 'missing', jobs: [{ prompt: 'x' }] })).status).toBe(404);
    expect((await fetch(`${base}/api/job-chains/missing`)).status).toBe(404);
    expect((await fetch(`${base}/api/job-chains/missing/pause`, { method: 'POST' })).status).toBe(404);
    const list = (await (await fetch(`${base}/api/job-chains?workspaceId=${workspace.id}`)).json()) as { chains: unknown[] };
    expect(list.chains).toEqual([]);
  });

  it('persists and toggles allowAgentFallback through POST and PATCH', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, source, waitStatus } = await setup(llm.url, work);
    const createdRes = await fetch(`${base}/api/job-chains`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        sourceSessionId: source.id,
        allowAgentFallback: true,
        jobs: [{ title: 'Paused', prompt: 'Block [blocked]' }],
      }),
    });
    expect(createdRes.status).toBe(201);
    const { chain } = (await createdRes.json()) as { chain: JobChain };
    expect(chain.allowAgentFallback).toBe(true);
    await waitStatus(chain.id, 'paused');

    const patchRes = await fetch(`${base}/api/job-chains/${chain.id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ allowAgentFallback: false }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { chain: JobChain }).chain.allowAgentFallback).toBe(false);
  });

  it('pausing a running chain immediately aborts the active job and resumes in the same chat', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { create, waitStatus, post, messages } = await setup(llm.url, work);
    const chain = await create([
      { title: 'Slow job', prompt: 'Work [gate]' },
      { title: 'Next job', prompt: 'Next [ok:next.txt]' },
    ]);
    await llm.gateReached;

    // Pause while Job 1 is blocked mid-turn — must stop Job 1 immediately without releasing the gate
    expect((await post(chain.id, 'pause')).status).toBe(200);
    const paused = await waitStatus(chain.id, 'paused');
    expect(paused).toMatchObject({ status: 'paused', pauseReason: 'user', pauseRequested: false });
    expect(paused.jobs[0]).toMatchObject({ status: 'paused', reason: 'user', attempts: 1 });
    expect(paused.jobs[1]).toMatchObject({ status: 'pending', attempts: 0 });
    expect(daemon!.sessions.isRunning(paused.jobs[0]!.sessionId!)).toBe(false);

    // Resume continues Job 1 in its own chat, then runs Job 2
    expect((await post(chain.id, 'resume')).status).toBe(200);
    const done = await waitStatus(chain.id, 'done');
    expect(done.jobs[0]).toMatchObject({ status: 'done', sessionId: paused.jobs[0]!.sessionId, attempts: 2 });
    expect(done.jobs[1]).toMatchObject({ status: 'done', attempts: 1 });
    const job1Msgs = await messages(paused.jobs[0]!.sessionId!);
    expect(job1Msgs.filter((m) => m.role === 'user')[1]!.content).toMatch(
      /^Continue this job where it stopped\. It stopped before \(paused by the user\)/
    );
    await expect(fs.readFile(path.join(work, 'next.txt'), 'utf8')).resolves.toBe('next.txt\n');
  });
});

describe('job chain agent fallback on quota limit', () => {
  it('orders fallback agents with cloud CLIs before local model', () => {
    expect(fallbackOrder('claude-code')).toEqual(['antigravity', 'codex', 'lmstudio']);
    expect(fallbackOrder('antigravity')).toEqual(['claude-code', 'codex', 'lmstudio']);
    expect(fallbackOrder('lmstudio')).toEqual(['claude-code', 'antigravity', 'codex']);
    expect(fallbackOrder('codex')).toEqual(['claude-code', 'antigravity', 'lmstudio']);
  });

  /** Builds an isolated JobChainRunner with a scripted fake host for multi-backend tests. */
  async function makeHarness(
    work: string,
    onTurn: (args: {
      sessionId: string;
      backend: SessionBackend;
      prompt: string;
      turnId: string;
      emit: (e: AgentEvent) => void;
      settle: (s: TurnSettled) => void;
      db: LocalCodeDatabase;
    }) => void
  ) {
    const db = new LocalCodeDatabase(path.join(work, '..', 'fallback.db'));
    const ws = db.createOrOpenWorkspace(work);
    db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
    const eventListeners = new Set<(e: AgentEvent) => void>();
    const settleListeners = new Set<(s: TurnSettled) => void>();
    const emit = (e: AgentEvent) => {
      for (const l of eventListeners) l(e);
    };
    const settle = (s: TurnSettled) => {
      for (const l of settleListeners) l(s);
    };
    let turnSeq = 0;
    const started: Array<{ sessionId: string; backend: SessionBackend; prompt: string }> = [];
    const host: ChainHost = {
      subscribe: (l) => {
        eventListeners.add(l);
        return () => eventListeners.delete(l);
      },
      onTurnSettled: (l) => {
        settleListeners.add(l);
        return () => settleListeners.delete(l);
      },
      startTurn: async (sessionId, prompt) => {
        const session = db.getSession(sessionId)!;
        const turnId = `t_${++turnSeq}`;
        started.push({ sessionId, backend: session.backend, prompt });
        queueMicrotask(() => {
          emit({ type: 'turn_start', sessionId, turnId, timestamp: Date.now() });
          onTurn({ sessionId, backend: session.backend, prompt, turnId, emit, settle, db });
        });
        return { turnId };
      },
      abortTurn: () => true,
      isRunning: () => false,
      isStopping: false,
      turnFiles: { inFolder: () => [] },
    };
    const runner = new JobChainRunner(db, host);
    await runner.start();
    const waitStatus = (id: string, status: JobChain['status']) =>
      new Promise<JobChain>((resolve, reject) => {
        const cur = runner.get(id);
        if (cur?.status === status) return resolve(cur);
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${status}`)), 5000);
        const unsub = runner.subscribe((ev) => {
          if (ev.type === 'job_chain_updated' && ev.chain.id === id && ev.chain.status === status) {
            clearTimeout(timer);
            unsub();
            resolve(ev.chain);
          }
        });
      });
    return { db, ws, runner, started, waitStatus };
  }

  it('hands over the current job and switches subsequent jobs to another agent on quota limit', async () => {
    const { work } = await makeRepo();
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    const { db, ws, runner, started, waitStatus } = await makeHarness(
      work,
      ({ sessionId, backend, turnId, emit, settle, db: d }) => {
        if (backend === 'claude-code') {
          emit({ type: 'turn_error', sessionId, turnId, error: `Claude AI usage limit reached|${resetSec}`, timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
          return;
        }
        d.insertMessage({
          id: `m_${turnId}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: 'Done on fallback.\n\nJOB DONE',
          createdAt: Date.now(),
        });
        emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        settle({ sessionId, turnId, push: null });
      }
    );
    try {
      runner.isBackendAvailable = async (b) => b === 'claude-code' || b === 'antigravity';
      runner.usageWindows = async () => null;
      const chain = runner.create({
        workspaceId: ws.id,
        allowAgentFallback: true,
        jobs: [
          { title: 'Job 1', prompt: 'Do step 1', backend: 'claude-code' },
          { title: 'Job 2', prompt: 'Do step 2', backend: 'claude-code' },
        ],
      });
      const done = await waitStatus(chain.id, 'done');
      // Job 1 started on claude-code, hit quota, continued in the same chat on antigravity
      expect(started[0]).toMatchObject({ backend: 'claude-code', prompt: 'Do step 1' });
      expect(started[1]).toMatchObject({ sessionId: started[0]!.sessionId, backend: 'antigravity' });
      expect(started[1]!.prompt).toMatch(/^Continue this job where it stopped/);
      // Job 2 skipped the exhausted claude-code and started directly on antigravity
      expect(started[2]).toMatchObject({ backend: 'antigravity', prompt: 'Do step 2' });
      expect(started[2]!.sessionId).not.toBe(started[0]!.sessionId);
      expect(done.jobs[0]).toMatchObject({ status: 'done', backend: 'antigravity', attempts: 2 });
      expect(done.jobs[1]).toMatchObject({ status: 'done', backend: 'antigravity', attempts: 1 });
      // Session in DB was updated to the fallback backend
      expect(db.getSession(done.jobs[0]!.sessionId!)?.backend).toBe('antigravity');
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('skips a fallback agent whose usage window is already full and uses the next available agent', async () => {
    const { work } = await makeRepo();
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    const { db, ws, runner, started, waitStatus } = await makeHarness(
      work,
      ({ sessionId, backend, turnId, emit, settle, db: d }) => {
        if (backend === 'claude-code') {
          emit({ type: 'turn_error', sessionId, turnId, error: `Usage limit reached|${resetSec}`, timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
          return;
        }
        d.insertMessage({
          id: `m_${turnId}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: 'Finished locally.\n\nJOB DONE',
          createdAt: Date.now(),
        });
        emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        settle({ sessionId, turnId, push: null });
      }
    );
    try {
      runner.isBackendAvailable = async () => true;
      runner.usageWindows = async (b) =>
        b === 'antigravity' || b === 'codex'
          ? [{ label: 'Session', usedPercent: 100, resetsAt: new Date(Date.now() + 1800_000).toISOString() }]
          : null;
      const chain = runner.create({
        workspaceId: ws.id,
        allowAgentFallback: true,
        jobs: [{ title: 'Job 1', prompt: 'Work', backend: 'claude-code' }],
      });
      const done = await waitStatus(chain.id, 'done');
      expect(started.map((s) => s.backend)).toEqual(['claude-code', 'lmstudio']);
      expect(done.jobs[0]).toMatchObject({ status: 'done', backend: 'lmstudio' });
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('pauses with the earliest reset time when every available agent hits its quota limit', async () => {
    const { work } = await makeRepo();
    const claudeReset = Math.floor(Date.now() / 1000) + 3600;
    const agyReset = Math.floor(Date.now() / 1000) + 1800;
    const { db, ws, runner, started, waitStatus } = await makeHarness(
      work,
      ({ sessionId, backend, turnId, emit, settle }) => {
        const reset = backend === 'claude-code' ? claudeReset : agyReset;
        emit({ type: 'turn_error', sessionId, turnId, error: `Usage limit reached|${reset}`, timestamp: Date.now() });
        settle({ sessionId, turnId, push: null });
      }
    );
    try {
      runner.isBackendAvailable = async (b) => b === 'claude-code' || b === 'antigravity';
      runner.usageWindows = async () => null;
      const chain = runner.create({
        workspaceId: ws.id,
        allowAgentFallback: true,
        jobs: [{ title: 'Job 1', prompt: 'Work', backend: 'claude-code' }],
      });
      const paused = await waitStatus(chain.id, 'paused');
      expect(started.map((s) => s.backend)).toEqual(['claude-code', 'antigravity']);
      expect(paused).toMatchObject({ pauseReason: 'usage_limit', resumeAt: agyReset * 1000 });
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('takes over only with the picked agents, in order, using their model', async () => {
    const { work } = await makeRepo();
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    const { db, ws, runner, started, waitStatus } = await makeHarness(
      work,
      ({ sessionId, backend, turnId, emit, settle, db: d }) => {
        if (backend === 'claude-code') {
          emit({ type: 'turn_error', sessionId, turnId, error: `Claude AI usage limit reached|${resetSec}`, timestamp: Date.now() });
        } else {
          d.insertMessage({ id: `m_${turnId}`, sessionId, turnId, role: 'assistant', content: 'JOB DONE', createdAt: Date.now() });
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        }
        settle({ sessionId, turnId, push: null });
      }
    );
    try {
      runner.isBackendAvailable = async (b) => b !== 'antigravity';
      runner.usageWindows = async () => null;
      const chain = runner.create({
        workspaceId: ws.id,
        allowAgentFallback: true,
        fallbackAgents: [
          { backend: 'antigravity', model: null },
          { backend: 'codex', model: 'picked-model' },
          { backend: 'codex', model: 'duplicate' },
          { backend: 'nope' },
          { backend: 'lmstudio' },
          { backend: 'claude-code' },
        ],
        jobs: [{ title: 'Job 1', prompt: 'Do step 1', backend: 'claude-code' }],
      });
      expect(chain.fallbackAgents).toEqual([
        { backend: 'antigravity', model: null },
        { backend: 'codex', model: 'picked-model' },
        { backend: 'lmstudio', model: null },
      ]);
      const done = await waitStatus(chain.id, 'done');
      expect(started.map((s) => s.backend)).toEqual(['claude-code', 'codex']);
      expect(done.jobs[0]).toMatchObject({ backend: 'codex', codexModel: 'picked-model' });
      expect(db.getSession(done.jobs[0]!.sessionId!)?.codexModel).toBe('picked-model');
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('switches to a fallback agent on manual resume when allowAgentFallback is enabled after a quota pause', async () => {
    const { work } = await makeRepo();
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    const { db, ws, runner, started, waitStatus } = await makeHarness(
      work,
      ({ sessionId, backend, turnId, emit, settle, db: d }) => {
        if (backend === 'claude-code') {
          emit({ type: 'turn_error', sessionId, turnId, error: `Usage limit reached|${resetSec}`, timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
          return;
        }
        d.insertMessage({
          id: `m_${turnId}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: 'Picked up after toggle.\n\nJOB DONE',
          createdAt: Date.now(),
        });
        emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        settle({ sessionId, turnId, push: null });
      }
    );
    try {
      runner.isBackendAvailable = async (b) => b === 'claude-code' || b === 'antigravity';
      runner.usageWindows = async () => null;
      const chain = runner.create({
        workspaceId: ws.id,
        allowAgentFallback: false,
        jobs: [{ title: 'Job 1', prompt: 'Work', backend: 'claude-code' }],
      });
      await waitStatus(chain.id, 'paused');
      runner.update(chain.id, { allowAgentFallback: true });
      runner.resume(chain.id);
      const done = await waitStatus(chain.id, 'done');
      expect(started.map((s) => s.backend)).toEqual(['claude-code', 'antigravity']);
      expect(done.jobs[0]).toMatchObject({ status: 'done', backend: 'antigravity', attempts: 2 });
    } finally {
      runner.dispose();
      db.close();
    }
  });
});

describe('parallel job chains (DAG + git worktrees)', () => {
  async function makeGitHarness(
    work: string,
    onTurn: (args: {
      sessionId: string;
      cwd: string;
      worktreeBranch: string | null;
      prompt: string;
      modelNote?: string;
      turnId: string;
      emit: (e: AgentEvent) => void;
      settle: (s: TurnSettled) => void;
      db: LocalCodeDatabase;
    }) => void,
    onAbort?: (args: {
      sessionId: string;
      turnId: string;
      emit: (e: AgentEvent) => void;
      settle: (s: TurnSettled) => void;
    }) => void
  ) {
    const db = new LocalCodeDatabase(path.join(work, '..', 'parallel.db'));
    const ws = db.createOrOpenWorkspace(work);
    db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
    // Parallel worktrees need "Always push" (the fake host below never pushes)
    db.updateWorkspaceGitSync(ws.id, { autoPush: true });
    const gitService = new GitService();
    const eventListeners = new Set<(e: AgentEvent) => void>();
    const settleListeners = new Set<(s: TurnSettled) => void>();
    const activeTurns = new Map<string, string>();
    const emit = (e: AgentEvent) => {
      for (const l of eventListeners) l(e);
    };
    const settle = (s: TurnSettled) => {
      activeTurns.delete(s.sessionId);
      for (const l of settleListeners) l(s);
    };
    let turnSeq = 0;
    let gitLock: Promise<unknown> = Promise.resolve();
    const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = gitLock.catch(() => {}).then(fn);
      gitLock = next;
      return next;
    };
    const host: ChainHost = {
      subscribe: (l) => {
        eventListeners.add(l);
        return () => eventListeners.delete(l);
      },
      onTurnSettled: (l) => {
        settleListeners.add(l);
        return () => settleListeners.delete(l);
      },
      startTurn: async (sessionId, prompt, _override, _att, options) => {
        const session = db.getSession(sessionId)!;
        const turnId = `t_${++turnSeq}`;
        const cwd = session.worktreePath || work;
        activeTurns.set(sessionId, turnId);
        queueMicrotask(() => {
          emit({ type: 'turn_start', sessionId, turnId, timestamp: Date.now() });
          onTurn({
            sessionId,
            cwd,
            worktreeBranch: session.worktreeBranch ?? null,
            prompt,
            modelNote: options?.modelNote,
            turnId,
            emit,
            settle,
            db,
          });
        });
        return { turnId };
      },
      createJobWorktree: async (_workspaceId, sessionId, branchName) => {
        const wtDir = path.join(process.env.LOCAL_CODE_HOME!, 'worktrees', ws.id, sessionId);
        return withLock(() => gitService.createWorktree(work, branchName, wtDir));
      },
      // Same git steps as SessionManager.mergeJobWorktree (no push: the fake host never pushes)
      mergeJobWorktree: async (_workspaceId, worktreePath, branchName, jobTitle, options) =>
        withLock(async () => {
          const merged = await mergeWorktreeBranch(gitService, work, worktreePath, branchName, jobTitle, options?.conflictFiles);
          if (!merged.ok) return merged;
          const commitSha = merged.merged ? (await runGit(['rev-parse', 'HEAD'], { cwd: work })).stdout.trim() || null : null;
          await gitService.removeWorktree(work, worktreePath).catch(() => {});
          await runGit(['branch', '-D', branchName], { cwd: work }).catch(() => {});
          return { ok: true as const, commitSha };
        }),
      isJobBranchMerged: async (_workspaceId, branchName) => withLock(() => branchAlreadyMerged(work, branchName)),
      removeJobWorktree: async (_workspaceId, worktreePath, branchName) =>
        withLock(async () => {
          await gitService.removeWorktree(work, worktreePath).catch(() => {});
          if (branchName) await runGit(['branch', '-D', branchName], { cwd: work }).catch(() => {});
        }),
      abortTurn: (sessionId) => {
        const turnId = activeTurns.get(sessionId);
        if (!turnId) return false;
        if (onAbort) {
          onAbort({ sessionId, turnId, emit, settle });
        } else {
          queueMicrotask(() => {
            emit({ type: 'turn_complete', sessionId, turnId, status: 'aborted', timestamp: Date.now() });
            settle({ sessionId, turnId, push: null });
          });
        }
        return true;
      },
      isRunning: (sessionId) => activeTurns.has(sessionId),
      isStopping: false,
      turnFiles: { inFolder: () => [] },
    };
    const runner = new JobChainRunner(db, host);
    await runner.start();
    const waitStatus = (id: string, wanted: JobChain['status']) =>
      new Promise<JobChain>((resolve, reject) => {
        const cur = runner.get(id);
        if (cur?.status === wanted) return resolve(cur);
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${wanted}; got ${runner.get(id)?.status}`)), 10_000);
        const unsub = runner.subscribe((ev) => {
          if (ev.type === 'job_chain_updated' && ev.chain.id === id && ev.chain.status === wanted) {
            clearTimeout(timer);
            unsub();
            resolve(ev.chain);
          }
        });
      });
    return { db, ws, runner, waitStatus, host };
  }

  it('runs independent jobs concurrently in isolated worktrees, merges them back, and unblocks downstream jobs', async () => {
    const { work } = await makeRepo();
    const active = new Set<string>();
    let maxConcurrent = 0;
    const seenFooters = new Map<string, string>();
    const pendingResolvers = new Map<string, () => void>();

    const { db, ws, runner, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, cwd, worktreeBranch, prompt, modelNote, turnId, emit, settle, db: d }) => {
        active.add(prompt);
        maxConcurrent = Math.max(maxConcurrent, active.size);
        if (modelNote) seenFooters.set(prompt, modelNote);

        const finish = async () => {
          const fileName = `${prompt.replace(/\W+/g, '_')}.txt`;
          await fs.writeFile(path.join(cwd, fileName), `from ${prompt} (${worktreeBranch ?? 'main'})\n`, 'utf8');
          if (!worktreeBranch) {
            execFileSync('git', ['add', '-A'], { cwd });
            execFileSync('git', ['commit', '-m', `commit ${prompt}`], { cwd });
          }
          d.insertMessage({
            id: `m_${turnId}`,
            sessionId,
            turnId,
            role: 'assistant',
            content: `Finished ${prompt}.\n\nJOB DONE`,
            createdAt: Date.now(),
          });
          active.delete(prompt);
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        };

        // Hold job2 and job4 until both are running simultaneously so concurrency is proven.
        if (prompt === 'job2' || prompt === 'job4') {
          pendingResolvers.set(prompt, () => void finish());
          if (pendingResolvers.has('job2') && pendingResolvers.has('job4')) {
            const r2 = pendingResolvers.get('job2')!;
            const r4 = pendingResolvers.get('job4')!;
            pendingResolvers.clear();
            r2();
            setTimeout(() => r4(), 25);
          }
          return;
        }
        void finish();
      }
    );

    try {
      const chain = runner.create({
        workspaceId: ws.id,
        allowParallel: true,
        maxParallel: 3,
        jobs: [
          { id: 'j1', title: 'Job 1', prompt: 'job1', dependsOn: [] },
          { id: 'j2', title: 'Job 2', prompt: 'job2', dependsOn: ['j1'] },
          { id: 'j3', title: 'Job 3', prompt: 'job3', dependsOn: ['j2'] },
          { id: 'j4', title: 'Job 4', prompt: 'job4', dependsOn: ['j1'] },
          { id: 'j5', title: 'Job 5', prompt: 'job5', dependsOn: ['j3', 'j4'] },
        ],
      });

      const done = await waitStatus(chain.id, 'done');
      expect(maxConcurrent).toBeGreaterThanOrEqual(2);
      expect(done.jobs.every((j) => j.status === 'done')).toBe(true);
      // Worktree jobs got the isolated-worktree footer guidance
      expect(seenFooters.get('job2')).toContain('isolated git worktree');
      expect(seenFooters.get('job4')).toContain('isolated git worktree');
      expect(seenFooters.get('job1')).not.toContain('isolated git worktree');
      // All 5 files landed on the main checkout after merges
      for (const name of ['job1.txt', 'job2.txt', 'job3.txt', 'job4.txt', 'job5.txt']) {
        await expect(fs.stat(path.join(work, name))).resolves.toBeTruthy();
      }
      // Temporary worktrees were cleaned up
      const wtList = execFileSync('git', ['worktree', 'list'], { cwd: work, encoding: 'utf8' });
      expect(wtList.trim().split('\n')).toHaveLength(1);
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('runs ready jobs one at a time in the main checkout when Always push is off', async () => {
    const { work } = await makeRepo();
    let active = 0;
    let maxConcurrent = 0;
    const branches: (string | null)[] = [];
    const order: string[] = [];

    const { db, ws, runner, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, worktreeBranch, prompt, turnId, emit, settle, db: d }) => {
        maxConcurrent = Math.max(maxConcurrent, ++active);
        branches.push(worktreeBranch);
        order.push(prompt);
        setTimeout(() => {
          active--;
          d.insertMessage({ id: `m_${turnId}`, sessionId, turnId, role: 'assistant', content: 'JOB DONE', createdAt: Date.now() });
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        }, 20);
      }
    );
    db.updateWorkspaceGitSync(ws.id, { autoPush: false });

    const session = db.createSession({ id: 'sess_src', workspaceId: ws.id, title: 'Source' });
    const chain = runner.create({
      sourceSessionId: session.id,
      allowParallel: true,
      jobs: [
        { id: 'a', title: 'A', prompt: 'A', dependsOn: ['c'] },
        { id: 'b', title: 'B', prompt: 'B' },
        { id: 'c', title: 'C', prompt: 'C' },
      ],
    });
    await waitStatus(chain.id, 'done');

    expect(maxConcurrent).toBe(1);
    expect(branches).toEqual([null, null, null]);
    expect(order).toEqual(['B', 'C', 'A']);
    runner.dispose();
    db.close();
  });

  /**
   * Jobs A and B both edit shared.txt in their worktrees; A merges first, so B's merge conflicts
   * and B's chat gets the conflict prompt. `onResolve` plays each resolution turn.
   */
  async function conflictScenario(
    onResolve: (args: {
      attempt: number;
      cwd: string;
      work: string;
      prompt: string;
      reply: (content: string) => void;
    }) => void
  ) {
    const { work } = await makeRepo();
    await fs.writeFile(path.join(work, 'shared.txt'), 'initial\n', 'utf8');
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'add shared.txt');
    const resolvePrompts: string[] = [];
    /** Main checkout state seen at the start of every resolution turn (after each failed merge). */
    const mainStates: string[] = [];
    const pendingResolvers = new Map<string, () => void>();
    let seenByAfterB = '';
    const harness = await makeGitHarness(work, ({ sessionId, cwd, worktreeBranch, prompt, turnId, emit, settle, db: d }) => {
      const reply = (content: string) => {
        d.insertMessage({ id: `m_${turnId}`, sessionId, turnId, role: 'assistant', content, createdAt: Date.now() });
        emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
        settle({ sessionId, turnId, push: null });
      };
      if (prompt.includes("could not merge this job's branch")) {
        resolvePrompts.push(prompt);
        const mergeHead = (() => {
          try {
            return git(work, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
          } catch {
            return '';
          }
        })();
        mainStates.push(git(work, 'status', '--porcelain') + mergeHead);
        onResolve({ attempt: resolvePrompts.length, cwd, work, prompt, reply });
        return;
      }
      if (prompt === 'afterB') seenByAfterB = readFileSync(path.join(cwd, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n');
      const finish = async () => {
        await fs.writeFile(path.join(cwd, 'shared.txt'), `edited by ${prompt}\n`, 'utf8');
        if (!worktreeBranch) git(cwd, 'commit', '-am', `commit ${prompt}`);
        reply('JOB DONE');
      };
      if (prompt === 'afterB') return void finish();
      pendingResolvers.set(prompt, () => void finish());
      if (pendingResolvers.has('branchA') && pendingResolvers.has('branchB')) {
        const a = pendingResolvers.get('branchA')!;
        const b = pendingResolvers.get('branchB')!;
        pendingResolvers.clear();
        a();
        setTimeout(() => b(), 40);
      }
    });
    const chain = harness.runner.create({
      workspaceId: harness.ws.id,
      allowParallel: true,
      jobs: [
        { id: 'a', title: 'Branch A', prompt: 'branchA', dependsOn: [] },
        { id: 'b', title: 'Branch B', prompt: 'branchB', dependsOn: [] },
        { id: 'c', title: 'After B', prompt: 'afterB', dependsOn: ['b'] },
      ],
    });
    return { ...harness, work, chain, resolvePrompts, mainStates, seenByAfterB: () => seenByAfterB };
  }

  /** What an agent does to resolve: merge the work branch, keep both sides, commit. */
  const resolveInWorktree = (cwd: string, content: string) => {
    try {
      git(cwd, 'merge', 'work');
    } catch {
      // conflict expected
    }
    writeFileSync(path.join(cwd, 'shared.txt'), content, 'utf8');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '--no-edit', '-m', 'Merge work');
  };
  const worktreeCount = (work: string) => git(work, 'worktree', 'list').split('\n').length;
  const waitUntil = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
    if (!check()) throw new Error(`Timed out waiting for ${what}`);
  };

  it('resolves a merge conflict in the job chat on the first try; dependents wait for the merge', async () => {
    const s = await conflictScenario(({ cwd, reply }) => {
      resolveInWorktree(cwd, 'edited by branchA\nedited by branchB\n');
      reply('Merged work and kept both edits.\n\nJOB DONE');
    });
    try {
      const done = await s.waitStatus(s.chain.id, 'done');
      expect(s.resolvePrompts).toHaveLength(1);
      const prompt = s.resolvePrompts[0]!;
      expect(prompt).toContain('- `shared.txt`');
      expect(prompt).toContain('local `work` branch');
      expect(prompt).toContain('git merge work');
      expect(prompt).toContain('Do not push, do not switch branches, and do not discard either side');
      expect(prompt).toContain('`JOB BLOCKED: <reason>`');
      expect(done.jobs[1]).toMatchObject({ status: 'done', mergeAttempts: 1, mergeConflict: null });
      // The dependent job ran only after B merged: its chat saw B's resolved file
      expect(s.seenByAfterB()).toBe('edited by branchA\nedited by branchB\n');
      expect((await fs.readFile(path.join(s.work, 'shared.txt'), 'utf8')).replace(/\r\n/g, '\n')).toBe(
        'edited by afterB\n'
      );
      expect(s.mainStates).toEqual(['']);
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      expect(worktreeCount(s.work)).toBe(1);
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('retries the merge after another job merged meanwhile and resolves on the second try', async () => {
    const s = await conflictScenario(({ attempt, cwd, work, reply }) => {
      resolveInWorktree(cwd, `resolved ${attempt}\n`);
      if (attempt === 1) {
        // Another job lands on work while this chat resolves
        writeFileSync(path.join(work, 'shared.txt'), 'edited by another job\n', 'utf8');
        git(work, 'commit', '-am', 'another job');
      }
      reply('JOB DONE');
    });
    try {
      const done = await s.waitStatus(s.chain.id, 'done');
      expect(s.resolvePrompts).toHaveLength(2);
      expect(done.jobs[1]).toMatchObject({ status: 'done', mergeAttempts: 2 });
      expect(git(s.work, 'log', '--format=%s')).toContain('another job');
      expect(s.mainStates).toEqual(['', '']);
      expect(git(s.work, 'status', '--porcelain')).toBe('');
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('pauses with merge_conflict after two unresolved tries, keeping the main checkout clean and the worktree', async () => {
    const s = await conflictScenario(({ cwd, reply }) => {
      // Says done but leaves the merge unfinished (conflict markers, nothing committed)
      try {
        git(cwd, 'merge', 'work');
      } catch {
        // conflict
      }
      reply('JOB DONE');
    });
    try {
      const paused = await s.waitStatus(s.chain.id, 'paused');
      expect(s.resolvePrompts).toHaveLength(2);
      expect(s.resolvePrompts[1]).toContain('Your last attempt left it unfinished');
      expect(paused.pauseReason).toBe('merge_conflict');
      expect(paused.jobs[1]).toMatchObject({ status: 'paused', reason: 'merge_conflict', mergeAttempts: 2 });
      expect(paused.jobs[1]!.message).toContain('2 tries');
      expect(paused.jobs[2]!.status).toBe('pending');
      expect(s.mainStates).toEqual(['', '']);
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      expect((await fs.readFile(path.join(s.work, 'shared.txt'), 'utf8')).trim()).toBe('edited by branchA');
      expect(worktreeCount(s.work)).toBe(2);
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('pauses when the job chat is blocked; Resume (also of a chain stored before) resolves again with fresh tries', async () => {
    let blocked = true;
    const s = await conflictScenario(({ cwd, reply }) => {
      if (blocked) return reply('Both sides rename the same function.\n\nJOB BLOCKED: cannot pick a name');
      resolveInWorktree(cwd, 'both\n');
      reply('JOB DONE');
    });
    try {
      const paused = await s.waitStatus(s.chain.id, 'paused');
      expect(paused.pauseReason).toBe('merge_conflict');
      expect(paused.jobs[1]).toMatchObject({ status: 'paused', reason: 'merge_conflict', mergeAttempts: 1 });
      expect(paused.jobs[1]!.message).toContain('could not resolve the merge conflict: cannot pick a name');
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      s.runner.dispose();

      // A chain saved by an older version has no conflict details: it still loads and resumes
      const row = s.db.listJobChainRows().find((r) => (r as JobChain).id === s.chain.id) as JobChain;
      for (const j of row.jobs) {
        delete j.mergeConflict;
        delete j.mergeAttempts;
      }
      s.db.saveJobChain(row);
      const runner2 = new JobChainRunner(s.db, s.host);
      await runner2.start();
      expect(runner2.get(s.chain.id)!.jobs[1]).toMatchObject({ mergeConflict: null, mergeAttempts: 0 });

      blocked = false;
      runner2.resume(s.chain.id);
      await waitUntil(() => runner2.get(s.chain.id)?.status === 'done', 'done after resume');
      const done = runner2.get(s.chain.id)!;
      expect(s.resolvePrompts).toHaveLength(2);
      expect(s.resolvePrompts[1]).toContain('(git lists them when you merge)');
      expect(s.resolvePrompts[1]).not.toContain('Continue this job');
      expect(done.jobs[1]).toMatchObject({ status: 'done', mergeAttempts: 0 });
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      runner2.dispose();
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('cancels during a resolution: the turn stops and the worktree is removed', async () => {
    let started!: () => void;
    const resolving = new Promise<void>((r) => (started = r));
    const s = await conflictScenario(() => started());
    try {
      await resolving;
      expect(s.runner.get(s.chain.id)!.jobs[1]).toMatchObject({ status: 'running' });
      expect(s.runner.get(s.chain.id)!.jobs[1]!.mergeConflict).toMatchObject({ files: ['shared.txt'], branch: 'work' });
      const cancelled = s.runner.cancel(s.chain.id);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.jobs[1]!.status).toBe('cancelled');
      await waitUntil(() => worktreeCount(s.work) === 1, 'worktree removal');
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      expect((await fs.readFile(path.join(s.work, 'shared.txt'), 'utf8')).trim()).toBe('edited by branchA');
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('continues a resolution after a restart without using another try', async () => {
    let started!: () => void;
    const firstTurn = new Promise<void>((r) => (started = r));
    const s = await conflictScenario(({ attempt, cwd, reply }) => {
      if (attempt === 1) return started(); // the daemon stops during this turn
      resolveInWorktree(cwd, 'both\n');
      reply('JOB DONE');
    });
    try {
      await firstTurn;
      await new Promise((r) => setTimeout(r, 20));
      s.runner.dispose();
      const runner2 = new JobChainRunner(s.db, s.host);
      await runner2.start();
      await waitUntil(() => runner2.get(s.chain.id)?.status === 'done', 'done after restart');
      const done = runner2.get(s.chain.id)!;
      expect(s.resolvePrompts).toHaveLength(2);
      expect(done.jobs[1]).toMatchObject({ status: 'done', mergeAttempts: 1, sessionId: s.runner.get(s.chain.id)!.jobs[1]!.sessionId });
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      runner2.dispose();
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('marks the job done on Resume when its branch was already merged by hand, even without its worktree', async () => {
    const s = await conflictScenario(({ reply }) => reply('JOB BLOCKED: needs a human'));
    try {
      const paused = await s.waitStatus(s.chain.id, 'paused');
      const branch = paused.jobs[1]!.worktreeBranch!;
      const worktree = s.db.getSession(paused.jobs[1]!.sessionId!)!.worktreePath!;
      // The user merges by hand in the main checkout and removes the worktree
      try {
        git(s.work, 'merge', branch);
      } catch {
        // conflict
      }
      writeFileSync(path.join(s.work, 'shared.txt'), 'merged by hand\n', 'utf8');
      git(s.work, 'add', '-A');
      git(s.work, 'commit', '--no-edit', '-m', 'merge by hand');
      git(s.work, 'worktree', 'remove', '--force', worktree);

      s.runner.resume(s.chain.id);
      const done = await s.waitStatus(s.chain.id, 'done');
      expect(s.resolvePrompts).toHaveLength(1); // no new resolution turn
      expect(done.jobs[1]).toMatchObject({ status: 'done', mergeConflict: null });
      expect(done.jobs[1]!.message).toContain('merged by hand');
      expect(git(s.work, 'status', '--porcelain')).toBe('');
      await waitUntil(() => !git(s.work, 'branch', '--list', branch), 'branch removal');
    } finally {
      s.runner.dispose();
      s.db.close();
    }
  });

  it('rejects cyclic dependencies and preserves already-done parallel siblings on resume', async () => {
    const { work } = await makeRepo();
    let failFirstA = true;
    const pendingResolvers = new Map<string, () => void>();
    const { db, ws, runner, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, cwd, prompt, turnId, emit, settle, db: d }) => {
        const finish = async () => {
          if (prompt === 'jobA' && failFirstA) {
            failFirstA = false;
            d.insertMessage({
              id: `m_${turnId}`,
              sessionId,
              turnId,
              role: 'assistant',
              content: 'JOB BLOCKED: need info',
              createdAt: Date.now(),
            });
          } else {
            await fs.writeFile(path.join(cwd, `${prompt}.txt`), 'ok\n', 'utf8');
            d.insertMessage({
              id: `m_${turnId}`,
              sessionId,
              turnId,
              role: 'assistant',
              content: 'JOB DONE',
              createdAt: Date.now(),
            });
          }
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        };
        if (prompt === 'jobA' || prompt === 'jobB') {
          pendingResolvers.set(prompt, () => void finish());
          if (pendingResolvers.has('jobA') && pendingResolvers.has('jobB')) {
            const a = pendingResolvers.get('jobA')!;
            const b = pendingResolvers.get('jobB')!;
            pendingResolvers.clear();
            a();
            setTimeout(() => b(), 25);
          }
          return;
        }
        void finish();
      }
    );

    try {
      expect(() =>
        runner.create({
          workspaceId: ws.id,
          allowParallel: true,
          jobs: [
            { id: 'x', title: 'X', prompt: 'x', dependsOn: ['y'] },
            { id: 'y', title: 'Y', prompt: 'y', dependsOn: ['x'] },
          ],
        })
      ).toThrow(/cycle/i);

      const chain = runner.create({
        workspaceId: ws.id,
        allowParallel: true,
        jobs: [
          { id: 'a', title: 'Job A', prompt: 'jobA', dependsOn: [] },
          { id: 'b', title: 'Job B', prompt: 'jobB', dependsOn: [] },
          { id: 'c', title: 'Job C', prompt: 'jobC', dependsOn: ['a', 'b'] },
        ],
      });
      const paused = await waitStatus(chain.id, 'paused');
      expect(paused.jobs[0]).toMatchObject({ status: 'paused', reason: 'blocked' });
      expect(paused.jobs[1]).toMatchObject({ status: 'done', attempts: 1 });
      expect(paused.jobs[2]).toMatchObject({ status: 'pending', attempts: 0 });

      runner.resume(chain.id);
      const done = await waitStatus(chain.id, 'done');
      expect(done.jobs[0]).toMatchObject({ status: 'done', attempts: 2 });
      // Job B was NOT re-run on resume!
      expect(done.jobs[1]).toMatchObject({ status: 'done', attempts: 1 });
      expect(done.jobs[2]).toMatchObject({ status: 'done', attempts: 1 });
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('pausing a parallel chain aborts all running worktree jobs, preserves their worktrees, and resumes cleanly', async () => {
    const { work } = await makeRepo();
    let startedCount = 0;
    let bothStarted!: () => void;
    const waitBothStarted = new Promise<void>((r) => (bothStarted = r));
    const abortedSessions: string[] = [];

    const { db, ws, runner, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, cwd, prompt, turnId, emit, settle, db: d }) => {
        if (!prompt.startsWith('Continue this job')) {
          startedCount++;
          // First attempt of jobA and jobB stays running until paused
          if (prompt === 'jobA' || prompt === 'jobB') {
            void fs.writeFile(path.join(cwd, `${prompt}_partial.txt`), 'wip\n', 'utf8');
            if (startedCount === 2) bothStarted();
            return;
          }
        }
        // Resumed attempt (and jobC) completes and writes its file
        const label = prompt.startsWith('Continue') ? d.getSession(sessionId)!.title.replace(/\s+/g, '_') : prompt;
        void fs.writeFile(path.join(cwd, `${label}.txt`), `done ${label}\n`, 'utf8').then(() => {
          d.insertMessage({
            id: `m_${turnId}`,
            sessionId,
            turnId,
            role: 'assistant',
            content: 'JOB DONE',
            createdAt: Date.now(),
          });
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        });
      },
      ({ sessionId, turnId, emit, settle }) => {
        abortedSessions.push(sessionId);
        queueMicrotask(() => {
          emit({ type: 'turn_complete', sessionId, turnId, status: 'aborted', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        });
      }
    );

    try {
      const chain = runner.create({
        workspaceId: ws.id,
        allowParallel: true,
        maxParallel: 2,
        jobs: [
          { id: 'a', title: 'Job A', prompt: 'jobA', dependsOn: [] },
          { id: 'b', title: 'Job B', prompt: 'jobB', dependsOn: [] },
          { id: 'c', title: 'Job C', prompt: 'jobC', dependsOn: [] },
        ],
      });
      await waitBothStarted;

      runner.pause(chain.id);
      const paused = await waitStatus(chain.id, 'paused');
      expect(abortedSessions).toHaveLength(2);
      expect(paused).toMatchObject({ status: 'paused', pauseReason: 'user', pauseRequested: false });
      expect(paused.jobs[0]).toMatchObject({ status: 'paused', reason: 'user', attempts: 1 });
      expect(paused.jobs[1]).toMatchObject({ status: 'paused', reason: 'user', attempts: 1 });
      expect(paused.jobs[2]).toMatchObject({ status: 'pending', attempts: 0 });
      // Worktrees and partial files are preserved for resume
      expect(paused.jobs[0]!.worktreeBranch).toBeTruthy();
      expect(paused.jobs[1]!.worktreeBranch).toBeTruthy();
      const wtA = db.getSession(paused.jobs[0]!.sessionId!)!.worktreePath;
      const wtB = db.getSession(paused.jobs[1]!.sessionId!)!.worktreePath;
      expect(wtA).toBeTruthy();
      expect(wtB).toBeTruthy();
      await expect(fs.readFile(path.join(wtA!, 'jobA_partial.txt'), 'utf8')).resolves.toBe('wip\n');

      runner.resume(chain.id);
      const done = await waitStatus(chain.id, 'done');
      expect(done.jobs[0]).toMatchObject({ status: 'done', sessionId: paused.jobs[0]!.sessionId, attempts: 2 });
      expect(done.jobs[1]).toMatchObject({ status: 'done', sessionId: paused.jobs[1]!.sessionId, attempts: 2 });
      expect(done.jobs[2]).toMatchObject({ status: 'done', attempts: 1 });
      // Partial + resumed work merged cleanly to main checkout
      expect((await fs.readFile(path.join(work, 'jobA_partial.txt'), 'utf8')).trim()).toBe('wip');
      expect((await fs.readFile(path.join(work, 'jobB_partial.txt'), 'utf8')).trim()).toBe('wip');
      expect((await fs.readFile(path.join(work, 'jobC.txt'), 'utf8')).trim()).toBe('done jobC');
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('clears worktreePath when a post-merge push fails and resumes in the main checkout', async () => {
    const { work } = await makeRepo();
    let failFirstMergePush = true;
    const seenCwds: string[] = [];
    const seenFooters: string[] = [];
    const { db, ws, runner, host, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, cwd, prompt, modelNote, turnId, emit, settle, db: d }) => {
        seenCwds.push(cwd);
        seenFooters.push(modelNote ?? '');
        void (async () => {
          if (prompt === 'jobA') {
            await fs.writeFile(path.join(cwd, 'a.txt'), 'from A\n', 'utf8');
            d.updateSession(sessionId, { claudeSessionId: 'cli-wt-session' });
          } else if (prompt === 'jobB') {
            await fs.writeFile(path.join(cwd, 'b.txt'), 'from B\n', 'utf8');
          }
          d.insertMessage({ id: `m_${turnId}`, sessionId, turnId, role: 'assistant', content: 'Done.\nJOB DONE', createdAt: Date.now() });
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        })();
      }
    );
    const origMerge = host.mergeJobWorktree!;
    host.mergeJobWorktree = async (workspaceId, worktreePath, branchName, jobTitle, options) => {
      const res = await origMerge(workspaceId, worktreePath, branchName, jobTitle, options);
      if (res.ok && jobTitle === 'Job A' && failFirstMergePush) {
        failFirstMergePush = false;
        return {
          ok: false,
          conflict: false,
          message: 'Committed but push failed: temporary DNS error',
          worktreeRemoved: true,
          commitSha: res.commitSha,
        };
      }
      return res;
    };

    try {
      const chain = runner.create({
        workspaceId: ws.id,
        allowParallel: true,
        maxParallel: 2,
        jobs: [
          { id: 'a', title: 'Job A', prompt: 'jobA', dependsOn: [] },
          { id: 'b', title: 'Job B', prompt: 'jobB', dependsOn: [] },
        ],
      });
      const paused = await waitStatus(chain.id, 'paused');
      const jobA = paused.jobs[0]!;
      expect(jobA).toMatchObject({ status: 'paused', reason: 'push_conflict' });
      expect(jobA.commitSha).toBeTruthy();
      expect(jobA.worktreePath).toBeUndefined();
      const sessA = db.getSession(jobA.sessionId!)!;
      expect(sessA.worktreePath).toBeNull();
      expect(sessA.claudeSessionId).toBeNull();

      // Resume continues Job A in the main checkout (not the deleted worktree)
      runner.resume(chain.id);
      const done = await waitStatus(chain.id, 'done');
      expect(done.jobs[0]!.status).toBe('done');
      expect(done.jobs[1]!.status).toBe('done');
      expect(seenCwds.at(-1)).toBe(work);
      expect(seenFooters.at(-1)).not.toContain('isolated git worktree');
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('recreates a missing worktree folder on resume when its branch still has unmerged commits', async () => {
    const { work } = await makeRepo();
    let startedCount = 0;
    let releaseBoth!: () => void;
    const waitBothStarted = new Promise<void>((r) => {
      releaseBoth = r;
    });
    const { db, ws, runner, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, cwd, prompt, turnId, emit, settle, db: d }) => {
        startedCount += 1;
        void (async () => {
          if (prompt === 'jobA') {
            await fs.writeFile(path.join(cwd, 'committed_a.txt'), 'kept\n', 'utf8');
            git(cwd, 'add', '-A');
            git(cwd, 'commit', '-m', 'wip A');
            if (startedCount >= 2) releaseBoth();
            return; // wait to be aborted on pause
          }
          if (prompt === 'jobB') {
            await fs.writeFile(path.join(cwd, 'b.txt'), 'from B\n', 'utf8');
            if (startedCount >= 2) releaseBoth();
            return; // wait to be aborted on pause
          }
          // Resumed turn: verify committed file is still present in the recreated worktree
          if (prompt.includes('Continue this job')) {
            await fs.writeFile(path.join(cwd, `resumed_${path.basename(cwd)}.txt`), 'ok\n', 'utf8');
          }
          d.insertMessage({ id: `m_${turnId}`, sessionId, turnId, role: 'assistant', content: 'JOB DONE', createdAt: Date.now() });
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        })();
      },
      ({ sessionId, turnId, emit, settle }) => {
        queueMicrotask(() => {
          emit({ type: 'turn_complete', sessionId, turnId, status: 'aborted', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        });
      }
    );

    try {
      const chain = runner.create({
        workspaceId: ws.id,
        allowParallel: true,
        maxParallel: 2,
        jobs: [
          { id: 'a', title: 'Job A', prompt: 'jobA', dependsOn: [] },
          { id: 'b', title: 'Job B', prompt: 'jobB', dependsOn: [] },
        ],
      });
      await waitBothStarted;
      runner.pause(chain.id);
      const paused = await waitStatus(chain.id, 'paused');

      // Delete Job A's worktree directory outside git while keeping its branch
      const wtA = db.getSession(paused.jobs[0]!.sessionId!)!.worktreePath!;
      await fs.rm(wtA, { recursive: true, force: true });

      runner.resume(chain.id);
      const done = await waitStatus(chain.id, 'done');
      expect(done.jobs.every((j) => j.status === 'done')).toBe(true);
      // The commit made before the folder disappeared was preserved and merged
      expect((await fs.readFile(path.join(work, 'committed_a.txt'), 'utf8')).trim()).toBe('kept');
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('falls back to the main checkout on resume when a missing worktree branch is already gone', async () => {
    const { work } = await makeRepo();
    const seenCwds: string[] = [];
    let releaseA!: () => void;
    const waitBStarted = new Promise<void>((r) => {
      releaseA = r;
    });
    const { db, ws, runner, waitStatus } = await makeGitHarness(
      work,
      ({ sessionId, cwd, prompt, turnId, emit, settle, db: d }) => {
        seenCwds.push(cwd);
        void (async () => {
          if (prompt === 'jobA') {
            await waitBStarted;
            await fs.writeFile(path.join(cwd, 'a.txt'), 'already merged\n', 'utf8');
            git(cwd, 'add', '-A');
            git(cwd, 'commit', '-m', 'jobA done');
            d.updateSession(sessionId, { claudeSessionId: 'stale-wt-cli-id' });
            emit({ type: 'turn_error', sessionId, turnId, error: 'transient failure', timestamp: Date.now() });
            settle({ sessionId, turnId, push: null });
            return;
          }
          if (prompt === 'jobB') releaseA();
          d.insertMessage({ id: `m_${turnId}`, sessionId, turnId, role: 'assistant', content: 'JOB DONE', createdAt: Date.now() });
          emit({ type: 'turn_complete', sessionId, turnId, status: 'completed', timestamp: Date.now() });
          settle({ sessionId, turnId, push: null });
        })();
      }
    );

    try {
      const chain = runner.create({
        workspaceId: ws.id,
        allowParallel: true,
        maxParallel: 2,
        jobs: [
          { id: 'a', title: 'Job A', prompt: 'jobA', dependsOn: [] },
          { id: 'b', title: 'Job B', prompt: 'jobB', dependsOn: [] },
        ],
      });
      const paused = await waitStatus(chain.id, 'paused');
      const jobA = paused.jobs[0]!;
      expect(paused.jobs[1]!.status).toBe('done');
      const sessA = db.getSession(jobA.sessionId!)!;
      expect(sessA.worktreePath).toBeTruthy();

      // Simulate state left by an earlier bug: branch already merged & worktree removed,
      // but session.worktreePath still points at the missing folder.
      git(work, 'merge', '--no-edit', sessA.worktreeBranch!);
      git(work, 'worktree', 'remove', '--force', sessA.worktreePath!);
      git(work, 'branch', '-D', sessA.worktreeBranch!);

      runner.resume(chain.id);
      const done = await waitStatus(chain.id, 'done');
      expect(done.jobs[0]!.status).toBe('done');
      expect(done.jobs[1]!.status).toBe('done');
      expect(seenCwds.at(-1)).toBe(work);
      const updatedA = db.getSession(jobA.sessionId!)!;
      expect(updatedA.worktreePath).toBeNull();
      expect(updatedA.claudeSessionId).toBeNull();
    } finally {
      runner.dispose();
      db.close();
    }
  });
});

describe('job chain deletion and orphan cleanup', () => {
  it('auto-removes a paused chain once its source chat and all child job chats are deleted', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, source, create, waitStatus } = await setup(llm.url, work);
    const deletedEvents: string[] = [];
    daemon!.sessions.chains.subscribe((e) => {
      if (e.type === 'job_chain_deleted') deletedEvents.push(e.chainId);
    });

    const created = await create([{ title: 'Blocked job', prompt: '[blocked]' }]);
    const paused = await waitStatus(created.id, 'paused');
    const jobSessionId = paused.jobs[0]!.sessionId!;
    expect(jobSessionId).toBeTruthy();

    // Deleting only the source chat leaves the chain because its child job chat still exists
    await fetch(`${base}/api/sessions/${source.id}`, { method: 'DELETE' });
    expect((await fetch(`${base}/api/job-chains/${created.id}`)).status).toBe(200);
    expect(deletedEvents).toEqual([]);

    // Deleting the last surviving job chat auto-removes the orphaned paused chain
    await fetch(`${base}/api/sessions/${jobSessionId}`, { method: 'DELETE' });
    expect((await fetch(`${base}/api/job-chains/${created.id}`)).status).toBe(404);
    expect(deletedEvents).toEqual([created.id]);
  });

  it('cleans up already-orphaned paused chains from SQLite on daemon start', async () => {
    const { work } = await makeRepo();
    const db = new LocalCodeDatabase(':memory:');
    const ws = db.createOrOpenWorkspace(work);
    db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
    const now = Date.now();
    db.saveJobChain({
      id: 'chain_orphan',
      workspaceId: ws.id,
      sourceSessionId: 'deleted_source',
      title: 'Orphaned chain',
      status: 'paused',
      pauseReason: 'user',
      pauseMessage: null,
      resumeAt: null,
      autoResume: false,
      allowAgentFallback: false,
      allowParallel: false,
      maxParallel: 3,
      pauseRequested: false,
      defaults: {
        backend: 'local',
        modelId: null,
        claudeModel: null,
        antigravityModel: null,
        codexModel: null,
        thinkingMode: 'default',
        approvalMode: 'auto-all',
        enabledMcpServers: [],
      },
      jobs: [
        {
          id: 'j1',
          title: 'Job 1',
          prompt: 'do something',
          dependsOn: [],
          backend: 'local',
          modelId: null,
          claudeModel: null,
          antigravityModel: null,
          codexModel: null,
          thinkingMode: 'default',
          approvalMode: 'auto-all',
          enabledMcpServers: [],
          status: 'paused',
          sessionId: 'deleted_child',
          turnId: null,
          attempts: 1,
          reason: 'user',
          message: null,
          commitSha: null,
          startedAt: now,
          finishedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    const host: ChainHost = {
      subscribe: () => () => {},
      onTurnSettled: () => () => {},
      startTurn: async () => ({ turnId: 't1' }),
      abortTurn: () => false,
      isRunning: () => false,
      runningSessionIds: () => [],
      isStopping: false,
      turnFiles: { inFolder: () => [] },
    };
    const runner = new JobChainRunner(db, host);
    try {
      expect(runner.get('chain_orphan')).not.toBeNull();
      await runner.start();
      expect(runner.get('chain_orphan')).toBeNull();
      expect(db.listJobChainRows()).toHaveLength(0);
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('DELETE /api/job-chains/:id can keep child chats independent or delete them together', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, source, create, waitStatus } = await setup(llm.url, work);

    // 1) Delete chain only: child chats stay as independent sessions
    const chainKeep = await create([{ title: 'Keep chat job', prompt: '[blocked]' }]);
    const keepSessionId = (await waitStatus(chainKeep.id, 'paused')).jobs[0]!.sessionId!;

    const resKeep = await fetch(`${base}/api/job-chains/${chainKeep.id}`, {
      method: 'DELETE',
      headers: json,
      body: JSON.stringify({ deleteChats: false }),
    });
    expect(resKeep.status).toBe(200);
    expect(await resKeep.json()).toEqual({ deleted: true, deletedSessionIds: [] });
    expect((await fetch(`${base}/api/job-chains/${chainKeep.id}`)).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/${keepSessionId}/messages`)).status).toBe(200);

    // 2) Delete chain & child chats: child chats are deleted while the source chat stays intact
    const chainDel = await create([{ title: 'Remove chat job', prompt: '[blocked]' }]);
    const delSessionId = (await waitStatus(chainDel.id, 'paused')).jobs[0]!.sessionId!;

    const resDel = await fetch(`${base}/api/job-chains/${chainDel.id}?deleteChats=1`, {
      method: 'DELETE',
    });
    expect(resDel.status).toBe(200);
    expect(await resDel.json()).toEqual({ deleted: true, deletedSessionIds: [delSessionId] });
    expect((await fetch(`${base}/api/job-chains/${chainDel.id}`)).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/${delSessionId}/messages`)).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/${source.id}/messages`)).status).toBe(200);
  });

  it('resumes a paused chain when the user sends a manual turn inside the paused job chat (including agent switch)', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, create, waitStatus } = await setup(llm.url, work);

    const chain = await create([
      { title: 'Job 1', prompt: '[blocked]' },
      { title: 'Job 2', prompt: 'finish the rest' },
    ]);
    const paused = await waitStatus(chain.id, 'paused');
    const job1SessionId = paused.jobs[0]!.sessionId!;
    expect(paused.jobs[0]!.status).toBe('paused');
    expect(paused.jobs[1]!.status).toBe('pending');

    // User sends a manual message directly in the paused job's chat (not via /api/job-chains/:id/resume)
    const turnRes = await fetch(`${base}/api/sessions/${job1SessionId}/turns`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ prompt: 'please finish this job' }),
    });
    expect(turnRes.status).toBe(202);

    // Chain should transition out of paused and run through Job 2 to done
    const done = await waitStatus(chain.id, 'done');
    expect(done.status).toBe('done');
    expect(done.jobs.map((j) => j.status)).toEqual(['done', 'done']);
    // The manual turn should have received the hidden jobFooter so the model knew to end with JOB DONE
    const lastJob1Prompt = llm.requests
      .flatMap((msgs) => msgs.map((m) => (typeof m.content === 'string' ? m.content : '')))
      .find((p) => p.includes('please finish this job'));
    expect(lastJob1Prompt).toContain('JOB DONE');
  });

  it('syncs a paused job chat agent/model switch on manual turn and on resume()', async () => {
    const { work } = await makeRepo();
    const db = new LocalCodeDatabase(':memory:');
    const ws = db.createOrOpenWorkspace(work);
    db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
    const child = db.createSession({
      workspaceId: ws.id,
      title: 'Job 1',
      backend: 'claude-code',
      modelId: null,
      approvalMode: 'auto-all',
    });
    const now = Date.now();
    db.saveJobChain({
      id: 'chain_switch',
      workspaceId: ws.id,
      sourceSessionId: null,
      title: 'Switch test',
      status: 'paused',
      pauseReason: 'usage_limit',
      pauseMessage: 'You hit your 5-hour limit',
      pauseRequested: false,
      autoResume: false,
      allowAgentFallback: true,
      allowParallel: false,
      maxParallel: 3,
      resumeAt: now + 3_600_000,
      exhaustedBackends: { 'claude-code': now + 3_600_000 },
      defaults: {
        backend: 'claude-code',
        modelId: null,
        claudeModel: null,
        antigravityModel: null,
        codexModel: null,
        thinkingMode: 'default',
        approvalMode: 'auto-all',
        enabledMcpServers: [],
      },
      jobs: [
        {
          id: 'j1',
          title: 'Job 1',
          prompt: 'do something',
          dependsOn: [],
          backend: 'claude-code',
          modelId: null,
          claudeModel: null,
          antigravityModel: null,
          codexModel: null,
          thinkingMode: 'default',
          approvalMode: 'auto-all',
          enabledMcpServers: [],
          status: 'paused',
          sessionId: child.id,
          turnId: 't0',
          attempts: 1,
          reason: 'usage_limit',
          message: 'You hit your 5-hour limit',
          commitSha: null,
          startedAt: now,
          finishedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    const eventListeners: Array<(e: AgentEvent) => void> = [];
    const settledListeners: Array<(s: TurnSettled) => void> = [];
    const host: ChainHost = {
      subscribe: (fn) => {
        eventListeners.push(fn);
        return () => {};
      },
      onTurnSettled: (fn) => {
        settledListeners.push(fn);
        return () => {};
      },
      startTurn: async () => ({ turnId: 't2' }),
      abortTurn: () => false,
      isRunning: () => false,
      runningSessionIds: () => [],
      isStopping: false,
      turnFiles: { inFolder: () => [] },
      isBackendAvailable: async (b) => b === 'antigravity',
    };
    const runner = new JobChainRunner(db, host);
    try {
      // User switches the paused job chat from Claude Code to Antigravity
      const updatedSession = db.updateSession(child.id, {
        backend: 'antigravity',
        antigravityModel: 'gemini-2.5-pro',
        thinkingMode: 'high',
      })!;

      const footer = await runner.resumeJobForManualTurn(updatedSession, work);
      expect(footer).toContain('JOB DONE');
      const running = runner.get('chain_switch')!;
      expect(running.status).toBe('running');
      expect(running.pauseReason).toBeNull();
      expect(running.jobs[0]!.status).toBe('running');
      expect(running.jobs[0]!.backend).toBe('antigravity');
      expect(running.jobs[0]!.antigravityModel).toBe('gemini-2.5-pro');
      expect(running.jobs[0]!.thinkingMode).toBe('high');

      // Simulate the manual turn finishing with JOB DONE
      db.insertMessage({
        id: 'msg_done',
        sessionId: child.id,
        turnId: 't_manual',
        role: 'assistant',
        content: 'All finished.\n\nJOB DONE',
        createdAt: Date.now(),
      });
      for (const fn of eventListeners) {
        fn({
          type: 'turn_start',
          sessionId: child.id,
          turnId: 't_manual',
          userMessage: {
            id: 'msg_u',
            sessionId: child.id,
            turnId: 't_manual',
            role: 'user',
            content: 'continue',
            createdAt: Date.now(),
          },
        });
        fn({ type: 'turn_complete', sessionId: child.id, turnId: 't_manual', status: 'completed' });
      }
      for (const fn of settledListeners) {
        fn({ sessionId: child.id, turnId: 't_manual' });
      }
      // Settling inspects the folder with git first, so wait for the result
      for (let i = 0; i < 250 && runner.get('chain_switch')!.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }

      const finished = runner.get('chain_switch')!;
      expect(finished.status).toBe('done');
      expect(finished.jobs[0]!.status).toBe('done');
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('picks up a manual turn in a resumed job chat that is waiting for another chat in the folder', async () => {
    const { work } = await makeRepo();
    const db = new LocalCodeDatabase(':memory:');
    const ws = db.createOrOpenWorkspace(work);
    db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
    const source = db.createSession({ workspaceId: ws.id, title: 'Main', backend: 'claude-code', modelId: null, approvalMode: 'auto-edit' });
    const child = db.createSession({
      workspaceId: ws.id,
      title: 'Step 1',
      backend: 'claude-code',
      modelId: null,
      approvalMode: 'auto-edit',
    });
    const other = db.createSession({ workspaceId: ws.id, title: 'Other', backend: 'claude-code', modelId: null, approvalMode: 'auto-edit' });
    const now = Date.now();
    const pausedChain: JobChain = {
      id: 'chain_wait',
      workspaceId: ws.id,
      sourceSessionId: source.id,
      title: 'Wait chain',
      status: 'paused',
      pauseReason: 'usage_limit',
      pauseMessage: "You've hit your 5-hour limit",
      resumeAt: null,
      autoResume: false,
      allowAgentFallback: false,
      fallbackAgents: [],
      allowParallel: false,
      maxParallel: 3,
      pauseRequested: false,
      defaults: {
        backend: 'claude-code',
        modelId: null,
        claudeModel: null,
        antigravityModel: null,
        codexModel: null,
        thinkingMode: 'default',
        approvalMode: 'auto-edit',
        enabledMcpServers: [],
      },
      jobs: [
        {
          id: 'job_1',
          title: 'Step 1',
          prompt: 'Do step 1',
          dependsOn: [],
          backend: 'claude-code',
          modelId: null,
          claudeModel: null,
          antigravityModel: null,
          codexModel: null,
          thinkingMode: 'default',
          approvalMode: 'auto-edit',
          enabledMcpServers: [],
          status: 'paused',
          sessionId: child.id,
          turnId: 't_1',
          commitSha: null,
          reason: 'usage_limit',
          message: "You've hit your 5-hour limit",
          startedAt: now - 5000,
          finishedAt: now - 1000,
          attempts: 1,
        },
      ],
      createdAt: now - 5000,
      updatedAt: now - 1000,
    };
    db.saveJobChain(pausedChain);

    let otherRunning = true;
    const autoStarted: string[] = [];
    const eventListeners = new Set<(event: any) => void>();
    const settledListeners = new Set<(info: any) => void>();
    const host: ChainHost = {
      subscribe: (fn) => {
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      },
      onTurnSettled: (fn) => {
        settledListeners.add(fn);
        return () => settledListeners.delete(fn);
      },
      startTurn: async (sid) => {
        autoStarted.push(sid);
        return { turnId: `t_auto_${autoStarted.length}` };
      },
      abortTurn: () => false,
      isRunning: () => false,
      runningSessionIds: () => [],
      isStopping: false,
      turnFiles: { inFolder: () => (otherRunning ? [{ sessionId: other.id }] : []) },
    };
    const runner = new JobChainRunner(db, host);
    try {
      runner.start();
      // User clicks Resume while another chat is running in the same repo
      runner.resume(pausedChain.id);
      await runner.idle();

      const waiting = runner.get(pausedChain.id)!;
      expect(waiting.status).toBe('running');
      expect(waiting.waitingForChat).toBe(true);
      expect(waiting.jobs[0]).toMatchObject({ status: 'pending', continueInChat: true, sessionId: child.id });
      expect(autoStarted).toEqual([]);

      // User manually tells the child chat to resume: runner picks it up and attaches the job footer
      const footer = await runner.resumeJobForManualTurn(child, work);
      expect(footer).toContain('JOB DONE');
      const active = runner.get(pausedChain.id)!;
      expect(active.waitingForChat).toBe(false);
      expect(active.jobs[0]).toMatchObject({ status: 'running', continueInChat: false, reason: null, message: null });

      // Other chat finishes and manual turn finishes with JOB DONE: chain finishes without a duplicate auto-start
      otherRunning = false;
      db.insertMessage({
        id: 'msg_done_wait',
        sessionId: child.id,
        turnId: 't_manual_wait',
        role: 'assistant',
        content: 'Done.\n\nJOB DONE',
        createdAt: Date.now(),
      });
      for (const fn of eventListeners) {
        fn({
          type: 'turn_start',
          sessionId: child.id,
          turnId: 't_manual_wait',
          userMessage: {
            id: 'msg_u_wait',
            sessionId: child.id,
            turnId: 't_manual_wait',
            role: 'user',
            content: 'resume please',
            createdAt: Date.now(),
          },
        });
        fn({ type: 'turn_complete', sessionId: child.id, turnId: 't_manual_wait', status: 'completed' });
      }
      for (const fn of settledListeners) {
        fn({ sessionId: child.id, turnId: 't_manual_wait' });
      }
      for (let i = 0; i < 250 && runner.get(pausedChain.id)!.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await runner.idle();

      const finished = runner.get(pausedChain.id)!;
      expect(finished.status).toBe('done');
      expect(finished.waitingForChat).toBe(false);
      expect(finished.jobs[0]!.status).toBe('done');
      expect(autoStarted).toEqual([]);
    } finally {
      runner.dispose();
      db.close();
    }
  });

  it('clears waitingForChat when a waiting chain is paused', async () => {
    const { work } = await makeRepo();
    const db = new LocalCodeDatabase(':memory:');
    const ws = db.createOrOpenWorkspace(work);
    db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
    const other = db.createSession({ workspaceId: ws.id, title: 'Other', backend: 'claude-code', modelId: null, approvalMode: 'auto-edit' });
    const host: ChainHost = {
      subscribe: () => () => {},
      onTurnSettled: () => () => {},
      startTurn: async () => ({ turnId: 't_never' }),
      abortTurn: () => false,
      isRunning: () => false,
      runningSessionIds: () => [],
      isStopping: false,
      turnFiles: { inFolder: () => [{ sessionId: other.id }] },
    };
    const runner = new JobChainRunner(db, host);
    try {
      runner.start();
      const created = runner.create({
        workspaceId: ws.id,
        jobs: [{ title: 'Step 1', prompt: 'Do work' }],
      });
      await runner.idle();
      expect(runner.get(created.id)?.waitingForChat).toBe(true);

      const paused = runner.pause(created.id);
      expect(paused.status).toBe('paused');
      expect(paused.waitingForChat).toBe(false);
    } finally {
      runner.dispose();
      db.close();
    }
  });
});
