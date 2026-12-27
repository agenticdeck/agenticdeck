import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

const stopped: string[] = [];

// Stand-ins for the CLI agents: they work until they are told to stop
vi.mock('@local-code/core', async (importOriginal) => {
  const hang = (name: string) => (o: { signal?: AbortSignal; sessionId: string; turnId: string; onEvent(e: object): void }) =>
    new Promise((resolve) => {
      o.signal?.addEventListener('abort', () => {
        stopped.push(name);
        o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'aborted' });
        resolve({ status: 'aborted' });
      });
    });
  return {
    ...(await importOriginal<object>()),
    runClaudeCodeTurn: hang('claude-code'),
    runAntigravityTurn: hang('antigravity'),
  };
});

let daemon: RunningDaemon | null = null;
let llm: http.Server | null = null;
let tmp = '';

afterEach(async () => {
  await daemon?.close();
  llm?.closeAllConnections();
  await new Promise<void>((r) => (llm ? llm.close(() => r()) : r()));
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('Running turns on exit', () => {
  it('lists the turns of every agent and stops them when closing', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-stop-'));
    let llmDropped = false;
    llm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
        return;
      }
      res.on('close', () => (llmDropped = true));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': thinking\n\n');
    });
    await new Promise<void>((r) => llm!.listen(0, '127.0.0.1', () => r()));

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { db, sessions } = daemon;
    db.updateSettings({
      localProvider: 'lmstudio',
      lmStudioUrl: `http://127.0.0.1:${(llm.address() as { port: number }).port}`,
    });
    const ws = db.createOrOpenWorkspace(tmp);
    const backends = ['claude-code', 'antigravity', 'lmstudio'] as const;
    expect(sessions.runningTurns()).toEqual([]);
    for (const backend of backends) {
      const s = db.createSession({ workspaceId: ws.id, title: `chat ${backend}`, backend });
      const res = await fetch(`${daemon.url}/api/sessions/${s.id}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'go' }),
      });
      expect(res.ok).toBe(true);
    }
    expect(sessions.runningTurns().map((t) => [t.backend, t.title])).toEqual(backends.map((b) => [b, `chat ${b}`]));

    await new Promise((r) => setTimeout(r, 300)); // let the local model request start
    const started = Date.now();
    await sessions.stopAllTurns();
    expect(sessions.runningTurns()).toEqual([]);
    expect(stopped.sort()).toEqual(['antigravity', 'claude-code']);
    await vi.waitFor(() => expect(llmDropped).toBe(true));
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
