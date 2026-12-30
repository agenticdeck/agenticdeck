import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CredentialStore, GitBranchChatSyncTarget, type ChatSyncFile, type ChatSyncTarget } from '@local-code/core';
import { buildSyncRecap, startDaemon, type RunningDaemon } from '@local-code/daemon';

const json = { 'Content-Type': 'application/json' };
const REMOTE = 'https://github.com/test/app.git';
const daemons: RunningDaemon[] = [];
const tmpDirs: string[] = [];
let mockLlm: http.Server | null = null;

beforeAll(async () => {
  // Never touch the real data folder
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-chat-sync-home-'));
  tmpDirs.push(home);
  process.env.LOCAL_CODE_HOME = home;
});

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close();
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  for (const d of tmpDirs.splice(1)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();

interface Machine {
  d: RunningDaemon;
  base: string;
  work: string;
  workspaceId: string;
}

/** A bare repo as "GitHub" (origin URL is a github.com one, rewritten to the local path). */
async function makeWorld() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-chat-sync-'));
  tmpDirs.push(root);
  const origin = path.join(root, 'origin.git').replace(/\\/g, '/');
  git(root, 'init', '--bare', '-b', 'main', origin);
  const seed = path.join(root, 'seed');
  git(root, 'clone', origin, seed);
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(seed, 'config', k, v);
  await fs.writeFile(path.join(seed, 'README.md'), '# app\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'init');
  git(seed, 'push', '-u', 'origin', 'main');

  async function machine(name: string, passphrase = 'correct horse battery'): Promise<Machine> {
    const work = path.join(root, `work-${name}`);
    git(root, 'clone', origin, work);
    for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
    git(work, 'remote', 'set-url', 'origin', REMOTE);
    git(work, 'config', `url.${origin}.insteadOf`, REMOTE);
    const d = await startDaemon({
      port: 0,
      dbPath: path.join(root, `${name}.db`),
      credentials: new CredentialStore(path.join(root, `cred-${name}`)),
    });
    daemons.push(d);
    d.sessions.chatSync.cipherLogN = 10;
    const base = d.url;
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ chatSyncMachineName: name }) });
    await fetch(`${base}/api/chat-sync/passphrase`, { method: 'PUT', headers: json, body: JSON.stringify({ passphrase }) });
    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })
    ).json()) as { workspace: { id: string } };
    d.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
    return { d, base, work, workspaceId: workspace.id };
  }
  return { root, origin, machine };
}

let msgN = 0;
function addChat(m: Machine, title: string, texts: string[], backend: 'claude-code' | 'lmstudio' = 'claude-code') {
  const s = m.d.db.createSession({ workspaceId: m.workspaceId, title, backend, claudeSessionId: 'claude-local-123' });
  texts.forEach((t, i) => addMessage(m, s.id, i % 2 === 0 ? 'user' : 'assistant', t));
  return s.id;
}
function addMessage(m: Machine, sessionId: string, role: 'user' | 'assistant', content: string) {
  msgN++;
  m.d.db.insertMessage({ id: `msg_t${msgN}_${Math.random().toString(36).slice(2, 8)}`, sessionId, turnId: `turn_${msgN}`, role, content, createdAt: Date.now() + msgN });
}

async function sync(m: Machine): Promise<any> {
  const res = await fetch(`${m.base}/api/workspaces/${m.workspaceId}/chat-sync`, { method: 'POST' });
  const body = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(body));
  return body;
}
async function status(m: Machine): Promise<string> {
  return ((await (await fetch(`${m.base}/api/workspaces/${m.workspaceId}/chat-sync/status`)).json()) as { status: string }).status;
}
const counts = (r: any) => ({ uploaded: r.uploaded, imported: r.imported, updated: r.updated, keptBoth: r.keptBoth, deleted: r.deleted, skipped: r.skipped });
const zero = { uploaded: 0, imported: 0, updated: 0, keptBoth: 0, deleted: 0, skipped: 0 };

