import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-home-'));
  tmpDirs.push(home);
  process.env.LOCAL_CODE_HOME = home;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Bare "GitHub" origin plus a clone already on `work`. */
async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-turnfiles-'));
  tmpDirs.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, work);
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
  await fs.writeFile(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  git(work, 'push', '-u', 'origin', 'main');
  git(work, 'checkout', '-b', 'work');
  git(work, 'push', '-u', 'origin', 'work');
  return { origin, work };
}

/**
 * Mock LM Studio. Each chat's prompt starts with a tag (`[A]`, `[B]`, `[W]`) naming its script:
 * the files it writes, one per step. Chat A then waits for `releaseA()` before finishing.
 */
async function startMockLlm(scripts: Record<string, string[]>) {
  let releaseA!: () => void;
  const aReleased = new Promise<void>((r) => (releaseA = r));
  let aAtGate!: () => void;
  const aWaiting = new Promise<void>((r) => (aAtGate = r));
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role: string; content?: unknown }> };
      const messages = parsed.messages ?? [];
      const tag = Object.keys(scripts).find((t) => JSON.stringify(messages).includes(`[${t}]`));
      const step = messages.filter((m) => m.role === 'tool').length;
      const files = tag ? scripts[tag] : [];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (step < files.length) {
        send({
          choices: [{
            delta: { tool_calls: [{ index: 0, id: `${tag}${step}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: files[step], content: `from ${tag}\n` }) } }] },
            finish_reason: 'tool_calls',
          }],
        });
      } else {
        if (tag === 'A') {
          aAtGate();
          await aReleased;
        }
        send({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] });
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`, releaseA, aWaiting };
}

type GitSync = Extract<AgentEvent, { type: 'git_sync' }>;
const json = { 'Content-Type': 'application/json' };

async function setup(llmUrl: string, work: string) {
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  const events: AgentEvent[] = [];
  daemon.sessions.subscribe((e) => events.push(e));
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });
  const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })).json()) as { workspace: { id: string } };
  daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  await fetch(`${base}/api/workspaces/${workspace.id}/git-sync`, {
    method: 'PUT', headers: json, body: JSON.stringify({ autoPush: true, workBranch: 'work', writeRules: false }),
  });
  const newChat = async (extra: Record<string, unknown> = {}) =>
    ((await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id, approvalMode: 'auto-all', ...extra }) })).json()) as {
      session: { id: string; worktreePath?: string; worktreeBranch?: string };
    }).session;
  const send = (sessionId: string, prompt: string) =>
    fetch(`${base}/api/sessions/${sessionId}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt }) });
  const pushOf = async (sessionId: string): Promise<GitSync> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const e = events.find((x): x is GitSync => x.type === 'git_sync' && x.phase === 'push' && x.sessionId === sessionId);
      if (e) return e;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`No git_sync push event for ${sessionId}`);
  };
  return { base, events, newChat, send, pushOf };
}

const filesAt = (origin: string, rev: string) => git(origin, 'ls-tree', '-r', '--name-only', rev).split('\n').sort();

describe('Turn file tracking + scoped auto-commits', () => {
  it('two overlapping turns commit only their own files; a shared file is held back and committed by the last turn', async () => {
    const { origin, work } = await makeRepo();
    const llm = await startMockLlm({ A: ['a.txt', 'shared.txt'], B: ['b.txt', 'shared.txt'] });
    const { events, newChat, send, pushOf } = await setup(llm.url, work);
    const chatA = await newChat();
    const chatB = await newChat();

    await send(chatA.id, '[A] write a');
    await llm.aWaiting; // A wrote a.txt and shared.txt and is still running
    // Changed by a command, not a tracked tool call
    await fs.writeFile(path.join(work, 'outside.txt'), 'outside\n');

    await send(chatB.id, '[B] write b');
    const pushB = await pushOf(chatB.id);
    expect(pushB).toMatchObject({ status: 'pushed', branch: 'work', heldBack: ['shared.txt'], leftUncommitted: ['outside.txt'] });
    expect(pushB.message).toContain('Held back shared.txt');
    expect(pushB.heldBackBy).toEqual([{ path: 'shared.txt', otherSessionId: chatA.id, otherTitle: expect.any(String) }]);
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'b.txt']);
    expect(git(work, 'status', '--porcelain', '--untracked-files=all')).toContain('a.txt');

    // Both chats were told about the overlap
    const conflicts = events.filter((e) => e.type === 'turn_file_conflict');
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map((c) => c.sessionId).sort()).toEqual([chatA.id, chatB.id].sort());
    expect(conflicts[0]).toMatchObject({ path: 'shared.txt' });

    // A finishes last and alone: commits the rest, including the shared and outside files
    llm.releaseA();
    const pushA = await pushOf(chatA.id);
    expect(pushA).toMatchObject({ status: 'pushed', branch: 'work' });
    expect(pushA.heldBack).toBeUndefined();
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'a.txt', 'b.txt', 'outside.txt', 'shared.txt']);
    expect(git(work, 'status', '--porcelain')).toBe('');
    expect(git(origin, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('a single turn still commits everything, and a worktree chat is not held back by a turn in the main checkout', async () => {
    const { origin, work } = await makeRepo();
    const llm = await startMockLlm({ A: ['a.txt'], W: ['w.txt', 'a.txt'] });
    const { events, newChat, send, pushOf } = await setup(llm.url, work);
    const chatA = await newChat();
    const chatW = await newChat({ isolatedWorktree: true, branchName: 'feat/iso' });
    expect(chatW.worktreePath).toBeTruthy();

    await send(chatA.id, '[A] write a');
    await llm.aWaiting;
    await fs.writeFile(path.join(work, 'outside.txt'), 'outside\n');

    // The worktree is its own folder: same file name, no overlap, everything committed on its branch
    await fs.writeFile(path.join(chatW.worktreePath!, 'scratch.txt'), 'by a command\n');
    await send(chatW.id, '[W] write w');
    const pushW = await pushOf(chatW.id);
    expect(pushW).toMatchObject({ status: 'pushed', branch: 'feat/iso' });
    expect(pushW.heldBack).toBeUndefined();
    expect(pushW.leftUncommitted).toBeUndefined();
    expect(filesAt(origin, 'feat/iso')).toEqual(['README.md', 'a.txt', 'scratch.txt', 'w.txt']);
    expect(events.some((e) => e.type === 'turn_file_conflict')).toBe(false);
    expect(filesAt(origin, 'work')).toEqual(['README.md']);

    // A alone in its folder: behaves as before (commits everything, including files changed outside tools)
    llm.releaseA();
    const pushA = await pushOf(chatA.id);
    expect(pushA).toMatchObject({ status: 'pushed', branch: 'work' });
    expect(pushA.heldBack).toBeUndefined();
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'a.txt', 'outside.txt']);
    expect(git(work, 'status', '--porcelain')).toBe('');
  });

  it('a Change review reject commits only the rejected file while another chat runs, and holds it back if that chat changed it too', async () => {
    const { origin, work } = await makeRepo();
    const llm = await startMockLlm({ R: ['r.txt', 'r2.txt'], A: ['a.txt', 'r2.txt'] });
    const { base, newChat, send, pushOf } = await setup(llm.url, work);
    const chatR = await newChat();
    await send(chatR.id, '[R] write r');
    expect(await pushOf(chatR.id)).toMatchObject({ status: 'pushed' });
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'r.txt', 'r2.txt']);

    const chatA = await newChat();
    await send(chatA.id, '[A] write a');
    await llm.aWaiting; // A wrote a.txt and r2.txt and is still running

    const { checkpoints } = (await (await fetch(`${base}/api/sessions/${chatR.id}/checkpoints`)).json()) as { checkpoints: Array<{ id: string }> };
    const reject = async (file: string) =>
      (await (await fetch(`${base}/api/sessions/${chatR.id}/checkpoints/${checkpoints[0].id}/review/reject`, {
        method: 'POST', headers: json, body: JSON.stringify({ path: file }),
      })).json()) as { gitSync: GitSync | null };

    const first = await reject('r.txt');
    expect(first.gitSync).toMatchObject({ status: 'pushed', branch: 'work' });
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'r2.txt']); // a.txt (A's, unfinished) not committed
    expect(git(origin, 'log', '-1', '--format=%s', 'work')).toBe('Reject r.txt from review');

    const second = await reject('r2.txt');
    expect(second.gitSync).toMatchObject({ status: 'skipped', heldBack: ['r2.txt'] });
    expect(second.gitSync?.heldBackBy).toEqual([{ path: 'r2.txt', otherSessionId: chatA.id, otherTitle: expect.any(String) }]);
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'r2.txt']);

    // A finishes alone and commits the rest: its a.txt and the held-back deletion of r2.txt
    llm.releaseA();
    expect(await pushOf(chatA.id)).toMatchObject({ status: 'pushed' });
    expect(git(work, 'status', '--porcelain')).toBe('');
    expect(filesAt(origin, 'work')).toEqual(['README.md', 'a.txt']);
  });
});
