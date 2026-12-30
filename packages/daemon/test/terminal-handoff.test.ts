import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionBackend, TerminalHandoff, TerminalLaunch } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

vi.mock('@local-code/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@local-code/core')>();
  // A turn that stays running until it is stopped
  const hang = (o: { signal?: AbortSignal; abortSignal?: AbortSignal }) =>
    new Promise<void>((resolve) => (o.signal ?? o.abortSignal)?.addEventListener('abort', () => resolve()));
  return { ...core, runClaudeCodeTurn: hang, runAntigravityTurn: hang, runCodexTurn: hang, runCodexAppServerTurn: hang };
});

const json = { 'Content-Type': 'application/json' };
const ID = '0f224dd7-fd61-4977-9c85-8acabbb4768f';
let daemon: RunningDaemon | null = null;
const tmpDirs: string[] = [];
const prevHome = process.env.LOCAL_CODE_HOME;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function tmpDir(prefix: string) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

async function setup(backend: SessionBackend, savedId?: string) {
  process.env.LOCAL_CODE_HOME = await tmpDir('lc-term-home-');
  const work = await tmpDir('lc-term-work-');
  const history = await tmpDir('lc-term-history-');
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  const post = (url: string, body?: unknown) =>
    fetch(`${base}${url}`, { method: 'POST', headers: json, body: body ? JSON.stringify(body) : undefined });
  const { workspace } = (await (await post('/api/workspaces', { path: work })).json()) as { workspace: { id: string } };
  const { session } = (await (await post('/api/sessions', { workspaceId: workspace.id, backend })).json()) as {
    session: { id: string };
  };
  const id = session.id;
  if (savedId) {
    daemon.db.updateSession(id, {
      ...(backend === 'claude-code' ? { claudeSessionId: savedId } : {}),
      ...(backend === 'antigravity' ? { antigravityConversationId: savedId } : {}),
      ...(backend === 'codex' ? { codexThreadId: savedId } : {}),
    });
  }
  const launches: TerminalLaunch[] = [];
  daemon.sessions.sideQuestionTestHooks = {
    terminalLauncher: (launch) => launches.push(launch),
    historyHomes: { claudeDir: history, codexHome: history, geminiDir: history },
  };
  const open = () => post(`/api/sessions/${id}/cli-terminal`, { continue: true });
  const back = () => post(`/api/sessions/${id}/cli-terminal/return`);
  const detail = async () =>
    (await (await fetch(`${base}/api/sessions/${id}/messages`)).json()) as {
      terminalHandoff: TerminalHandoff | null;
      messages: Array<{ id: string; role: string; content: string; turnId: string }>;
    };
  return { base, id, post, open, back, detail, launches, history };
}

