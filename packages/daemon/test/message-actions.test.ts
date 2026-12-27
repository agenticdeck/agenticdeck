import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StoredMessage } from '@local-code/core';
import { startDaemon, withCliHistory, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

const json = { 'Content-Type': 'application/json' };

async function setup(backend: string) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-msg-'));
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  const { workspace } = (await (
    await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: tmp }) })
  ).json()) as { workspace: { id: string } };
  const { session } = (await (
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ workspaceId: workspace.id, backend }),
    })
  ).json()) as { session: { id: string } };

  let t = 1000;
  const add = (id: string, turnId: string, role: StoredMessage['role'], content: string, extra: Partial<StoredMessage> = {}) =>
    daemon!.db.insertMessage({ id, sessionId: session.id, turnId, role, content, createdAt: t++, ...extra });

  return { tmp, base, sessionId: session.id, add };
}

describe('message actions (copy / edit / retry / delete)', () => {
  it('deleting a reply keeps the prompt; deleting a prompt removes its whole turn; CLI session is detached', async () => {
    const { base, sessionId, add } = await setup('antigravity');
    daemon!.db.updateSession(sessionId, { antigravityConversationId: 'conv-1' });
    add('u1', 't1', 'user', 'first');
    add('a1', 't1', 'assistant', 'reply one');
    add('u2', 't2', 'user', 'second');
    add('a2a', 't2', 'assistant', 'calling a tool');
    add('tool2', 't2', 'tool', 'tool output', { toolCallId: 'c1' });
    add('a2b', 't2', 'assistant', 'reply two');

    const del = await fetch(`${base}/api/sessions/${sessionId}/messages/a2b`, { method: 'DELETE' });
    expect(await del.json()).toEqual({ deleted: 3 });
    expect(daemon!.db.listMessages(sessionId).map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
    expect(daemon!.db.getSession(sessionId)?.antigravityConversationId ?? null).toBeNull();

    await fetch(`${base}/api/sessions/${sessionId}/messages/u1`, { method: 'DELETE' });
    expect(daemon!.db.listMessages(sessionId).map((m) => m.id)).toEqual(['u2']);

    expect((await fetch(`${base}/api/sessions/${sessionId}/messages/nope`, { method: 'DELETE' })).status).toBe(409);
  });

  it('retry re-sends the original prompt (with attachments) and edit sends the new text, truncating later history', async () => {
    const { tmp, base, sessionId, add } = await setup('lmstudio');
    const imgPath = path.join(tmp, 'pic.png');
    await fs.writeFile(imgPath, Buffer.from('fake-png'));
    add('u1', 't1', 'user', 'first');
    add('a1', 't1', 'assistant', 'reply one');
    add('u2', 't2', 'user', 'describe this', {
      attachments: [{ id: 'att1', name: 'pic.png', mimeType: 'image/png', size: 8, kind: 'image', savedPath: imgPath }],
    });
    add('a2', 't2', 'assistant', 'it is a picture');
    add('u3', 't3', 'user', 'later');

    const calls: Array<{ prompt: string; attachments: unknown[] }> = [];
    daemon!.sessions.startTurn = (async (_sid: string, prompt: string, _m?: string, attachments: unknown[] = []) => {
      calls.push({ prompt, attachments });
      return { turnId: 'tX', userMessage: {} as StoredMessage };
    }) as typeof daemon.sessions.startTurn;

    const retry = await fetch(`${base}/api/sessions/${sessionId}/messages/a2/rerun`, { method: 'POST', headers: json, body: '{}' });
    expect(retry.status).toBe(202);
    expect(calls[0].prompt).toBe('describe this');
    expect(calls[0].attachments).toEqual([
      expect.objectContaining({ name: 'pic.png', kind: 'image', data: Buffer.from('fake-png').toString('base64') }),
    ]);
    expect(daemon!.db.listMessages(sessionId).map((m) => m.id)).toEqual(['u1', 'a1']);

    const edit = await fetch(`${base}/api/sessions/${sessionId}/messages/u1/rerun`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ prompt: 'first, but better' }),
    });
    expect(edit.status).toBe(202);
    expect(calls[1].prompt).toBe('first, but better');
    expect(daemon!.db.listMessages(sessionId)).toEqual([]);
  });

  it('replays the transcript to a CLI only when its native session was dropped', () => {
    const history = [
      { role: 'user', content: 'make a cube' },
      { role: 'tool', content: 'ignored' },
      { role: 'assistant', content: 'done' },
    ] as StoredMessage[];
    expect(withCliHistory(history, 'cli-id', 'next')).toBe('next');
    const replay = withCliHistory(history, null, 'next');
    expect(replay).toContain('User: make a cube\n\nAssistant: done');
    expect(replay).not.toContain('ignored');
    expect(replay.endsWith('next')).toBe(true);
    expect(withCliHistory([], null, 'hi')).toBe('hi');
  });
});
