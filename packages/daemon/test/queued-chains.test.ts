import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { planForecast, type PlanChain, type PlanInput } from '../src/runtime/forecast-plan.js';
import type { JobChain } from '../src/runtime/job-chains.js';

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
  mockLlm?.closeAllConnections();
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function makeRepo() {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-queued-'));
  tmpDirs.push(work);
  git(work, 'init', '-b', 'work');
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
  await fs.writeFile(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  return work;
}

/** Mock LM Studio: a prompt with `[gate:x]` waits for `release('x')`; every reply ends with JOB DONE. */
async function startMockLlm() {
  const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
  const gate = (name: string) => {
    let entry = gates.get(name);
    if (!entry) {
      let release!: () => void;
      const promise = new Promise<void>((r) => (release = r));
      entry = { promise, release };
      gates.set(name, entry);
    }
    return entry;
  };
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const messages = (JSON.parse(body || '{}') as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
      const last = [...messages].reverse().find((m) => m.role === 'user');
      const name = /\[gate:(\w+)\]/.exec(JSON.stringify(last?.content ?? ''))?.[1];
      if (name) await gate(name).promise;
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Ok.\n\nJOB DONE' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`,
    release: (name: string) => gate(name).release(),
  };
}

const json = { 'Content-Type': 'application/json' };

async function setup(dbPath = ':memory:', repo?: string) {
  const llm = await startMockLlm();
  const work = repo ?? (await makeRepo());
  daemon = await startDaemon({ port: 0, dbPath });
  const base = daemon.url;
  const events: AgentEvent[] = [];
  daemon.sessions.subscribe((e) => events.push(e));
  const call = async <T>(method: string, route: string, body?: unknown) => {
    const res = await fetch(`${base}${route}`, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };
  await call('PUT', '/api/settings', { localProvider: 'lmstudio', lmStudioUrl: llm.url });
  const { workspace } = (await call<{ workspace: { id: string } }>('POST', '/api/workspaces', { path: work })).body;
  daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  const newChat = async () =>
    (await call<{ session: { id: string } }>('POST', '/api/sessions', { workspaceId: workspace.id, approvalMode: 'auto-all' })).body.session;
  const source = await newChat();
  const create = async (prompts: string[], extra: Record<string, unknown> = {}) => {
    const res = await call<{ chain: JobChain }>('POST', '/api/job-chains', {
      sourceSessionId: source.id,
      jobs: prompts.map((prompt, i) => ({ title: `Job ${i + 1}`, prompt })),
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body.chain;
  };
  const get = async (id: string) => (await call<{ chain: JobChain }>('GET', `/api/job-chains/${id}`)).body.chain;
  const activity = async (sessionId: string) =>
    (await call<{ turns: unknown[]; chains: Array<{ id: string }> }>('GET', `/api/sessions/${sessionId}/repo-activity`)).body;
  const queue = (sessionId: string, prompt: string) =>
    call('POST', `/api/sessions/${sessionId}/turn-queue`, { prompt, waitForRepo: true });
  const queued = () => daemon!.sessions.queue.list();
  const starts = () => events.filter((e) => e.type === 'turn_start').map((e) => e.sessionId);
  const waitFor = async (check: () => boolean | Promise<boolean>, what: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  const status = (id: string, wanted: JobChain['status']) => waitFor(async () => (await get(id)).status === wanted, `chain ${wanted}`);
  const settle = () => new Promise((r) => setTimeout(r, 300));
  return { llm, work, workspace, source, newChat, call, create, get, activity, queue, queued, starts, waitFor, status, settle };
}

describe('Queued chains and repo-wide queued messages', () => {
  it('sends a waiting message after every job of the chain, then starts the queued chain', async () => {
    const t = await setup();
    const first = await t.create(['[gate:a1] one', '[gate:a2] two']);
    const second = await t.create(['three'], { startAfter: [first.id] });
    expect(second).toMatchObject({ status: 'queued', startAfter: [first.id] });

    const chat = await t.newChat();
    expect((await t.activity(chat.id)).chains.map((c) => c.id)).toEqual([first.id]);
    await t.queue(chat.id, '[gate:msg] hello');

    // Between two jobs the folder is free, but the chain is not over
    t.llm.release('a1');
    await t.waitFor(async () => (await t.get(first.id)).jobs[1]!.status === 'running', 'job 2');
    await t.settle();
    expect(t.starts()).not.toContain(chat.id);
    expect((await t.get(second.id)).status).toBe('queued');

    t.llm.release('a2');
    await t.waitFor(() => t.starts().includes(chat.id), 'the queued message');
    await t.settle();
    // The message goes first
    expect((await t.get(second.id)).status).toBe('queued');
    t.llm.release('msg');
    await t.status(second.id, 'done');
    expect(t.queued()).toEqual([]);
  });

  it('keeps waiting while the chain ahead is paused; cancelling it releases both', async () => {
    const t = await setup();
    const first = await t.create(['[gate:a] one']);
    const second = await t.create(['two'], { startAfter: [first.id] });
    const chat = await t.newChat();
    await t.queue(chat.id, 'hello');
    await t.waitFor(async () => (await t.get(first.id)).jobs[0]!.status === 'running', 'job 1');

    await t.call('POST', `/api/job-chains/${first.id}/pause`, {});
    await t.status(first.id, 'paused');
    await t.settle();
    expect((await t.get(second.id)).status).toBe('queued');
    expect(t.queued().map((q) => q.sessionId)).toEqual([chat.id]);

    // An already paused chain doesn't hold back a message queued from now on
    const later = await t.newChat();
    expect((await t.activity(later.id)).chains).toEqual([]);

    await t.call('POST', `/api/job-chains/${first.id}/cancel`, {});
    await t.waitFor(() => t.starts().includes(chat.id), 'the queued message');
    await t.status(second.id, 'done');
  });

  it('starts a queued chain on request or once the chain ahead is deleted, and rejects bad changes', async () => {
    const t = await setup();
    const first = await t.create(['[gate:a] one']);
    const second = await t.create(['two'], { startAfter: [first.id, 'chain_gone'] });
    const third = await t.create(['three'], { startAfter: [second.id] });
    expect(second.startAfter).toEqual([first.id]);

    const patch = (id: string, startAfter: unknown) => t.call('PATCH', `/api/job-chains/${id}`, { startAfter });
    expect((await patch(second.id, [third.id])).status).toBe(400); // they would wait for each other
    expect((await patch(first.id, [])).status).toBe(409); // not queued
    expect((await t.call('POST', `/api/job-chains/${second.id}/pause`, {})).status).toBe(409);

    // Start now: the folder is still taken by the first chain, so it waits for that only
    expect((await patch(second.id, [])).status).toBe(200);
    expect((await t.get(second.id)).status).not.toBe('queued');

    await t.call('DELETE', `/api/job-chains/${second.id}`);
    await t.waitFor(async () => (await t.get(third.id)).status !== 'queued', 'release');
    t.llm.release('a');
    await t.status(third.id, 'done');
  });

  it('removes a queued chain when its source chat is deleted', async () => {
    const t = await setup();
    const first = await t.create(['[gate:a] one']);
    const second = await t.create(['two'], { startAfter: [first.id] });
    await t.call('DELETE', `/api/sessions/${t.source.id}`);
    await t.waitFor(async () => !daemon!.sessions.chains.get(second.id), 'removal');
  });

  it('waits for a running chat of the repo before starting, and stays queued across a restart', async () => {
    const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-db-'));
    tmpDirs.push(dbDir);
    const db = path.join(dbDir, 'db.sqlite');
    const t = await setup(db);
    const first = await t.create(['[gate:a] one']);
    const second = await t.create(['two'], { startAfter: [first.id] });
    await t.call('POST', `/api/job-chains/${first.id}/pause`, {});
    await t.status(first.id, 'paused');

    await daemon!.close();
    mockLlm!.closeAllConnections();
    await new Promise<void>((r) => mockLlm!.close(() => r()));
    const next = await setup(db, t.work);
    expect(await next.get(second.id)).toMatchObject({ status: 'queued', startAfter: [first.id] });

    const busy = await next.newChat();
    await next.call('POST', `/api/sessions/${busy.id}/turns`, { prompt: '[gate:busy] long' });
    await next.call('POST', `/api/job-chains/${first.id}/cancel`, {});
    await next.settle();
    expect((await next.get(second.id)).status).toBe('queued');
    next.llm.release('busy');
    await next.status(second.id, 'done');
  });
});

describe('Forecast of queued chains and waiting messages', () => {
  const work = { backend: 'claude-code' as const, engine: false, duration: { medianMs: 100, p80Ms: 100 } };
  const job = (jobId: string) => ({ ...work, id: jobId, kind: 'chain_job' as const, jobId, status: 'pending' as const, dependsOn: [] });
  const chain = (id: string, jobs: string[], extra: Partial<PlanChain> = {}): PlanChain => ({
    id,
    folder: 'main',
    repo: 'r',
    allowParallel: false,
    maxParallel: 1,
    worktrees: false,
    halt: null,
    jobs: jobs.map(job),
    autoResume: false,
    fallback: null,
    ...extra,
  });
  const message = { ...work, id: 'msg', kind: 'queued' as const, folder: 'other', sessionId: 's', repo: 'r', waitForRepo: true, afterChains: ['a'] };
  const plan = (input: Partial<PlanInput>) =>
    planForecast({ now: 0, running: [], queued: [], chains: [], ...input }, (d) => d.medianMs);
  const startOf = (result: ReturnType<typeof planForecast>, id: string) => result.slots.find((s) => s.id === id)?.start;

  it('starts the message after the whole chain and the queued chain after the message', () => {
    // Its own folder is free: only the repo rule holds the message and the queued chain back
    const result = plan({
      queued: [message],
      chains: [chain('a', ['a1', 'a2']), chain('b', ['b1'], { folder: 'elsewhere', startAfter: ['a'] })],
    });
    expect([startOf(result, 'a2'), startOf(result, 'msg'), startOf(result, 'b1')]).toEqual([100, 200, 300]);
  });

  it('gives no finish time while the chain ahead is paused', () => {
    const paused = chain('a', ['a1'], { halt: { resumeAt: null, message: 'Paused by you.' } });
    const result = plan({ queued: [message], chains: [paused, chain('b', ['b1'], { startAfter: ['a'] })] });
    expect(result.slots).toEqual([]);
    expect(result.blocked.map((b) => b.id).sort()).toEqual(['a1', 'b1', 'msg']);
  });
});
