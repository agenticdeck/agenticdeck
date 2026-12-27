import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

// Stand-in for the Claude Code CLI: streams a bit of text, finishes on "finish", else works until stopped
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: (o: {
    prompt?: string;
    signal?: AbortSignal;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
  }) =>
    new Promise((resolve) => {
      o.onEvent({ type: 'text_delta', sessionId: o.sessionId, turnId: o.turnId, delta: 'hi' });
      if (o.prompt?.trimEnd().endsWith('finish')) {
        o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
        resolve({ status: 'completed' });
        return;
      }
      if (o.prompt?.trimEnd().endsWith('fail')) {
        o.onEvent({ type: 'turn_error', sessionId: o.sessionId, turnId: o.turnId, error: 'boom' });
        resolve({ status: 'error' });
        return;
      }
      o.signal?.addEventListener('abort', () => {
        o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'aborted' });
        resolve({ status: 'aborted' });
      });
    }),
}));

let daemon: RunningDaemon | null = null;
let socket: WebSocket | null = null;

afterEach(async () => {
  socket?.close();
  await daemon?.close();
});

describe('Sidebar running status', () => {
  it('tells every window when any chat starts and stops, after the run list changes', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { db, sessions } = daemon;
    const ws = db.createOrOpenWorkspace(process.cwd());
    const open = db.createSession({ workspaceId: ws.id, title: 'open chat', backend: 'claude-code' });
    const background = db.createSession({ workspaceId: ws.id, title: 'background chat', backend: 'claude-code' });

    // In-process: when "stopped" is announced, a refetch must already see the chat as stopped
    const runningAtStatus: boolean[] = [];
    sessions.subscribe((e) => {
      if (e.type === 'session_status' && e.sessionId === background.id && !e.running) {
        runningAtStatus.push(sessions.isRunning(background.id));
      }
    });

    // A window that has the other chat open
    const received: Array<{ type: string; sessionId: string; running?: boolean }> = [];
    socket = new WebSocket(daemon.url.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((resolve, reject) => {
      socket!.once('open', () => resolve());
      socket!.once('error', reject);
    });
    socket.on('message', (raw) => received.push(JSON.parse(raw.toString())));
    socket.send(JSON.stringify({ type: 'subscribe', sessionId: open.id }));
    await new Promise((r) => setTimeout(r, 50));

    const res = await fetch(`${daemon.url}/api/sessions/${background.id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'go' }),
    });
    expect(res.ok).toBe(true);
    await vi.waitFor(() =>
      expect(received).toContainEqual(expect.objectContaining({ type: 'session_status', sessionId: background.id, running: true }))
    );

    sessions.abortTurn(background.id);
    await vi.waitFor(() =>
      expect(received).toContainEqual(
        expect.objectContaining({ type: 'session_status', sessionId: background.id, running: false, outcome: 'aborted' })
      )
    );
    expect(runningAtStatus).toEqual([false]);

    // Completed and errored turns also broadcast their outcome on session_status
    const resDone = await fetch(`${daemon.url}/api/sessions/${background.id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'finish' }),
    });
    expect(resDone.ok).toBe(true);
    await vi.waitFor(() =>
      expect(received).toContainEqual(
        expect.objectContaining({ type: 'session_status', sessionId: background.id, running: false, outcome: 'completed' })
      )
    );

    const resErr = await fetch(`${daemon.url}/api/sessions/${background.id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'fail' }),
    });
    expect(resErr.ok).toBe(true);
    await vi.waitFor(() =>
      expect(received).toContainEqual(
        expect.objectContaining({ type: 'session_status', sessionId: background.id, running: false, outcome: 'error' })
      )
    );

    // Streaming events of other chats still stay out of this window
    expect(received.some((e) => e.type === 'text_delta' || e.type === 'turn_complete')).toBe(false);
  });
});
