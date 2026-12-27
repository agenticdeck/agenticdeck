import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

const json = { 'Content-Type': 'application/json' };
let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];
const prevHome = process.env.LOCAL_CODE_HOME;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  await new Promise<void>((r) => (mockLlm ? mockLlm.close(() => r()) : r()));
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function tmpDir(prefix: string) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

async function startMockLlm() {
  const bodies: Array<Record<string, unknown>> = [];
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 8192 }] }));
      return;
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      bodies.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Side answer.' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`, bodies };
}

async function setup(backend: 'lmstudio' | 'claude-code' | 'antigravity', llmUrl = 'http://127.0.0.1:9') {
  const home = await tmpDir('lc-slash-home-');
  process.env.LOCAL_CODE_HOME = home;
  const work = await tmpDir('lc-slash-work-');
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: json,
    body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }),
  });
  const { workspace } = (await (
    await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })
  ).json()) as { workspace: { id: string } };
  const { session } = (await (
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ workspaceId: workspace.id, backend, modelId: 'm' }),
    })
  ).json()) as { session: { id: string } };
  return { base, sessionId: session.id, work };
}

function addHistory(sessionId: string, count: number) {
  for (let i = 0; i < count; i++) {
    daemon!.db.insertMessage({
      id: `h${i}`,
      sessionId,
      turnId: `t${Math.floor(i / 2)}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: i % 2 === 0 ? `question ${i}` : `answer ${i}`,
      createdAt: i + 1,
    });
  }
}

const btw = (base: string, sessionId: string, question: string) =>
  fetch(`${base}/api/sessions/${sessionId}/btw`, { method: 'POST', headers: json, body: JSON.stringify({ question }) });

describe('/btw side questions', () => {
  it('local model: one completion with the transcript and no tools, nothing stored', async () => {
    const llm = await startMockLlm();
    const { base, sessionId } = await setup('lmstudio', llm.url);
    addHistory(sessionId, 4);

    const res = await btw(base, sessionId, 'what was question 2 about?');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answer: 'Side answer.', via: 'transcript' });

    const body = llm.bodies.at(-1)!;
    expect(body.tools).toBeUndefined();
    const messages = body.messages as Array<{ role: string; content: string }>;
    const user = messages.find((m) => m.role === 'user')!.content;
    expect(user).toContain('User: question 2');
    expect(user).toContain('what was question 2 about?');
    expect(daemon!.db.listMessages(sessionId, true)).toHaveLength(4);
  });

  it('built-in engine busy with a turn: says so instead of queueing', async () => {
    const { base, sessionId } = await setup('lmstudio');
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'native' }) });
    const runs = (daemon!.sessions as unknown as { activeRuns: Map<string, unknown> }).activeRuns;
    runs.set(sessionId, { turnId: 'busy', controller: new AbortController() });
    try {
      const res = await btw(base, sessionId, 'quick one?');
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('busy');
    } finally {
      runs.delete(sessionId);
    }
  });

  it('Claude Code: answers through a one-off CLI call and leaves the chat untouched', async () => {
    const { base, sessionId, work } = await setup('claude-code');
    daemon!.db.updateSession(sessionId, { claudeSessionId: 'cs-1' });
    addHistory(sessionId, 2);
    const script = path.join(work, 'fake-claude.mjs');
    await fs.writeFile(
      script,
      `process.stdout.write(JSON.stringify({ type: 'result', result: 'forked answer', is_error: false }) + '\\n');`
    );
    daemon!.sessions.sideQuestionTestHooks = { binaryOverride: process.execPath, argsOverride: [script] };

    const res = await btw(base, sessionId, 'side?');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answer: 'forked answer', via: 'fork' });
    expect(daemon!.db.listMessages(sessionId, true)).toHaveLength(2);
    expect(daemon!.db.getSession(sessionId)?.claudeSessionId).toBe('cs-1');
  });

  it('rejects an empty question', async () => {
    const { base, sessionId } = await setup('lmstudio');
    expect((await btw(base, sessionId, '  ')).status).toBe(400);
  });
});

describe('/compact', () => {
  it('folds older local-model messages into the summary now', async () => {
    const { base, sessionId } = await setup('lmstudio');
    addHistory(sessionId, 12);

    const res = await fetch(`${base}/api/sessions/${sessionId}/compact`, { method: 'POST' });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { droppedCount: number; summary: string };
    expect(out.droppedCount).toBe(6);
    expect(out.summary).toContain('User: question 0');
    expect(daemon!.db.listMessages(sessionId, false)).toHaveLength(6);
    expect(daemon!.db.getSession(sessionId)?.compactedSummary).toBe(out.summary);
  });

  it('does nothing on a short chat and refuses CLI chats', async () => {
    const { base, sessionId } = await setup('lmstudio');
    addHistory(sessionId, 2);
    const short = (await (await fetch(`${base}/api/sessions/${sessionId}/compact`, { method: 'POST' })).json()) as {
      droppedCount: number;
    };
    expect(short.droppedCount).toBe(0);

    const { session } = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ workspaceId: daemon!.db.getSession(sessionId)!.workspaceId, backend: 'claude-code' }),
      })
    ).json()) as { session: { id: string } };
    expect((await fetch(`${base}/api/sessions/${session.id}/compact`, { method: 'POST' })).status).toBe(409);
  });
});

describe('/mcp in Claude Code chats: open a terminal running claude', () => {
  it('opens it in the chat folder (launcher stubbed)', async () => {
    const { base, sessionId } = await setup('claude-code');
    const calls: Array<{ command: string; cwd: string }> = [];
    daemon!.sessions.sideQuestionTestHooks = { terminalLauncher: (l, cwd) => calls.push({ command: l.command, cwd }) };

    const res = await fetch(`${base}/api/sessions/${sessionId}/cli-terminal`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { opened: boolean; cwd: string };
    expect(body.opened).toBe(true);
    expect(calls).toEqual([{ command: expect.any(String), cwd: body.cwd }]);
  });

  it('refuses local-model chats (their /mcp is AgenticDeck\'s own panel)', async () => {
    const { base, sessionId } = await setup('lmstudio');
    const calls: string[] = [];
    daemon!.sessions.sideQuestionTestHooks = { terminalLauncher: (l) => calls.push(l.command) };
    const refused = await fetch(`${base}/api/sessions/${sessionId}/cli-terminal`, { method: 'POST' });
    expect(refused.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('agent commands route', () => {
  it("returns the selected agent's project skills", async () => {
    const { base, work } = await setup('antigravity');
    await fs.mkdir(path.join(work, '.git'));
    await fs.mkdir(path.join(work, '.agents/skills/lc-route-test'), { recursive: true });
    await fs.writeFile(
      path.join(work, '.agents/skills/lc-route-test/SKILL.md'),
      '---\nname: lc-route-test\ndescription: Route test\n---\nDo it.\n'
    );
    const { workspaces } = (await (await fetch(`${base}/api/workspaces`)).json()) as { workspaces: { id: string; path: string }[] };
    const id = workspaces.find((w) => path.resolve(w.path) === path.resolve(work))!.id;
    const names = async (backend: string) => {
      const res = await fetch(`${base}/api/workspaces/${id}/agent-commands?backend=${backend}`);
      return ((await res.json()) as { commands: { name: string }[] }).commands.map((c) => c.name);
    };
    expect(await names('antigravity')).toContain('lc-route-test');
    expect(await names('claude-code')).not.toContain('lc-route-test');
    expect(await names('lmstudio')).toEqual([]);
    expect((await fetch(`${base}/api/workspaces/nope/agent-commands`)).status).toBe(404);
  });
});