async function claudeHistory(history: string, sessionId: string, turns: Array<['user' | 'assistant', string]>) {
  const file = path.join(history, 'projects', 'p', `${sessionId}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  for (const [type, text] of turns) {
    await fs.appendFile(file, JSON.stringify({ type, message: { content: [{ type: 'text', text }] } }) + '\n');
  }
}

describe('Continue in terminal', () => {
  it('resumes the saved conversation, blocks the app meanwhile and imports on return', async () => {
    const t = await setup('claude-code', ID);
    daemon!.db.insertMessage({ id: 'h1', sessionId: t.id, turnId: 't1', role: 'user', content: 'earlier', createdAt: 1 });
    await claudeHistory(t.history, ID, [['user', 'earlier']]);

    const res = await t.open();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { handoff: TerminalHandoff }).handoff).toMatchObject({ resumed: true, canImport: true });
    expect(t.launches[0]!.args.join(' ')).toContain(ID);
    expect((await t.detail()).terminalHandoff?.conversationId).toBe(ID);

    const send = await t.post(`/api/sessions/${t.id}/turns`, { prompt: 'from the app' });
    expect(send.status).toBe(409);
    expect(((await send.json()) as { error: string }).error).toMatch(/continued in a terminal/);
    expect((await t.post(`/api/sessions/${t.id}/messages/h1/rerun`, {})).status).toBe(409);
    expect((await fetch(`${t.base}/api/sessions/${t.id}/messages/h1`, { method: 'DELETE' })).status).toBe(409);
    expect((await t.open()).status).toBe(409);
    expect((await t.detail()).messages).toHaveLength(1);

    await claudeHistory(t.history, ID, [
      ['user', 'typed in the terminal'],
      ['assistant', 'first part'],
      ['assistant', 'second part'],
    ]);
    const returned = (await (await t.back()).json()) as { imported: number; note: string };
    expect(returned).toEqual({ imported: 2, note: 'Imported 2 messages from the terminal.' });
    const after = await t.detail();
    expect(after.terminalHandoff).toBeNull();
    expect(after.messages.map((m) => m.content)).toEqual(['earlier', 'typed in the terminal', 'first part\n\nsecond part']);
    expect(after.messages[1]!.turnId).toBe(after.messages[2]!.turnId);
    expect(daemon!.db.getSession(t.id)!.claudeSessionId).toBe(ID);
    expect((await t.back()).status).toBe(409);
  });

  it('without a saved id: starts a new conversation, says so, and keeps it for an empty chat', async () => {
    const t = await setup('claude-code');
    const { handoff } = (await (await t.open()).json()) as { handoff: TerminalHandoff };
    expect(handoff).toMatchObject({ resumed: false, canImport: true });
    expect(t.launches[0]!.args.join(' ')).toContain('--session-id');
    await claudeHistory(t.history, handoff.conversationId!, [['user', 'hello'], ['assistant', 'hi']]);
    expect(((await (await t.back()).json()) as { imported: number }).imported).toBe(2);
    expect(daemon!.db.getSession(t.id)!.claudeSessionId).toBe(handoff.conversationId);
    expect(daemon!.db.getSession(t.id)!.title).toBe('hello');
  });

  it('a new conversation that was never used imports nothing and saves no id', async () => {
    const t = await setup('claude-code');
    await t.open();
    expect(await (await t.back()).json()).toEqual({ imported: 0, note: 'No new terminal messages to import.' });
    expect(daemon!.db.getSession(t.id)!.claudeSessionId).toBeFalsy();
  });

  it.each(['antigravity', 'codex'] as const)('%s without an id: says messages will not be imported', async (backend) => {
    const t = await setup(backend);
    const { handoff } = (await (await t.open()).json()) as { handoff: TerminalHandoff };
    expect(handoff).toMatchObject({ resumed: false, canImport: false, conversationId: null });
    expect(((await (await t.back()).json()) as { note: string }).note).toMatch(/weren't imported/);
  });

  it('an unreadable history is reported, not guessed', async () => {
    const t = await setup('codex', ID);
    const { handoff } = (await (await t.open()).json()) as { handoff: TerminalHandoff };
    expect(handoff).toMatchObject({ resumed: true, canImport: false });
    expect(((await (await t.back()).json()) as { note: string }).note).toMatch(/weren't imported/);
  });

  it('refuses while a turn is running, and works once it is stopped', async () => {
    const t = await setup('claude-code', ID);
    expect((await t.post(`/api/sessions/${t.id}/turns`, { prompt: 'go' })).status).toBe(202);
    const refused = await t.open();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/Stop the running turn/);
    expect(t.launches).toHaveLength(0);

    daemon!.sessions.abortTurn(t.id);
    await vi.waitFor(() => expect(daemon!.sessions.isRunning(t.id)).toBe(false));
    expect((await t.open()).status).toBe(200);
  });

  it('a missing binary or an unsafe id opens nothing and leaves the chat free', async () => {
    const t = await setup('antigravity', ID);
    daemon!.sessions.sideQuestionTestHooks.findAgentBinary = () => null;
    const res = await t.open();
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe('`agy` was not found in PATH.');
    expect((await t.detail()).terminalHandoff).toBeNull();

    daemon!.db.updateSession(t.id, { antigravityConversationId: 'x" & calc' });
    expect((await t.open()).status).toBe(400);
    expect(t.launches).toHaveLength(0);
  });

  it('refuses local-model chats', async () => {
    const t = await setup('lmstudio');
    expect((await t.open()).status).toBe(400);
  });
});
