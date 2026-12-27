import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

type TurnOpts = {
  sessionId: string;
  turnId: string;
  signal?: AbortSignal;
  onEvent(e: object): void;
  requestApproval?(req: object): Promise<{ approved: boolean }>;
};

// Stand-in for the Claude Code CLI: asks for one approval, then reports usage and finishes
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: TurnOpts) => {
    const request = {
      approvalId: 'appr_1',
      sessionId: o.sessionId,
      turnId: o.turnId,
      toolCall: { id: 'tc1', name: 'Bash', arguments: { command: 'ls' } },
      riskLevel: 'execute',
      description: 'Run ls',
    };
    o.onEvent({ type: 'tool_approval_required', sessionId: o.sessionId, turnId: o.turnId, request });
    const decision = await o.requestApproval!(request);
    o.onEvent({ type: 'tool_approval_resolved', sessionId: o.sessionId, turnId: o.turnId, approvalId: 'appr_1', decision });
    o.onEvent({
      type: 'turn_usage',
      sessionId: o.sessionId,
      turnId: o.turnId,
      usage: { inputTokens: 5000, cachedInputTokens: 4000, outputTokens: 300, costUsd: 0.12 },
    });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

let daemon: RunningDaemon | null = null;
let socket: WebSocket | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];

afterEach(async () => {
  socket?.close();
  socket = null;
  await daemon?.close();
  daemon = null;
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

const json = { 'Content-Type': 'application/json' };

async function openSocket(url: string, subscribeTo: string) {
  const received: Array<Record<string, unknown>> = [];
  socket = new WebSocket(url.replace(/^http/, 'ws') + '/ws');
  await new Promise<void>((resolve, reject) => {
    socket!.once('open', () => resolve());
    socket!.once('error', reject);
  });
  socket.on('message', (raw) => received.push(JSON.parse(raw.toString())));
  socket.send(JSON.stringify({ type: 'subscribe', sessionId: subscribeTo }));
  await new Promise((r) => setTimeout(r, 50));
  return received;
}

describe('Activity board and per-turn usage', () => {
  it('lists running chats across workspaces, flags approval waits to every window, and stores turn usage', async () => {
    const tmpA = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-activity-'));
    tmpDirs.push(tmpA);
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { db } = daemon;
    const wsA = db.createOrOpenWorkspace(tmpA);
    const wsB = db.createOrOpenWorkspace(process.cwd());
    const open = db.createSession({ workspaceId: wsA.id, title: 'open chat', backend: 'claude-code' });
    const busy = db.createSession({ workspaceId: wsB.id, title: 'busy chat', backend: 'claude-code' });

    db.updateSession(busy.id, {
      plan: [
        { id: '1', title: 'read', status: 'completed' },
        { id: '2', title: 'edit', status: 'in_progress' },
      ],
    });

    // A window showing another chat still hears about the approval wait
    const received = await openSocket(daemon.url, open.id);
    const res = await fetch(`${daemon.url}/api/sessions/${busy.id}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'go' }) });
    expect(res.ok).toBe(true);

    await vi.waitFor(() =>
      expect(received).toContainEqual(
        expect.objectContaining({ type: 'session_status', sessionId: busy.id, running: true, waitingForApproval: true })
      )
    );
    // ... but not the approval card itself
    expect(received.some((e) => e.type === 'tool_approval_required')).toBe(false);

    const activity = (await (await fetch(`${daemon.url}/api/activity`)).json()) as { entries: Array<Record<string, unknown>> };
    expect(activity.entries).toHaveLength(1);
    expect(activity.entries[0]).toMatchObject({
      sessionId: busy.id,
      title: 'busy chat',
      backend: 'claude-code',
      workspaceId: wsB.id,
      waitingForApproval: true,
      approvalTool: 'Bash',
      planProgress: { done: 1, total: 2 },
    });
    expect(typeof activity.entries[0].startedAt).toBe('number');
    const list = (await (await fetch(`${daemon.url}/api/sessions`)).json()) as { sessions: Array<{ id: string; waitingForApproval: boolean }> };
    expect(list.sessions.find((s) => s.id === busy.id)?.waitingForApproval).toBe(true);

    // Approve → the turn finishes, the board empties, usage is stored
    await fetch(`${daemon.url}/api/sessions/${busy.id}/approvals/appr_1`, { method: 'POST', headers: json, body: JSON.stringify({ approved: true }) });
    await vi.waitFor(() =>
      expect(received).toContainEqual(expect.objectContaining({ type: 'session_status', sessionId: busy.id, running: false }))
    );
    expect(received).toContainEqual(
      expect.objectContaining({ type: 'session_status', sessionId: busy.id, running: true, waitingForApproval: false })
    );
    const after = (await (await fetch(`${daemon.url}/api/activity`)).json()) as { entries: unknown[] };
    expect(after.entries).toHaveLength(0);

    const detail = (await (await fetch(`${daemon.url}/api/sessions/${busy.id}/messages`)).json()) as {
      turnUsage: Array<Record<string, unknown>>;
    };
    expect(detail.turnUsage).toHaveLength(1);
    expect(detail.turnUsage[0]).toMatchObject({ inputTokens: 5000, cachedInputTokens: 4000, outputTokens: 300, costUsd: 0.12 });
    expect(detail.turnUsage[0].estimated).toBeUndefined();

    // Deleting the chat drops its usage rows
    await fetch(`${daemon.url}/api/sessions/${busy.id}`, { method: 'DELETE' });
    expect(db.listTurnUsage(busy.id)).toHaveLength(0);
  });

  it('records the tokens a local model reports for each turn', async () => {
    mockLlm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 8192, max_context_length: 8192 }] }));
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello!' }, finish_reason: 'stop' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
    const llmUrl = `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`;

    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-usage-'));
    tmpDirs.push(repo);
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });
    const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: repo }) })).json()) as { workspace: { id: string } };
    const { session } = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id }) })).json()) as { session: { id: string } };

    const received = await openSocket(base, session.id);
    await fetch(`${base}/api/sessions/${session.id}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'hi' }) });
    await vi.waitFor(() => expect(received.some((e) => e.type === 'turn_complete')).toBe(true), { timeout: 10_000 });

    const types = received.map((e) => e.type);
    expect(types.indexOf('turn_usage')).toBe(types.indexOf('turn_complete') - 1);
    expect(received.find((e) => e.type === 'turn_usage')).toMatchObject({ usage: { inputTokens: 120, outputTokens: 7 } });
    await vi.waitFor(() => expect(daemon!.db.listTurnUsage(session.id)).toHaveLength(1));
    expect(daemon.db.listTurnUsage(session.id)[0]).toMatchObject({ inputTokens: 120, outputTokens: 7 });
  });
});
