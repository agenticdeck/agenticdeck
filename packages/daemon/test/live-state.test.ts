import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-live-home-'));
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

type NativeStub = {
  ensureLoaded: (id: string | null, onStart?: (i: { model: { id: string; name: string }; reason: string }) => void) => Promise<unknown>;
};

async function localChat(d: RunningDaemon) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-live-ws-'));
  const ws = d.db.createOrOpenWorkspace(dir);
  return d.db.createSession({ workspaceId: ws.id, title: 'local', backend: 'lmstudio', modelId: 'tiny' });
}

describe('stalled model load', () => {
  it('Stop ends a turn whose model load never finishes', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const native = daemon.sessions.native as unknown as NativeStub;
    native.ensureLoaded = (_id, onStart) => {
      onStart?.({ model: { id: 'tiny', name: 'Tiny' }, reason: 'not_loaded' });
      return new Promise(() => {}); // hangs forever
    };
    const session = await localChat(daemon);
    const types: string[] = [];
    daemon.sessions.subscribe((e) => {
      if (e.sessionId === session.id) types.push(e.type);
    });
    await daemon.sessions.startTurn(session.id, 'hi');
    await vi.waitFor(() => expect(types).toContain('model_loading'));

    expect(daemon.sessions.abortTurn(session.id)).toBe(true);
    await vi.waitFor(() => expect(daemon!.sessions.isRunning(session.id)).toBe(false), { timeout: 1000 });
    expect(types).toContain('turn_complete');
  });
});

describe('model load timeout', () => {
  it('ends a load that takes too long with a clear turn_error', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const native = daemon.sessions.native as unknown as NativeStub;
    native.ensureLoaded = (_id, onStart) => {
      onStart?.({ model: { id: 'tiny', name: 'Tiny' }, reason: 'not_loaded' });
      return new Promise(() => {});
    };
    daemon.sessions.modelLoadTimeoutMs = 50;
    const session = await localChat(daemon);
    const events: Array<{ type: string; error?: string }> = [];
    daemon.sessions.subscribe((e) => {
      if (e.sessionId === session.id && e.type !== 'session_status') events.push(e as never);
    });
    await daemon.sessions.startTurn(session.id, 'hi');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn_error')).toBe(true));
    expect(events.map((e) => e.type)).toEqual(['turn_start', 'model_loading', 'turn_error']);
    expect(events[2].error).toMatch(/did not finish loading within 1 second/);
    expect(daemon.sessions.isRunning(session.id)).toBe(false);
    expect(daemon.sessions.liveState(session.id)).toEqual({ running: false });
  });

  it('reports a load that finishes without a ready model as turn_error', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const native = daemon.sessions.native as unknown as NativeStub;
    native.ensureLoaded = async () => ({ status: 'idle' });
    const session = await localChat(daemon);
    const errors: string[] = [];
    daemon.sessions.subscribe((e) => {
      if (e.sessionId === session.id && e.type === 'turn_error') errors.push(e.error);
    });
    await daemon.sessions.startTurn(session.id, 'hi');
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatch(/could not get a model ready/);
  });
});

describe('live state on resubscribe', () => {
  it('sends the running turn\'s phase and real start times each time a window subscribes', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const native = daemon.sessions.native as unknown as NativeStub;
    native.ensureLoaded = (_id, onStart) => {
      onStart?.({ model: { id: 'tiny', name: 'Tiny' }, reason: 'switching' });
      return new Promise(() => {});
    };
    const session = await localChat(daemon);
    const other = await localChat(daemon);
    const { turnId } = await daemon.sessions.startTurn(session.id, 'hi');

    const received: Array<{ type: string; sessionId: string; live?: Record<string, unknown> }> = [];
    const socket = new WebSocket(daemon.url.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.on('message', (raw) => received.push(JSON.parse(raw.toString())));
    const snapshot = async (sessionId: string) => {
      const before = received.length;
      socket.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await vi.waitFor(() =>
        expect(received.slice(before).some((e) => e.type === 'turn_live_state' && e.sessionId === sessionId)).toBe(true)
      );
      return received.slice(before).find((e) => e.type === 'turn_live_state' && e.sessionId === sessionId)!.live!;
    };

    try {
      const first = await snapshot(session.id);
      expect(first).toMatchObject({
        running: true,
        turnId,
        phase: 'loading_model',
        loadingModel: { modelId: 'tiny', modelName: 'Tiny', reason: 'switching' },
      });
      expect(typeof first.startedAt).toBe('number');

      // Switch to another chat and back: the same start times come back, not "now"
      expect(await snapshot(other.id)).toEqual({ running: false });
      await new Promise((r) => setTimeout(r, 30));
      const again = await snapshot(session.id);
      expect(again.startedAt).toBe(first.startedAt);
      expect((again.loadingModel as { startedAt: number }).startedAt).toBe(
        (first.loadingModel as { startedAt: number }).startedAt
      );

      // The model is ready and text streams: the phase and streamed text are restored
      const emit = (daemon.sessions as unknown as { emit(e: object): void }).emit.bind(daemon.sessions);
      emit({ type: 'model_ready', sessionId: session.id, turnId, modelId: 'tiny', contextLength: 4096 });
      emit({ type: 'thinking_delta', sessionId: session.id, turnId, delta: 'hmm' });
      emit({ type: 'text_delta', sessionId: session.id, turnId, delta: 'Hel' });
      emit({ type: 'text_delta', sessionId: session.id, turnId, delta: 'lo' });
      const streaming = await snapshot(session.id);
      expect(streaming).toMatchObject({ phase: 'responding', streamingText: 'Hello', streamingThinking: 'hmm' });
      expect(streaming.loadingModel).toBeUndefined();

      emit({
        type: 'tool_call_start',
        sessionId: session.id,
        turnId,
        toolCall: { id: 't1', name: 'read_file', arguments: {} },
        riskLevel: 'read',
      });
      const tool = await snapshot(session.id);
      expect(tool.phase).toBe('tool');
      expect(tool.activeTools).toEqual([expect.objectContaining({ toolCall: expect.objectContaining({ id: 't1' }) })]);

      // Stopped: the next window sees an idle chat (no stale "Loading model")
      daemon.sessions.abortTurn(session.id);
      await vi.waitFor(() => expect(daemon!.sessions.isRunning(session.id)).toBe(false));
      expect(await snapshot(session.id)).toEqual({ running: false });

      // The messages endpoint carries the same state for a window that just opened the chat
      const body = (await (await fetch(`${daemon.url}/api/sessions/${session.id}/messages`)).json()) as { live: unknown };
      expect(body.live).toEqual({ running: false });
    } finally {
      socket.close();
    }
  });
});