describe('Chat sync (localcode-chats branch)', () => {
  it('uploads, imports on another machine, then both are in sync; working tree untouched', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck');
    const id = addChat(a, 'Build login', ['add a login page with a secret-word', 'Done: login page added.']);

    // Uncommitted + staged work on A must survive the sync exactly
    await fs.writeFile(path.join(a.work, 'wip.txt'), 'half done\n');
    await fs.writeFile(path.join(a.work, 'staged.txt'), 'staged\n');
    git(a.work, 'add', 'staged.txt');
    const before = { status: git(a.work, 'status', '--porcelain'), head: git(a.work, 'rev-parse', 'HEAD'), branch: git(a.work, 'branch', '--show-current') };
    const originMain = git(w.origin, 'rev-parse', 'main');

    expect(await status(a)).toBe('never-synced');
    const r1 = await sync(a);
    expect(counts(r1)).toEqual({ ...zero, uploaded: 1 });
    expect(r1.repoKey).toBe('test/app');

    expect({ status: git(a.work, 'status', '--porcelain'), head: git(a.work, 'rev-parse', 'HEAD'), branch: git(a.work, 'branch', '--show-current') }).toEqual(before);
    expect(git(a.work, 'branch', '--list')).not.toContain('localcode-chats');
    expect(git(w.origin, 'rev-parse', 'main')).toBe(originMain);
    const tree = git(w.origin, 'ls-tree', '-r', '--name-only', 'localcode-chats');
    expect(tree.split('\n').sort()).toEqual([`chats/${id}.lcchat`, 'manifest.json']);
    // Encrypted: the chat text is not readable in the repo
    const blob = execFileSync('git', ['cat-file', 'blob', `localcode-chats:chats/${id}.lcchat`], { cwd: w.origin, windowsHide: true });
    expect(blob.toString('latin1')).not.toContain('secret-word');
    expect(blob.subarray(0, 4).toString()).toBe('LCS1');

    expect(await status(b)).toBe('never-synced');
    const r2 = await sync(b);
    expect(counts(r2)).toEqual({ ...zero, imported: 1 });
    const imported = b.d.db.getSession(id)!;
    expect(imported.title).toBe('Build login');
    expect(imported.originMachine).toBe('PC');
    expect(imported.claudeSessionId).toBeNull();
    expect(imported.antigravityConversationId).toBeNull();
    expect(b.d.db.listMessages(id).map((m) => m.content)).toEqual(['add a login page with a secret-word', 'Done: login page added.']);

    // Round trip is stable: nothing to do on either side
    expect(counts(await sync(a))).toEqual(zero);
    expect(counts(await sync(b))).toEqual(zero);
    expect(await status(a)).toBe('in-sync');
    expect(await status(b)).toBe('in-sync');

    addMessage(a, id, 'user', 'one more thing');
    expect(await status(a)).toBe('local-changes');
    expect(counts(await sync(a))).toEqual({ ...zero, uploaded: 1 });
    expect(counts(await sync(b))).toEqual({ ...zero, updated: 1 });
    expect(b.d.db.listMessages(id).map((m) => m.content).at(-1)).toBe('one more thing');
  });

  it('both changed: keeps both, the other copy gets "(from <machine>)"', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck');
    const id = addChat(a, 'Shared chat', ['start', 'ok']);
    await sync(a);
    await sync(b);
    addMessage(a, id, 'user', 'edit on PC');
    addMessage(b, id, 'user', 'edit on Deck');
    expect(counts(await sync(a))).toEqual({ ...zero, uploaded: 1 });
    const rb = await sync(b);
    expect(counts(rb)).toEqual({ ...zero, keptBoth: 1 });
    const bChats = b.d.db.listSessions(b.workspaceId);
    expect(bChats).toHaveLength(2);
    const copy = bChats.find((s) => s.id !== id)!;
    expect(copy.title).toBe('Shared chat (from PC)');
    expect(b.d.db.listMessages(copy.id).map((m) => m.content).at(-1)).toBe('edit on PC');
    expect(b.d.db.listMessages(id).map((m) => m.content).at(-1)).toBe('edit on Deck');
    // A gets B's version under the original id and the copy as a new chat
    const ra = await sync(a);
    expect(counts(ra)).toEqual({ ...zero, imported: 1, updated: 1 });
    expect(a.d.db.listMessages(id).map((m) => m.content).at(-1)).toBe('edit on Deck');
    expect(counts(await sync(b))).toEqual(zero);
  });

  it('a deletion reaches the other machine and leaves a tombstone', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck');
    const id = addChat(a, 'To delete', ['x', 'y']);
    await sync(a);
    await sync(b);
    expect((await fetch(`${a.base}/api/sessions/${id}`, { method: 'DELETE' })).ok).toBe(true);
    expect(await status(a)).toBe('local-changes');
    expect(counts(await sync(a))).toEqual({ ...zero, deleted: 1 });
    const manifest = JSON.parse(git(w.origin, 'show', 'localcode-chats:manifest.json'));
    expect(manifest.deleted[id]).toBeTypeOf('number');
    expect(manifest.chats[id]).toBeUndefined();
    expect(counts(await sync(b))).toEqual({ ...zero, deleted: 1 });
    expect(b.d.db.getSession(id)).toBeNull();
    expect(counts(await sync(a))).toEqual(zero);
  });

  it('skips running chats', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const id = addChat(a, 'Busy', ['x']);
    const orig = a.d.sessions.isRunning.bind(a.d.sessions);
    a.d.sessions.isRunning = (sid: string) => sid === id || orig(sid);
    expect(counts(await sync(a))).toEqual({ ...zero, skipped: 1 });
    a.d.sessions.isRunning = orig;
    expect(counts(await sync(a))).toEqual({ ...zero, uploaded: 1 });
  });

  it('retries when the push is rejected because another machine pushed first', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck');
    addChat(a, 'From PC', ['a']);
    addChat(b, 'From Deck', ['b']);
    let raced = false;
    a.d.sessions.chatSync.targetFactory = (cwd, token) => {
      const real = new GitBranchChatSyncTarget({ cwd, token });
      const target: ChatSyncTarget & { lastWriteSquashed?: boolean } = {
        kind: real.kind,
        read: () => real.read(),
        write: async (files: ChatSyncFile[], message: string) => {
          if (!raced) {
            raced = true;
            await b.d.sessions.chatSync.syncWorkspace(b.workspaceId); // B pushes between A's read and write
          }
          await real.write(files, message);
        },
      };
      return target;
    };
    const r = await sync(a);
    expect(r.attempts).toBe(2);
    expect(counts(r)).toEqual({ ...zero, uploaded: 1, imported: 1 });
    const manifest = JSON.parse(git(w.origin, 'show', 'localcode-chats:manifest.json'));
    expect(Object.keys(manifest.chats)).toHaveLength(2);
  });

  it('commits under a reserved-domain address, on top of commits made with the old one', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const id = addChat(a, 'Old copy', ['x']);
    await sync(a);
    // Rewrite the tip as an older app copy would have committed it
    const old = 'localcode@users.noreply.github.com';
    const oldTip = execFileSync('git', ['commit-tree', 'localcode-chats^{tree}', '-m', 'old copy'], {
      cwd: w.origin,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'AgenticDeck', GIT_AUTHOR_EMAIL: old, GIT_COMMITTER_NAME: 'AgenticDeck', GIT_COMMITTER_EMAIL: old },
      windowsHide: true,
    }).trim();
    git(w.origin, 'update-ref', 'refs/heads/localcode-chats', oldTip);

    addMessage(a, id, 'user', 'more');
    expect(counts(await sync(a))).toEqual({ ...zero, uploaded: 1 });
    expect(git(w.origin, 'log', '--format=%ae %ce', 'localcode-chats').split('\n')).toEqual([
      'chat-sync@agenticdeck.invalid chat-sync@agenticdeck.invalid',
      `${old} ${old}`,
    ]);
    const b = await w.machine('Deck');
    expect(counts(await sync(b))).toEqual({ ...zero, imported: 1 });
  });

  it('squashes the branch to one commit when it grows past the limit; main untouched', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    a.d.sessions.chatSync.targetFactory = (cwd, token) => new GitBranchChatSyncTarget({ cwd, token, squashLimit: 3 });
    const originMain = git(w.origin, 'rev-parse', 'main');
    const id = addChat(a, 'Growing', ['0']);
    const squashed: boolean[] = [];
    for (let i = 1; i <= 4; i++) {
      squashed.push((await sync(a)).squashed);
      addMessage(a, id, 'user', `more ${i}`);
    }
    expect(squashed).toEqual([false, false, false, true]);
    expect(git(w.origin, 'rev-list', '--count', 'localcode-chats')).toBe('1');
    expect(git(w.origin, 'rev-parse', 'main')).toBe(originMain);
    // Still readable and complete after the rewrite
    const b = await w.machine('Deck');
    expect(counts(await sync(b))).toEqual({ ...zero, imported: 1 });
  });

  it('rejects a wrong passphrase and reports groups without a GitHub remote', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck', 'another passphrase');
    addChat(a, 'Secret', ['x']);
    await sync(a);
    const res = await fetch(`${b.base}/api/workspaces/${b.workspaceId}/chat-sync`, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('wrong-passphrase');

    git(a.work, 'remote', 'set-url', 'origin', 'https://gitlab.com/x/y.git');
    expect(await status(a)).toBe('no-remote');
    const all = (await (await fetch(`${a.base}/api/chat-sync/all`, { method: 'POST' })).json()) as { results: unknown[] };
    expect(all.results).toHaveLength(0);
    git(a.work, 'remote', 'set-url', 'origin', REMOTE);
    await fetch(`${a.base}/api/chat-sync/passphrase`, { method: 'PUT', headers: json, body: JSON.stringify({ passphrase: '' }) });
    expect(await status(a)).toBe('no-passphrase');
  });

  it('the first turn after an import gets the short recap, model-only; full history is a per-chat switch', async () => {
    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck');
    const id = addChat(a, 'Recap me', ['Build the settings page', 'Started it.', 'add dark mode too', 'Dark mode added.']);
    a.d.db.updateSession(id, { plan: [{ id: 'p1', title: 'Settings page', status: 'completed' }, { id: 'p2', title: 'Tests', status: 'pending' }] });
    await sync(a);
    await sync(b);

    const s = b.d.db.getSession(id)!;
    const msgs = b.d.db.listMessages(id);
    const t1 = await b.d.sessions.chatSync.takeTurnNote(s, msgs, b.work, false);
    expect(t1.replayHistory).toBe(false);
    expect(t1.note).toContain('[Synced chat]');
    expect(t1.note).toContain('(PC)');
    expect(t1.note).toContain('Goal (first message): Build the settings page');
    expect(t1.note).toContain('Assistant: Dark mode added.');
    expect(t1.note).toContain('- [x] Settings page');
    expect(t1.note).toContain('- [ ] Tests');
    expect(t1.note).toContain('<workspace_state>');
    // Only once
    expect((await b.d.sessions.chatSync.takeTurnNote(s, msgs, b.work, false)).note).toBe('');

    // Full history switch: header + git state, and the CLI replays the transcript
    addMessage(a, id, 'user', 'next step');
    await sync(a);
    await sync(b);
    await fetch(`${b.base}/api/sessions/${id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ chatSyncFullHistory: true }) });
    const s2 = b.d.db.getSession(id)!;
    expect(s2.chatSyncFullHistory).toBe(true);
    const t2 = await b.d.sessions.chatSync.takeTurnNote(s2, b.d.db.listMessages(id), b.work, false);
    expect(t2.replayHistory).toBe(true);
    expect(t2.note).toContain('[Synced chat]');
    expect(t2.note).not.toContain('<recap>');
    // The per-machine switch doesn't make the chat look changed
    expect(counts(await sync(b))).toEqual(zero);
  });

  it('a local-model turn after an import sees the synced-chat note; the stored message stays as typed', async () => {
    const seen: any[] = [];
    mockLlm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
        return;
      }
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seen.push(raw ? JSON.parse(raw) : null);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
    const llmUrl = `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`;

    const w = await makeWorld();
    const a = await w.machine('PC');
    const b = await w.machine('Deck');
    const id = addChat(a, 'Local chat', ['hello there', 'hi'], 'lmstudio');
    await sync(a);
    await sync(b);
    await fetch(`${b.base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });

    const turn = async (prompt: string) => {
      const ws = new WebSocket(`${b.base.replace('http', 'ws')}/ws`);
      const done = new Promise<void>((resolve) =>
        ws.on('message', (raw) => {
          const e = JSON.parse(raw.toString());
          if (e.type === 'turn_complete' && e.sessionId === id) {
            ws.close();
            resolve();
          }
        })
      );
      await new Promise<void>((r) => ws.on('open', () => r()));
      ws.send(JSON.stringify({ type: 'subscribe', sessionId: id }));
      await fetch(`${b.base}/api/sessions/${id}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt }) });
      await done;
    };
    await turn('continue please');
    const lastUser = (body: any) => String(body.messages.filter((m: any) => m.role === 'user').at(-1).content);
    expect(lastUser(seen[0])).toContain('[Synced chat]');
    expect(lastUser(seen[0]).endsWith('continue please')).toBe(true);
    expect(b.d.db.listMessages(id).filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['hello there', 'continue please']);
    await turn('and again');
    expect(lastUser(seen.at(-1))).toBe('and again');
  });

  it('buildSyncRecap trims long messages and keeps the last 3 exchanges', () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      sessionId: 's',
      turnId: `t${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: i === 0 ? 'goal '.repeat(500) : `message ${i}`,
      createdAt: i,
    }));
    const note = buildSyncRecap({ from: 'PC', messages, plan: [], workspaceState: '' });
    expect(note).not.toContain('message 3');
    expect(note).toContain('User: message 4');
    expect(note).toContain('Assistant: message 9');
    expect(note.match(/Goal \(first message\): (.*)/)![1]!.length).toBeLessThanOrEqual(600);
  });
});
