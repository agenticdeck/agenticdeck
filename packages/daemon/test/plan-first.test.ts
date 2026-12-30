import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { runGit, type AgentEvent } from '@local-code/core';
import { APPROVE_PLAN_PROMPT, PLAN_FIRST_NOTE } from '../src/runtime/plan-first.js';

interface CliCall {
  prompt: string;
  readOnly: boolean;
  approvalMode: string;
}

const calls: CliCall[] = [];
/** What the next stand-in turn does. */
const cli = { fail: false, gate: null as Promise<void> | null };

// Stand-in for the Claude Code CLI: records how it was started and replies
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: {
    prompt: string;
    readOnly?: boolean;
    approvalMode: string;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    calls.push({ prompt: o.prompt, readOnly: o.readOnly === true, approvalMode: o.approvalMode });
    await cli.gate;
    if (cli.fail) throw new Error('boom');
    const message = { id: `m_${o.turnId}`, sessionId: o.sessionId, turnId: o.turnId, role: 'assistant', content: 'Goal: ...', createdAt: Date.now() };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

let tmp: string;
let repo: string;
let daemon: RunningDaemon;
let llm: http.Server | null = null;
let events: AgentEvent[];
const previousHome = process.env.LOCAL_CODE_HOME;

beforeEach(async () => {
  calls.length = 0;
  cli.fail = false;
  cli.gate = null;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-first-'));
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  events = [];
  daemon.sessions.subscribe((e) => events.push(e));
});

afterEach(async () => {
  await daemon.close();
  llm?.closeAllConnections();
  await new Promise<void>((r) => (llm ? llm.close(() => r()) : r()));
  llm = null;
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const request = async (url: string, method: string, body?: object) => {
  const res = await fetch(`${daemon.url}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

function newChat(backend: 'claude-code' | 'lmstudio' = 'claude-code') {
  const workspaceId = daemon.db.createOrOpenWorkspace(repo).id;
  daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: true, allowAutonomousAutoAll: true });
  return daemon.db.createSession({ workspaceId, title: 'chat', backend, approvalMode: 'auto-all' });
}

const chat = (id: string) => daemon.db.getSession(id)!;
const idle = (id: string) => vi.waitFor(() => expect(daemon.sessions.isRunning(id)).toBe(false), { timeout: 10_000 });

async function send(id: string, prompt: string) {
  const res = await request(`/api/sessions/${id}/turns`, 'POST', { prompt });
  expect(res.status).toBe(202);
  await idle(id);
  return res.body;
}

const switchPlanFirst = (id: string, planFirst: boolean) => request(`/api/sessions/${id}`, 'PATCH', { planFirst });
const approve = (id: string) => request(`/api/sessions/${id}/plan/approve`, 'POST', {});

describe('Plan first', () => {
  it('saves the switch per chat without changing updated_at, and tells every window', async () => {
    const session = newChat();
    const res = await switchPlanFirst(session.id, true);
    expect(res.body.session).toMatchObject({ planFirst: true, planProposed: false, updatedAt: session.updatedAt, approvalMode: 'auto-all' });
    expect(chat(newChat().id).planFirst).toBe(false);
    expect(events).toContainEqual({ type: 'plan_first_changed', sessionId: session.id, planFirst: true, planProposed: false });
  });

  it('runs turns read-only with a model-only note until the plan is approved', async () => {
    const session = newChat();
    await switchPlanFirst(session.id, true);
    expect((await approve(session.id)).status).toBe(409);

    await send(session.id, 'Add a dark theme');
    expect(calls[0]).toMatchObject({ readOnly: true, approvalMode: 'ask' });
    expect(calls[0].prompt).toContain('Add a dark theme');
    expect(calls[0].prompt).toContain(PLAN_FIRST_NOTE);
    expect(daemon.db.listMessages(session.id, true)[0].content).toBe('Add a dark theme');
    expect(chat(session.id).planProposed).toBe(true);

    expect((await approve(session.id)).status).toBe(202);
    await idle(session.id);
    expect(calls[1]).toMatchObject({ readOnly: false, approvalMode: 'auto-all' });
    expect(calls[1].prompt).toContain(APPROVE_PLAN_PROMPT);
    expect(calls[1].prompt).not.toContain(PLAN_FIRST_NOTE);
    expect(chat(session.id)).toMatchObject({ planFirst: false, planProposed: false, approvalMode: 'auto-all' });
    expect((await approve(session.id)).status).toBe(409);
  });

  it('offers no approval while a turn runs or after a failed one, and keeps the switch if approving fails', async () => {
    const session = newChat();
    await switchPlanFirst(session.id, true);
    cli.fail = true;
    await send(session.id, 'plan it');
    expect(chat(session.id).planProposed).toBe(false);

    cli.fail = false;
    await send(session.id, 'try again');
    let release!: () => void;
    cli.gate = new Promise((r) => (release = r));
    await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'change step 2' });
    expect((await approve(session.id)).status).toBe(409);
    release();
    await idle(session.id);

    vi.spyOn(daemon.sessions, 'startTurn').mockRejectedValueOnce(new Error('agent updating'));
    expect((await approve(session.id)).body.error).toBe('agent updating');
    expect(chat(session.id)).toMatchObject({ planFirst: true, planProposed: true });
  });

  it('leaves an explicit read-only turn (code review) without the plan note', async () => {
    const session = newChat();
    await switchPlanFirst(session.id, true);
    await daemon.sessions.startTurn(session.id, 'Code review', undefined, [], { readOnly: true });
    await idle(session.id);
    expect(calls[0].readOnly).toBe(true);
    expect(calls[0].prompt).not.toContain(PLAN_FIRST_NOTE);
    expect(chat(session.id).planProposed).toBe(false);
  });

  it('commits and pushes nothing during plan turns, and does after approval', async () => {
    const remote = path.join(tmp, 'remote.git');
    await runGit(['init', '--bare', '-b', 'work', remote], { cwd: tmp });
    await runGit(['init', '-b', 'work'], { cwd: repo });
    await runGit(['config', 'user.email', 't@example.com'], { cwd: repo });
    await runGit(['config', 'user.name', 'T'], { cwd: repo });
    await runGit(['remote', 'add', 'origin', remote], { cwd: repo });
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'base'], { cwd: repo });
    await runGit(['push', '-u', 'origin', 'work'], { cwd: repo });
    const head = async () => (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
    const base = await head();

    const session = newChat();
    daemon.db.updateWorkspaceGitSync(session.workspaceId, { autoPush: true, workBranch: 'work' });
    await switchPlanFirst(session.id, true);
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
    await send(session.id, 'plan it');
    expect(await head()).toBe(base);
    expect(events.filter((e) => e.type === 'git_sync')).toEqual([]);

    expect((await approve(session.id)).status).toBe(202);
    await idle(session.id);
    await vi.waitFor(async () => expect(await head()).not.toBe(base), { timeout: 10_000 });
  });

  it('denies a local model that tries to write', async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: string }>; tools?: Array<{ function: { name: string } }> }> = [];
    llm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
        return;
      }
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        const choice =
          bodies.length === 1
            ? {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"x.txt","content":"x"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              }
            : { delta: { content: 'Here is the plan.' }, finish_reason: 'stop' };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((r) => llm!.listen(0, '127.0.0.1', () => r()));
    daemon.db.updateSettings({
      localProvider: 'lmstudio',
      lmStudioUrl: `http://127.0.0.1:${(llm.address() as { port: number }).port}`,
    });

    const session = newChat('lmstudio');
    await switchPlanFirst(session.id, true);
    await send(session.id, 'Create x.txt');

    const offered = bodies[0].tools!.map((t) => t.function.name);
    expect(offered).toContain('read_file');
    expect(offered).not.toContain('write_file');
    expect(offered).not.toContain('run_command');
    expect(bodies[0].messages.at(-1)!.content).toContain(PLAN_FIRST_NOTE);
    expect(bodies[1].messages.at(-1)!.content).toMatch(/read-only turn|not found|unknown/i);
    await expect(fs.access(path.join(repo, 'x.txt'))).rejects.toThrow();
    expect(chat(session.id).planProposed).toBe(true);
  });
});
