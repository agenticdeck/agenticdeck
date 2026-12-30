import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeModelServer, NativeServerState, StoredMessage } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import type { NativeHelperDescription } from '../src/runtime/native-helper-service.js';

const GIB = 1024 ** 3;
interface Call {
  model: string;
  messages: Array<{ role: string; content: string }>;
  tools?: unknown[];
  chat_template_kwargs?: { enable_thinking?: boolean };
}
/** A stand-in for one `llama-server`; `respond` can fail or delay a reply. */
interface FakeLlm {
  url: string;
  calls: Call[];
  respond: (call: Call) => Promise<{ status?: number; content?: string; tool?: [string, object] }>;
  close: () => Promise<void>;
}

let daemon: RunningDaemon;
let dir: string;
let prevHome: string | undefined;
let main: FakeLlm;
let helper: FakeLlm;

async function fakeLlm(name: string): Promise<FakeLlm> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (!req.url?.includes('chat/completions')) return void res.writeHead(404).end('{}');
    const call = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Call;
    fake.calls.push(call);
    const reply = await fake.respond(call);
    if (reply.status) return void res.writeHead(reply.status).end(JSON.stringify({ error: { message: 'stopped' } }));
    const delta = reply.tool
      ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) } }] }
      : { content: reply.content ?? `from ${name}` };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const fake: FakeLlm = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls: [],
    respond: async () => ({}),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
  return fake;
}

/** Replaces the process handling: "loading" points at the stand-in. */
function fakeProcess(server: NativeModelServer, baseUrl: string) {
  let state: NativeServerState = { status: 'idle' };
  server.getState = () => ({ ...state });
  server.isLoaded = (id) => state.status === 'loaded' && state.modelId === id;
  server.unload = async () => void (state = { status: 'idle' });
  server.load = async (_engine, m, options) => {
    state = { status: 'loaded', modelId: m.id, contextLength: options.contextLength, options, baseUrl };
    return { ...state };
  };
}

