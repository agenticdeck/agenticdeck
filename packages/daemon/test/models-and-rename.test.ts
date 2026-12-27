import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAntigravityInvocation,
  buildClaudeCodeInvocation,
  parseAntigravityModels,
} from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

describe('CLI model picker & chat rename', () => {
  it('passes --model to the Claude Code and Antigravity CLIs only when a model is chosen', () => {
    const claude = buildClaudeCodeInvocation({ prompt: 'hi', approvalMode: 'ask', model: 'opus', interactivePermissions: false });
    expect(claude.args.join(' ')).toContain('--model opus');
    const claudeDefault = buildClaudeCodeInvocation({ prompt: 'hi', approvalMode: 'ask', model: null, interactivePermissions: false });
    expect(claudeDefault.args).not.toContain('--model');

    const agy = buildAntigravityInvocation({ prompt: 'hi', approvalMode: 'ask', model: 'gemini-4-neon-high' });
    expect(agy.args.join(' ')).toContain('--model gemini-4-neon-high');
    expect(buildAntigravityInvocation({ prompt: 'hi', approvalMode: 'ask' }).args).not.toContain('--model');
  });

  it('parses `agy models` output', () => {
    const models = parseAntigravityModels(
      'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n\n'
    );
    expect(models).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    ]);
  });

  it('renames chats and stores per-backend CLI models via PATCH /api/sessions/:id', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-rename-'));
    // A fresh cached list in a temporary home: no network request, no real user data.
    const prevHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = tmp;
    await fs.mkdir(path.join(tmp, 'cache'));
    await fs.writeFile(path.join(tmp, 'cache', 'models-claude-code.json'), JSON.stringify({ at: Date.now(), models: [] }));
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };

    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: tmp }) })
    ).json()) as { workspace: { id: string } };
    const { session } = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ workspaceId: workspace.id, backend: 'claude-code' }),
      })
    ).json()) as { session: { id: string } };

    const patch = (body: unknown) =>
      fetch(`${base}/api/sessions/${session.id}`, { method: 'PATCH', headers: json, body: JSON.stringify(body) });

    const renamed = await patch({ title: '  Blender scene work  ', claudeModel: 'opus', antigravityModel: 'gemini-4-neon-high' });
    expect(renamed.status).toBe(200);
    const r = (await renamed.json()) as { session: { title: string; claudeModel: string; antigravityModel: string } };
    expect(r.session).toMatchObject({ title: 'Blender scene work', claudeModel: 'opus', antigravityModel: 'gemini-4-neon-high' });

    expect((await patch({ title: '   ' })).status).toBe(400);

    // Persisted, and clearing one model keeps the other
    await patch({ claudeModel: null });
    const reread = (await (await fetch(`${base}/api/sessions/${session.id}/messages`)).json()) as {
      session: { title: string; claudeModel: string | null; antigravityModel: string | null };
    };
    expect(reread.session).toMatchObject({ title: 'Blender scene work', claudeModel: null, antigravityModel: 'gemini-4-neon-high' });

    const models = (await (await fetch(`${base}/api/providers/claude-code/models`)).json()) as { models: Array<{ id: string }> };
    expect(models.models.map((m) => m.id)).toContain('opus');
  });

  it('removes a workspace group with its chats but keeps the folder on disk', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-rmws-'));
    await fs.writeFile(path.join(tmp, 'keep.txt'), 'still here');
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };
    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: tmp }) })
    ).json()) as { workspace: { id: string } };
    await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id }) });

    const res = (await (await fetch(`${base}/api/workspaces/${workspace.id}`, { method: 'DELETE' })).json()) as {
      deleted: boolean;
      removedChats: number;
    };
    expect(res).toEqual({ deleted: true, removedChats: 1 });
    const { workspaces } = (await (await fetch(`${base}/api/workspaces`)).json()) as { workspaces: unknown[] };
    expect(workspaces).toHaveLength(0);
    const { sessions } = (await (await fetch(`${base}/api/sessions`)).json()) as { sessions: unknown[] };
    expect(sessions).toHaveLength(0);
    expect(await fs.readFile(path.join(tmp, 'keep.txt'), 'utf8')).toBe('still here');
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('renames groups and keeps their manual order', async () => {
    const dirs = await Promise.all(['a', 'b', 'c'].map((n) => fs.mkdtemp(path.join(os.tmpdir(), `local-code-order-${n}-`))));
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const send = (method: string, url: string, body: unknown) =>
      fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    type Ws = { id: string; displayName: string | null; sortOrder: number };
    const open = async (dir: string) =>
      ((await (await send('POST', '/api/workspaces', { path: dir })).json()) as { workspace: Ws }).workspace.id;
    const list = async () =>
      ((await (await fetch(`${base}/api/workspaces`)).json()) as { workspaces: Ws[] }).workspaces.sort(
        (x, y) => x.sortOrder - y.sortOrder
      );
    const [a, b, c] = [await open(dirs[0]), await open(dirs[1]), await open(dirs[2])];
    expect((await list()).map((w) => w.id)).toEqual([c, b, a]); // new groups on top

    expect((await send('PUT', '/api/workspaces/order', { ids: [b, a, c] })).status).toBe(200);
    await open(dirs[2]); // reopening doesn't move it
    await send('POST', '/api/sessions', { workspaceId: c }); // neither does a new chat
    expect((await list()).map((w) => w.id)).toEqual([b, a, c]);
    expect((await send('PUT', '/api/workspaces/order', { ids: 'x' })).status).toBe(400);

    await send('PATCH', `/api/workspaces/${a}`, { displayName: '  My game  ' });
    expect((await list())[1].displayName).toBe('My game');
    await send('PATCH', `/api/workspaces/${a}`, { displayName: '' });
    expect((await list())[1].displayName).toBeNull();
    expect((await send('PATCH', '/api/workspaces/nope', { displayName: 'x' })).status).toBe(404);
    await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('keeps manual chat order fixed across updates and puts new chats on top', async () => {
    const [dirA, dirB] = await Promise.all([
      fs.mkdtemp(path.join(os.tmpdir(), 'local-code-chat-order-a-')),
      fs.mkdtemp(path.join(os.tmpdir(), 'local-code-chat-order-b-')),
    ]);
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const send = (method: string, url: string, body: unknown) =>
      fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    type Sess = { id: string; workspaceId: string; title: string; sortOrder: number; updatedAt: number };
    const openWs = async (dir: string) =>
      ((await (await send('POST', '/api/workspaces', { path: dir })).json()) as { workspace: { id: string } }).workspace.id;
    const createChat = async (workspaceId: string, title: string) =>
      ((await (await send('POST', '/api/sessions', { workspaceId, title })).json()) as { session: Sess }).session.id;
    const listByOrder = async (workspaceId: string) =>
      ((await (await fetch(`${base}/api/sessions?workspaceId=${workspaceId}`)).json()) as { sessions: Sess[] }).sessions.sort(
        (x, y) => x.sortOrder - y.sortOrder || y.updatedAt - x.updatedAt
      );

    const wsA = await openWs(dirA);
    const wsB = await openWs(dirB);
    const [a, b, c] = [await createChat(wsA, 'A'), await createChat(wsA, 'B'), await createChat(wsA, 'C')];
    const [x, y] = [await createChat(wsB, 'X'), await createChat(wsB, 'Y')];
    expect((await listByOrder(wsA)).map((s) => s.id)).toEqual([c, b, a]); // new chats on top
    expect((await listByOrder(wsB)).map((s) => s.id)).toEqual([y, x]);

    expect((await send('PUT', '/api/sessions/order', { ids: [b, a, c] })).status).toBe(200);
    // Updating a chat's title (bumping updatedAt) must not move it
    await send('PATCH', `/api/sessions/${c}`, { title: 'C updated' });
    expect((await listByOrder(wsA)).map((s) => s.id)).toEqual([b, a, c]);
    // Another workspace's order is untouched
    expect((await listByOrder(wsB)).map((s) => s.id)).toEqual([y, x]);

    // A new chat goes on top without disturbing the saved order below it
    const d = await createChat(wsA, 'D');
    expect((await listByOrder(wsA)).map((s) => s.id)).toEqual([d, b, a, c]);
    expect((await send('PUT', '/api/sessions/order', { ids: 'bad' })).status).toBe(400);

    await Promise.all([dirA, dirB].map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('opens the default local folder for new chats (idempotent)', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-home-'));
    const prevHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = home;
    try {
      daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
      const open = async () =>
        ((await (await fetch(`${daemon!.url}/api/workspaces/default`, { method: 'POST' })).json()) as {
          workspace: { id: string; name: string; path: string };
        }).workspace;
      const first = await open();
      const second = await open();
      expect(second.id).toBe(first.id);
      expect(first.name).toBe('Default folder');
      expect(path.resolve(first.path)).toBe(path.resolve(home, 'default-workspace'));
      expect((await fs.stat(first.path)).isDirectory()).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = prevHome;
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
