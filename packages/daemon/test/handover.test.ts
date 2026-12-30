import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startDaemon, withCliHistory, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const json = { 'Content-Type': 'application/json' };

async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-handover-'));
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
  return { origin, work };
}

/** Mock LM Studio; `reply(n, body)` handles the n-th chat request. */
async function startMockLlm(reply: (n: number, body: any, res: http.ServerResponse) => void): Promise<string> {
  let n = 0;
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => reply(n++, raw ? JSON.parse(raw) : null, res));
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`;
}

function sse(res: http.ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

function waitForEvent(base: string, match: (e: any) => boolean): Promise<any> {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  return new Promise((resolve) => {
    ws.on('message', (raw) => {
      const e = JSON.parse(raw.toString());
      if (match(e)) {
        ws.close();
        resolve(e);
      }
    });
  });
}

async function setup(work: string, llmUrl: string) {
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });
  const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })).json()) as { workspace: { id: string } };
  daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  const { session } = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id, approvalMode: 'auto-all' }) })).json()) as { session: { id: string } };
  return { base, workspaceId: workspace.id, sessionId: session.id };
}

describe('Agent handover', () => {
  it('withCliHistory puts the handover note before the prompt, with or without a native session', () => {
    expect(withCliHistory([], 'abc', 'go on', 'NOTE')).toBe('NOTE\n\ngo on');
    const replay = withCliHistory(
      [{ id: 'm1', sessionId: 's', turnId: 't', role: 'user', content: 'build it', createdAt: 1 }],
      null,
      'go on',
      'NOTE'
    );
    expect(replay).toContain('<conversation>\nUser: build it\n</conversation>');
    expect(replay.endsWith('NOTE\n\ngo on')).toBe(true);
  });

  it('withCliHistory adds the command note only when something comes before the command', () => {
    const history = [{ id: 'm1', sessionId: 's', turnId: 't', role: 'user' as const, content: 'hi', createdAt: 1 }];
    expect(withCliHistory(history, 'abc', '/deploy a', '', 'CMD')).toBe('/deploy a');
    expect(withCliHistory([], null, '/deploy a', '', 'CMD')).toBe('/deploy a');
    expect(withCliHistory([], 'abc', '/deploy a', 'NOTE', 'CMD')).toBe('NOTE\n\nCMD\n\n/deploy a');
    expect(withCliHistory(history, null, '/deploy a', '', 'CMD').endsWith('</conversation>\n\nCMD\n\n/deploy a')).toBe(true);
    expect(withCliHistory(history, null, '/deploy a', 'NOTE', 'CMD').endsWith('NOTE\n\nCMD\n\n/deploy a')).toBe(true);
  });

  it('a local model taking over a chat gets the previous agent and the uncommitted git state', async () => {
    const { work } = await makeRepo();
    const seen: any[] = [];
    const llmUrl = await startMockLlm((_n, body, res) => {
      seen.push(body);
      sse(res, [{ choices: [{ delta: { content: 'Picking it up.' }, finish_reason: 'stop' }] }]);
    });
    const { base, sessionId } = await setup(work, llmUrl);

    // Earlier turns in this chat were Claude Code's, and it left a file half done
    daemon!.db.insertMessage({ id: 'u0', sessionId, turnId: 't0', role: 'user', content: 'add a half feature', createdAt: 1 });
    daemon!.db.insertMessage({ id: 'a0', sessionId, turnId: 't0', role: 'assistant', content: 'Working on it…', createdAt: 2 });
    daemon!.db.setMeta(`lastTurnBackend:${sessionId}`, 'claude-code');
    await fs.writeFile(path.join(work, 'half.js'), 'export const half =\n');

    const done = waitForEvent(base, (e) => e.type === 'turn_complete' && e.sessionId === sessionId);
    await fetch(`${base}/api/sessions/${sessionId}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'please continue' }) });
    await done;

    const userMsgs = seen[0].messages.filter((m: any) => m.role === 'user');
    const last = String(userMsgs[userMsgs.length - 1].content);
    expect(last).toContain('[Handover]');
    expect(last).toContain('Claude Code');
    expect(last).toContain('half.js');
    expect(last.endsWith('please continue')).toBe(true);

    // The stored message is what the user typed
    const { messages } = (await (await fetch(`${base}/api/sessions/${sessionId}/messages`)).json()) as { messages: Array<{ role: string; content: string }> };
    expect(messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['add a half feature', 'please continue']);

    // Same agent again: no handover note
    const done2 = waitForEvent(base, (e) => e.type === 'turn_complete' && e.sessionId === sessionId);
    await fetch(`${base}/api/sessions/${sessionId}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'and again' }) });
    await done2;
    const userMsgs2 = seen[seen.length - 1].messages.filter((m: any) => m.role === 'user');
    expect(String(userMsgs2[userMsgs2.length - 1].content)).toBe('and again');
  });

  it('does not auto-push the changes of a turn that ended in an error', async () => {
    const { origin, work } = await makeRepo();
    const llmUrl = await startMockLlm((n, _body, res) => {
      if (n === 0) {
        sse(res, [{
          choices: [{
            delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'partial.js', content: 'export const p = 1;\n' }) } }] },
            finish_reason: 'tool_calls',
          }],
        }]);
        return;
      }
      // Then the model "runs out of quota"
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'usage limit reached' } }));
    });
    const { base, workspaceId, sessionId } = await setup(work, llmUrl);
    await fetch(`${base}/api/workspaces/${workspaceId}/git-sync`, { method: 'PUT', headers: json, body: JSON.stringify({ autoPush: true, workBranch: 'work', writeRules: true }) });
    const workBefore = git(origin, 'rev-parse', 'work');

    const sync = waitForEvent(base, (e) => e.type === 'git_sync' && e.phase === 'push' && e.sessionId === sessionId);
    await fetch(`${base}/api/sessions/${sessionId}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'add partial' }) });
    const evt = await sync;

    expect(evt.status).toBe('skipped');
    expect(await fs.readFile(path.join(work, 'partial.js'), 'utf8')).toBe('export const p = 1;\n'); // kept on disk
    expect(git(origin, 'rev-parse', 'work')).toBe(workBefore); // nothing pushed
    expect(git(work, 'status', '--porcelain')).toContain('partial.js'); // left uncommitted
  }, 60_000);
});
