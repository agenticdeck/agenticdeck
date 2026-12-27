import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { writeFakeGguf } from '../../core/test/fake-gguf.js';

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-native-home-'));
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

const json = { 'Content-Type': 'application/json' };

describe('native models (built-in engine) API', () => {
  it('lists GGUF models from configured folders when the built-in engine is selected', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-native-models-'));
    await writeFakeGguf(path.join(dir, 'Tiny-1B-Q8_0.gguf'), {
      'general.architecture': 'llama',
      'general.file_type': 7,
      'llama.context_length': 8192,
    });
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;

    const put = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ localProvider: 'native', nativeModelDirs: [dir], nativeContextLength: 16384 }),
    });
    expect(((await put.json()) as { localProvider: string }).localProvider).toBe('native');

    const models = (await (await fetch(`${base}/api/models`)).json()) as {
      connected: boolean;
      error?: string;
      models: Array<{ id: string; provider: string; contextLength: number; maxContextLength?: number; quantization?: string }>;
    };
    // No engine installed in the temp home yet
    expect(models.connected).toBe(false);
    expect(models.error).toMatch(/not installed/);
    const tiny = models.models.find((m) => m.id === 'tiny-1b-q8_0');
    // Default context = 70% of the model maximum
    expect(tiny).toMatchObject({ provider: 'native', contextLength: 5120, maxContextLength: 8192, quantization: 'Q8_0' });
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ nativeModelContext: { 'tiny-1b-q8_0': 6144 } }) });
    const again = (await (await fetch(`${base}/api/models`)).json()) as { models: Array<{ id: string; contextLength: number }> };
    expect(again.models.find((m) => m.id === 'tiny-1b-q8_0')?.contextLength).toBe(6144);

    const status = (await (await fetch(`${base}/api/native/status`)).json()) as { modelDirs: string[]; engines: unknown[]; server: { status: string } };
    expect(status.modelDirs).toContain(path.resolve(dir));
    expect(status.engines).toEqual([]);
    expect(status.server.status).toBe('idle');

    const load = await fetch(`${base}/api/native/load`, { method: 'POST', headers: json, body: JSON.stringify({ modelId: 'tiny-1b-q8_0' }) });
    expect(load.status).toBe(502);
    expect(((await load.json()) as { error: string }).error).toMatch(/engine is not installed/);
  });
});

describe('native load memory fallback', () => {
  it('halves the context after an out-of-memory failure and reports it', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const native = daemon.sessions.native as unknown as {
      activeEngine: () => Promise<unknown>;
      listModels: () => Promise<unknown[]>;
      server: { load: (e: unknown, m: unknown, o: { contextLength: number }) => Promise<unknown>; getLogs: () => string[] };
      load: (id: string) => Promise<{ contextLength?: number; note?: string }>;
    };
    daemon.sessions.native.readAvailableRam = async () => undefined; // not this computer's
    native.activeEngine = async () => ({ variant: 'cuda', tag: 'b1', serverPath: 'x', installedAt: 0 });
    native.listModels = async () => [{ id: 'big', name: 'Big', path: 'x', sizeBytes: 1, root: 'x', maxContextLength: 131072 }];
    const tried: number[] = [];
    native.server.load = async (_e, _m, o) => {
      tried.push(o.contextLength);
      if (o.contextLength > 30000) throw new Error('llama-server exited (code 1). cudaMalloc failed: out of memory');
      return { status: 'loaded', modelId: 'big', contextLength: o.contextLength };
    };
    const state = await native.load('big');
    expect(tried).toEqual([91136, 45056, 22528]);
    expect(state.contextLength).toBe(22528);
    expect(state.note).toMatch(/22,528 tokens/);
  });
});

describe('local turn with an unloaded built-in model', () => {
  it('shows the prompt first, announces the model load, then reports load errors as turn_error', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-native-turn-'));
    await writeFakeGguf(path.join(dir, 'Tiny-1B-Q8_0.gguf'), { 'general.architecture': 'llama', 'llama.context_length': 8192 });
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-native-ws-'));
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    // Built-in engine is the default runner
    expect(((await (await fetch(`${base}/api/settings`)).json()) as { localProvider: string }).localProvider).toBe('native');
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ nativeModelDirs: [dir] }) });
    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: ws }) })
    ).json()) as { workspace: { id: string } };
    const { session } = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ workspaceId: workspace.id, backend: 'lmstudio', modelId: 'tiny-1b-q8_0' }),
      })
    ).json()) as { session: { id: string } };

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    daemon.sessions.subscribe((e) => {
      if (e.sessionId === session.id && e.type !== 'session_status') events.push(e as never);
    });
    const res = await fetch(`${base}/api/sessions/${session.id}/turns`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ prompt: 'hi' }),
    });
    expect(res.status).toBe(202);
    for (let i = 0; i < 50 && !events.some((e) => e.type === 'turn_error'); i++) await new Promise((r) => setTimeout(r, 50));

    expect(events.map((e) => e.type)).toEqual(['turn_start', 'model_loading', 'turn_error']);
    expect(events[1]).toMatchObject({ modelId: 'tiny-1b-q8_0', reason: 'not_loaded' });
    expect(String(events[2].error)).toMatch(/engine is not installed/);
    expect(daemon.db.listMessages(session.id).map((m) => m.content)).toEqual(['hi']);
    expect(daemon.sessions.isRunning(session.id)).toBe(false);
  });
});
