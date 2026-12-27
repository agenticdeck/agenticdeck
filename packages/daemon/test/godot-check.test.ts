import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

interface CliCall {
  prompt: string;
  readOnly: boolean;
  attachments: string[];
}

const calls: CliCall[] = [];

// Stand-in for the Claude Code CLI and for recording the game (covered in core's godot-visual-check test)
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@local-code/core')>()),
  captureGodotFrames: async () => ({
    frames: [{ name: 'frame-01-t0.00s.png', time: 0, data: 'iVBORw0KGgo=', width: 640, height: 360 }],
    totalFrames: 30,
    log: 'SCRIPT ERROR: boom',
    godotPath: 'godot',
  }),
  runClaudeCodeTurn: async (o: {
    prompt: string;
    readOnly?: boolean;
    attachments: Array<{ name: string }>;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
  }) => {
    calls.push({ prompt: o.prompt, readOnly: o.readOnly === true, attachments: o.attachments.map((a) => a.name) });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

let tmp: string;
let repo: string;
let daemon: RunningDaemon;
let llm: http.Server | null = null;
const previousHome = process.env.LOCAL_CODE_HOME;

beforeEach(async () => {
  calls.length = 0;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-godot-route-'));
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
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
  return daemon.db.createSession({ workspaceId, title: 'chat', backend, approvalMode: 'auto-all' });
}

describe('Check game visually (daemon)', () => {
  it('is offered only for folders with a project.godot', async () => {
    const session = newChat();
    expect((await request(`/api/sessions/${session.id}/godot-check`, 'GET')).body.available).toBe(false);
    await fs.writeFile(path.join(repo, 'project.godot'), '');
    expect((await request(`/api/sessions/${session.id}/godot-check`, 'GET')).body.available).toBe(true);
  });

  it('starts a read-only turn with the frames and the log', async () => {
    const session = newChat();
    const res = await request(`/api/sessions/${session.id}/godot-check`, 'POST', { criteria: 'No flicker' });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(daemon.sessions.isRunning(session.id)).toBe(false));
    expect(calls).toHaveLength(1);
    expect(calls[0].readOnly).toBe(true);
    expect(calls[0].attachments).toEqual(['frame-01-t0.00s.png', 'godot-log.txt']);
    expect(calls[0].prompt).toContain('No flicker');
  });

  it('refuses a local model that cannot read images', async () => {
    llm = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'text-only', type: 'llm', state: 'loaded' }] }));
    });
    await new Promise<void>((r) => llm!.listen(0, '127.0.0.1', r));
    const { port } = llm.address() as { port: number };
    daemon.db.updateSettings({ localProvider: 'lmstudio', lmStudioUrl: `http://127.0.0.1:${port}` });

    const session = newChat('lmstudio');
    const res = await request(`/api/sessions/${session.id}/godot-check`, 'POST', {});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('no_image_support');
    expect(res.body.error).toContain("can't read images");
    expect(daemon.db.listMessages(session.id, true)).toHaveLength(0);
  });
});