const native = () => daemon.sessions.native;
const enable = () => daemon.db.updateSettings({ nativeHelperEnabled: true, nativeHelperModelId: 'small' });
const mainModel = () => native().server.getState().modelId;
const post = async (route: string, body: object = {}) => {
  const res = await fetch(`${daemon.url}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
};
const describeHelper = async () =>
  (await (await fetch(`${daemon.url}/api/native/helper`)).json()) as NativeHelperDescription;

function newChat(files = dir) {
  const ws = daemon.db.createOrOpenWorkspace(files);
  daemon.db.updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
  const session = daemon.db.createSession({ workspaceId: ws.id, backend: 'lmstudio', modelId: 'main', approvalMode: 'auto-all' });
  return { ws, session };
}
const commit = (body: object = {}) => post(`/api/workspaces/${newChat().ws.id}/git/commit-message`, body);
const longHistory = (sessionId: string, chars: number) =>
  daemon.db.insertMessage({
    id: 'old', sessionId, turnId: 't0', role: 'user', content: 'x'.repeat(chars), createdAt: 1,
  } as StoredMessage);

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-helper-routing-'));
  process.env.LOCAL_CODE_HOME = path.join(dir, 'home');
  dir = path.join(dir, 'repo');
  await fs.mkdir(dir);
  execFileSync('git', ['init', '-q', '-b', 'feature'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'a.txt'), 'needle\n');
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  main = await fakeLlm('main');
  helper = await fakeLlm('helper');
  daemon.db.updateSettings({ localProvider: 'native', memoryAutoCapture: false });
  native().readAvailableRam = async () => 16 * GIB;
  native().getGpu = async () => ({ vendor: 'nvidia', vramMiB: 12288 });
  native().activeEngine = async () => ({ variant: 'cuda', tag: 'b1', serverPath: 'x', installedAt: 0 }) as never;
  const model = (id: string, gib: number, architecture = 'qwen3') => ({
    id, name: id, path: 'x', sizeBytes: gib * GIB, root: 'x', architecture, maxContextLength: 32768, contextBytesPerToken: 32768,
  });
  native().listModels = async () => [model('main', 6), model('other', 5), model('small', 2), model('bge-m3', 1, 'bert')];
  native().prepareSlotForSession = async () => undefined as never;
  native().saveActiveSlot = async () => {};
  fakeProcess(native().server, main.url);
  fakeProcess(daemon.sessions.helper.server, helper.url);
  await native().ensureLoaded('main');
});

afterEach(async () => {
  await daemon.close();
  await Promise.all([main.close(), helper.close()]);
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

describe('commit messages and PR drafts', () => {
  it('stay on the main model while the helper is off or the provider is another one', async () => {
    expect((await commit()).body.message).toBe('from main');
    enable();
    daemon.db.updateSettings({ localProvider: 'openai', openaiBaseUrl: `${main.url}/v1`, defaultModelId: 'main' });
    expect((await commit()).body.message).toBe('from main');
    expect(helper.calls).toHaveLength(0);
  });

  it('use the helper when it is on, without thinking, and free it afterwards', async () => {
    enable();
    expect((await commit({ mainModelId: 'other' })).body.message).toBe('from helper');
    helper.respond = async () => ({ content: '{"title":"T","body":"B"}' });
    const draft = await post(`/api/workspaces/${newChat().ws.id}/github/prs/draft`, { base: 'main' });
    expect(draft.body).toMatchObject({ title: 'T', body: 'B' });
    expect(helper.calls.map((c) => c.model)).toEqual(['small', 'small']);
    expect(helper.calls[0].chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(main.calls).toHaveLength(0);
    expect(mainModel()).toBe('main');
    expect(daemon.sessions.helper.status().busy).toBe(false);
  });

  it('let an explicit modelId win', async () => {
    enable();
    expect((await commit({ modelId: 'other' })).body.message).toBe('from main');
    expect(mainModel()).toBe('other');
    expect(helper.calls).toHaveLength(0);
  });

  it('fall back when the helper does not fit in memory or fails', async () => {
    enable();
    native().getGpu = async () => ({ vendor: 'nvidia', vramMiB: 7168 });
    native().readAvailableRam = async () => GIB;
    expect((await commit()).body.message).toBe('from main');
    expect(helper.calls).toHaveLength(0);

    native().getGpu = async () => ({ vendor: 'nvidia', vramMiB: 12288 });
    native().readAvailableRam = async () => 16 * GIB;
    helper.respond = async () => ({ status: 400 });
    expect((await commit()).body.message).toBe('from main');
    expect(helper.calls).toHaveLength(1);
    expect(daemon.sessions.helper.status().busy).toBe(false);
  });
});

describe('side questions', () => {
  it('run on the helper during a turn and leave the main slot alone', async () => {
    enable();
    const { session } = newChat();
    const dirty = vi.spyOn(native(), 'markSlotDirty');
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    main.respond = async () => (await held, {});
    await daemon.sessions.startTurn(session.id, 'long job');
    await vi.waitFor(() => expect(main.calls).toHaveLength(1));

    const ask = () => post(`/api/sessions/${session.id}/btw`, { question: 'why?' });
    expect((await ask()).body).toEqual({ answer: 'from helper', via: 'transcript' });
    expect(dirty).not.toHaveBeenCalled();
    // Without the helper the main model is busy, as before; that request is refused, not queued
    helper.respond = async () => ({ status: 500 });
    expect((await ask()).body.error).toMatch(/busy with a turn/);
    daemon.db.updateSettings({ nativeHelperEnabled: false });
    expect((await ask()).body.error).toMatch(/busy with a turn/);
    expect(dirty).not.toHaveBeenCalled();
    expect(main.calls).toHaveLength(1);

    finish();
    await vi.waitFor(() => expect(daemon.sessions.isRunning(session.id)).toBe(false));
    expect((await ask()).body.answer).toBe('from main');
    expect(dirty).toHaveBeenCalled();
  });

  it('use the main model, uncut, when the prompt is too long for the helper', async () => {
    enable();
    const { session } = newChat();
    longHistory(session.id, 23_000);
    const question = 'y'.repeat(6_000);
    const { body } = await post(`/api/sessions/${session.id}/btw`, { question });
    expect(body.answer).toBe('from main');
    expect(main.calls[0].messages[1].content).toContain(question);
    expect(main.calls[0].messages[1].content).toContain('x'.repeat(23_000));
    // Not even loaded for it
    expect(daemon.sessions.helper.status().state).toBe('idle');
  });
});

it('gives a turn’s read-only subagent to the helper', async () => {
  enable();
  const { session } = newChat();
  let first = true;
  main.respond = async () => {
    if (!first) return { content: 'answer' };
    first = false;
    return { tool: ['task', { description: 'look', prompt: 'Find the needle' }] };
  };
  await daemon.sessions.startTurn(session.id, 'go');
  await vi.waitFor(() => expect(daemon.sessions.isRunning(session.id)).toBe(false), { timeout: 10_000 });
  expect(main.calls).toHaveLength(2);
  expect(helper.calls).toHaveLength(1);
  expect(JSON.stringify(main.calls[1].messages)).toContain('from helper');
  expect(daemon.sessions.helper.status().busy).toBe(false);
});

describe('status route', () => {
  it('lists the models to choose from and says why the helper does not fit', async () => {
    const off = await describeHelper();
    expect(off).toMatchObject({ enabled: false, state: 'idle', reason: null });
    expect(off.candidates.map((c) => c.id)).toEqual(['small', 'other']);
    enable();
    expect((await describeHelper()).reason).toBeNull();
    native().readAvailableRam = async () => GIB;
    native().getGpu = async () => ({ vendor: 'nvidia', vramMiB: 7168 });
    expect((await describeHelper()).reason).toMatch(/Not enough free memory/);
    expect(daemon.sessions.helper.status().state).toBe('idle');
  });

  it('keeps the reason of a failed start, and turning the helper off unloads it', async () => {
    enable();
    const load = daemon.sessions.helper.server.load;
    daemon.sessions.helper.server.load = async () => ({ status: 'error' });
    await commit();
    expect((await describeHelper()).reason).toMatch(/did not load/);
    daemon.sessions.helper.server.load = load;
    await commit();
    expect(await describeHelper()).toMatchObject({ state: 'loaded', reason: null });
    await fetch(`${daemon.url}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nativeHelperEnabled: false }),
    });
    await vi.waitFor(() => expect(daemon.sessions.helper.status().state).toBe('idle'));
  });
});
