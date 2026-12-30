import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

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
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-queue-'));
  tmpDirs.push(root);
  const work = path.join(root, 'work');
  await fs.mkdir(work);
  git(work, 'init', '-b', 'work');
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
  await fs.writeFile(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  return { root, work };
}

/** Mock LM Studio: chat `[A]` writes a.txt then waits for `releaseA()`; `[B]` writes b.txt and finishes. */
async function startMockLlm() {
  let releaseA!: () => void;
  const aReleased = new Promise<void>((r) => (releaseA = r));
  let aAtGate!: () => void;
  const aWaiting = new Promise<void>((r) => (aAtGate = r));
  const scripts: Record<string, string[]> = { A: ['a.txt'], B: ['b.txt'] };
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const messages = (JSON.parse(body || '{}') as { messages?: Array<{ role: string }> }).messages ?? [];
      const tag = Object.keys(scripts).find((t) => JSON.stringify(messages).includes(`[${t}]`));
      const step = messages.filter((m) => m.role === 'tool').length;
      const files = tag ? scripts[tag]! : [];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (step < files.length) {
        send({
          choices: [{
            delta: { tool_calls: [{ index: 0, id: `${tag}${step}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: files[step], content: `from ${tag}\n` }) } }] },
            finish_reason: 'tool_calls',
          }],
        });
      } else {
        if (tag === 'A') {
          aAtGate();
          await aReleased;
        }
        send({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] });
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`, releaseA, aWaiting };
}

const json = { 'Content-Type': 'application/json' };

async function setup(llmUrl: string, work: string, dbPath = ':memory:') {
  daemon = await startDaemon({ port: 0, dbPath });
  const base = daemon.url;
  const events: AgentEvent[] = [];
  daemon.sessions.subscribe((e) => events.push(e));
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });
  const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })).json()) as { workspace: { id: string } };
  daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  const newChat = async () =>
    ((await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id, approvalMode: 'auto-all' }) })).json()) as {
      session: { id: string };
    }).session;
  const send = (sessionId: string, prompt: string) =>
    fetch(`${base}/api/sessions/${sessionId}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt }) });
  const queue = async (sessionId: string, prompt: string) =>
    (await (await fetch(`${base}/api/sessions/${sessionId}/turn-queue`, { method: 'POST', headers: json, body: JSON.stringify({ prompt }) })).json()) as {
      queued: { id: string; sessionId: string; prompt: string };
    };
  const listQueue = async () => ((await (await fetch(`${base}/api/turn-queue`)).json()) as { queue: Array<{ id: string; sessionId: string }> }).queue;
  const waitFor = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  return { base, workspace, events, newChat, send, queue, listQueue, waitFor };
}

const started = (events: AgentEvent[], sessionId: string) => events.some((e) => e.type === 'turn_start' && e.sessionId === sessionId);
const completed = (events: AgentEvent[], sessionId: string) =>
  events.some((e) => e.type === 'turn_complete' && e.sessionId === sessionId);

describe('Turn queue (send when the folder is free)', () => {
  it('lists the running chat and its files, holds a queued message until that chat is done, then sends it', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, workspace, events, newChat, send, queue, listQueue, waitFor } = await setup(llm.url, work);
    const chatA = await newChat();
    const chatB = await newChat();

    await send(chatA.id, '[A] write a');
    await llm.aWaiting;

    // The card's data: chat A and the file it changed so far (seen from chat B and from a new chat)
    const fromB = (await (await fetch(`${base}/api/sessions/${chatB.id}/repo-activity`)).json()) as { turns: Array<{ sessionId: string; files: string[]; running: boolean }> };
    expect(fromB.turns).toEqual([{ sessionId: chatA.id, title: expect.any(String), running: true, files: ['a.txt'] }]);
    const fromWs = (await (await fetch(`${base}/api/workspaces/${workspace.id}/repo-activity`)).json()) as { turns: unknown[] };
    expect(fromWs.turns).toHaveLength(1);
    const fromA = (await (await fetch(`${base}/api/sessions/${chatA.id}/repo-activity`)).json()) as { turns: unknown[] };
    expect(fromA.turns).toEqual([]); // a chat never waits for itself

    const { queued } = await queue(chatB.id, '[B] write b');
    expect(queued).toMatchObject({ sessionId: chatB.id, prompt: '[B] write b' });
    await new Promise((r) => setTimeout(r, 200));
    expect(started(events, chatB.id)).toBe(false);
    expect((await listQueue()).map((q) => q.id)).toEqual([queued.id]);
    expect(events.some((e) => (e as { type: string }).type === 'turn_queue_updated')).toBe(false); // not an AgentEvent

    llm.releaseA();
    await waitFor(() => completed(events, chatB.id), 'the queued message to run');
    const aDone = events.findIndex((e) => e.type === 'turn_complete' && e.sessionId === chatA.id);
    const bStart = events.findIndex((e) => e.type === 'turn_start' && e.sessionId === chatB.id);
    expect(aDone).toBeGreaterThanOrEqual(0);
    expect(bStart).toBeGreaterThan(aDone);
    expect(await listQueue()).toEqual([]);
    await expect(fs.readFile(path.join(work, 'b.txt'), 'utf8')).resolves.toBe('from B\n');
  });

  it('a message queued in the chat that is still running is sent as its next turn', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { events, newChat, send, queue, listQueue, waitFor } = await setup(llm.url, work);
    const chat = await newChat();
    await send(chat.id, '[A] write a');
    await llm.aWaiting;

    const { queued } = await queue(chat.id, '[B] write b');
    await new Promise((r) => setTimeout(r, 200));
    expect(events.filter((e) => e.type === 'turn_start' && e.sessionId === chat.id)).toHaveLength(1);
    expect((await listQueue()).map((q) => q.id)).toEqual([queued.id]);

    llm.releaseA();
    await waitFor(() => events.filter((e) => e.type === 'turn_complete' && e.sessionId === chat.id).length === 2, 'the queued turn to run');
    expect(await listQueue()).toEqual([]);
    // The queued turn started only after the first one finished
    const firstDone = events.findIndex((e) => e.type === 'turn_complete' && e.sessionId === chat.id);
    const starts = events.flatMap((e, i) => (e.type === 'turn_start' && e.sessionId === chat.id ? [i] : []));
    expect(starts[1]).toBeGreaterThan(firstDone);
  });

  it('several messages queued in a running chat are sent together as one turn', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { events, newChat, send, queue, listQueue, waitFor } = await setup(llm.url, work);
    const chat = await newChat();
    await send(chat.id, '[A] write a');
    await llm.aWaiting;

    await queue(chat.id, 'first follow-up');
    await queue(chat.id, 'second follow-up');
    expect(await listQueue()).toHaveLength(2);

    llm.releaseA();
    await waitFor(() => events.filter((e) => e.type === 'turn_complete' && e.sessionId === chat.id).length === 2, 'the merged turn to run');
    await new Promise((r) => setTimeout(r, 200));
    expect(events.filter((e) => e.type === 'turn_start' && e.sessionId === chat.id)).toHaveLength(2);
    expect(await listQueue()).toEqual([]);
  });

  it('a cancelled message is never sent, and a queued message whose folder is free is sent right away', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, events, newChat, send, queue, listQueue, waitFor } = await setup(llm.url, work);
    const chatA = await newChat();
    const chatB = await newChat();
    await send(chatA.id, '[A] write a');
    await llm.aWaiting;

    const { queued } = await queue(chatB.id, '[B] write b');
    const del = (await (await fetch(`${base}/api/turn-queue/${queued.id}`, { method: 'DELETE' })).json()) as { removed: { id: string } | null };
    expect(del.removed?.id).toBe(queued.id);
    expect(await listQueue()).toEqual([]);

    llm.releaseA();
    await waitFor(() => completed(events, chatA.id), 'chat A to finish');
    await new Promise((r) => setTimeout(r, 300));
    expect(started(events, chatB.id)).toBe(false);

    // Nothing running now: queuing sends at once
    await queue(chatB.id, '[B] write b');
    await waitFor(() => completed(events, chatB.id), 'the queued message to run');
    expect(await listQueue()).toEqual([]);

    // Bad requests are rejected
    const empty = await fetch(`${base}/api/sessions/${chatB.id}/turn-queue`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: '  ' }) });
    expect(empty.status).toBe(400);
    const unknown = await fetch(`${base}/api/sessions/nope/turn-queue`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'x' }) });
    expect(unknown.status).toBe(400);
  });

  it('queued messages survive a restart and are sent once the daemon is back', async () => {
    const { root, work } = await makeRepo();
    const llm = await startMockLlm();
    const dbPath = path.join(root, 'state.db');
    const first = await setup(llm.url, work, dbPath);
    const chatB = await first.newChat();
    // Stored without draining, as if the app closed while another chat was still running
    daemon!.sessions.queue.add(chatB.id, '[B] write b');
    await daemon!.close();
    daemon = null;

    const second = await setup(llm.url, work, dbPath);
    await second.waitFor(() => completed(second.events, chatB.id), 'the restored message to run');
    expect(await second.listQueue()).toEqual([]);
    await expect(fs.readFile(path.join(work, 'b.txt'), 'utf8')).resolves.toBe('from B\n');
  });

  it('deleting a chat drops its queued messages', async () => {
    const { work } = await makeRepo();
    const llm = await startMockLlm();
    const { base, newChat, listQueue } = await setup(llm.url, work);
    const chatB = await newChat();
    daemon!.sessions.queue.add(chatB.id, '[B] write b');
    expect(await listQueue()).toHaveLength(1);
    await fetch(`${base}/api/sessions/${chatB.id}`, { method: 'DELETE' });
    expect(await listQueue()).toEqual([]);
  });
});
