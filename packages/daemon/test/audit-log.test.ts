import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditBundle, AuditEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { redactAuditValue, verifyAuditBundleSha256 } from '../src/runtime/audit-log.js';

// Split so the public export's leak check doesn't read the fake values as real secrets
const SECRET = `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`;
const API_KEY = `sk-${'abcdefghijklmnop1234'}`;
const BEARER = 'Bearer abc123DEF456ghi789';
const json = { 'Content-Type': 'application/json' };

let daemon: RunningDaemon | null = null;
let llm: http.Server | null = null;
let prevHome: string | undefined;
const tmpDirs: string[] = [];

async function tmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await tmp('local-code-home-');
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  llm?.closeAllConnections();
  await new Promise<void>((r) => (llm ? llm.close(() => r()) : r()));
  llm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repo on `work` with a bare origin, so Always push works. */
async function makeRepo(): Promise<string> {
  const root = await tmp('local-code-audit-');
  const work = path.join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', path.join(root, 'origin.git'), work);
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k!, v!);
  await fs.writeFile(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  git(work, 'push', '-u', 'origin', 'HEAD:main');
  return work;
}

/** Mock LM Studio: `[ok:<file>]` in the newest user message writes that file, then replies JOB DONE. */
async function startMockLlm(): Promise<string> {
  llm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const messages = (JSON.parse(body || '{}') as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [];
      const lastUserAt = messages.map((m) => m.role).lastIndexOf('user');
      const ok = /\[ok:([\w.]+)\]/.exec(JSON.stringify(messages[lastUserAt]?.content ?? ''));
      const wroteAlready = messages.slice(lastUserAt).some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const delta =
        ok && !wroteAlready
          ? { tool_calls: [{ index: 0, id: `w_${ok[1]}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: ok[1], content: 'x\n' }) } }] }
          : { content: 'Done.\n\nJOB DONE' };
      res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: ok && !wroteAlready ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => llm!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
}

async function waitFor<T>(read: () => T | Promise<T>, done: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function setup(options: { autoPush?: boolean } = {}) {
  const work = await makeRepo();
  const llmUrl = await startMockLlm();
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const base = daemon.url;
  const call = async <T>(method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, { method, headers: json, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: (await res.json()) as T };
  };
  await call('PUT', '/api/settings', { localProvider: 'lmstudio', lmStudioUrl: llmUrl });
  const { workspace } = (await call<{ workspace: { id: string } }>('POST', '/api/workspaces', { path: work })).data;
  daemon.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  if (options.autoPush) {
    const on = await call('PUT', `/api/workspaces/${workspace.id}/git-sync`, { autoPush: true, workBranch: 'work', writeRules: false });
    expect(on.status).toBe(200);
  }
  const newSession = async (approvalMode: string) =>
    (await call<{ session: { id: string } }>('POST', '/api/sessions', { workspaceId: workspace.id, approvalMode })).data.session.id;
  const settled: string[] = [];
  daemon.sessions.onTurnSettled((s) => settled.push(s.turnId));
  const turn = async (sessionId: string, prompt: string) => {
    const { turnId } = await daemon!.sessions.startTurn(sessionId, prompt);
    await waitFor(() => settled, (s) => s.includes(turnId));
    return turnId;
  };
  const events = async (query: string) =>
    (await call<{ events: AuditEvent[] }>('GET', `/api/audit/events?${query}`)).data.events.slice().reverse();
  return { base, work, workspaceId: workspace.id, newSession, turn, events, call };
}

const ofType = (events: AuditEvent[], type: AuditEvent['eventType']) => events.filter((e) => e.eventType === type);

describe('audit log', () => {
  it('redacts secret patterns and secret-named fields', () => {
    const out = JSON.stringify(
      redactAuditValue({ command: `curl -H "Authorization: ${BEARER}" ${SECRET} ${API_KEY}`, password: 'hunter2', inputTokens: 5 })
    );
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('abc123DEF456');
    expect(out).not.toContain(API_KEY);
    expect(out).not.toContain('hunter2');
    expect(out).toContain('"inputTokens":5');
  });

  it('records turns and tool calls append-only, without secrets', async () => {
    const h = await setup({ autoPush: true });
    const sessionId = await h.newSession('auto-all');
    const turnId = await h.turn(sessionId, `Write [ok:a.txt] using ${SECRET}`);

    const events = await h.events(`sessionId=${sessionId}`);
    expect(events.map((e) => e.eventType)).toEqual(['turn_start', 'tool_call', 'turn_end', 'git_commit']);
    expect(events.every((e) => e.turnId === turnId && e.chainId === null && e.workspaceId === h.workspaceId)).toBe(true);
    const [start, tool, end, commit] = events;
    expect(start!.details).toMatchObject({ agent: 'lmstudio', approvalMode: 'auto-all', workspaceTrusted: true, sandboxMode: 'off' });
    expect(start!.details.promptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(tool!.details).toMatchObject({ tool: 'write_file', paths: ['a.txt'], ruleOutcome: 'none' });
    expect(end!.details).toMatchObject({ outcome: 'completed' });
    expect(end!.details.tokenUsage).toMatchObject({ inputTokens: expect.any(Number) });
    expect(commit!.details).toMatchObject({ branch: 'work', commitSha: git(h.work, 'rev-parse', 'HEAD'), changedFiles: ['a.txt'] });
    expect(JSON.stringify(events)).not.toContain(SECRET);

    // A second turn only adds rows; the database refuses to rewrite or remove them
    await h.turn(sessionId, 'Just answer');
    const after = await h.events(`sessionId=${sessionId}`);
    expect(after.slice(0, events.length)).toEqual(events);
    expect(after.length).toBeGreaterThan(events.length);
    const raw = (daemon!.db as unknown as { db: { exec(sql: string): void } }).db;
    expect(() => raw.exec("UPDATE audit_events SET actor = 'x'")).toThrow(/append-only/);
    expect(() => raw.exec('DELETE FROM audit_events')).toThrow(/append-only/);

    // Deleting the chat keeps its history
    daemon!.db.deleteSession(sessionId);
    expect(await h.events(`sessionId=${sessionId}`)).toHaveLength(after.length);
  });

  it('records approval decisions', async () => {
    const h = await setup();
    const sessionId = await h.newSession('ask');
    const running = h.turn(sessionId, 'Write [ok:denied.txt]');
    const [request] = await waitFor(() => daemon!.sessions.getPendingApprovals(sessionId), (p) => p.length > 0);
    await h.call('POST', `/api/sessions/${sessionId}/approvals/${request!.approvalId}`, { approved: false });
    await running;

    const decisions = (await h.events(`sessionId=${sessionId}`)).filter((e) => e.details.phase === 'approval_decision');
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ actor: 'user', details: { tool: 'write_file', approved: false, paths: ['denied.txt'] } });
  });

  it('records chain verify gates and commits, and exports verifiable JSON and Markdown', async () => {
    const h = await setup({ autoPush: true });
    const sourceSessionId = await h.newSession('auto-all');
    const created = await h.call<{ chain: { id: string } }>('POST', '/api/job-chains', {
      sourceSessionId,
      verifyCommand: 'node -e "process.exit(0)"',
      // Independent jobs under Always push run in parallel worktrees and are merged back
      allowParallel: true,
      jobs: [
        { id: 'a', title: 'A', prompt: 'Write [ok:a.txt]', dependsOn: [] },
        { id: 'b', title: 'B', prompt: 'Write [ok:b.txt]', dependsOn: [] },
      ],
    });
    expect(created.status).toBe(201);
    const chainId = created.data.chain.id;
    await waitFor(() => h.events(`chainId=${chainId}`), (e) => ofType(e, 'chain_done').length > 0);

    const events = await h.events(`chainId=${chainId}`);
    expect(events.every((e) => e.chainId === chainId)).toBe(true);
    expect(ofType(events, 'turn_start')).toHaveLength(2);
    expect(ofType(events, 'turn_end')).toHaveLength(2);
    expect(ofType(events, 'verify_gate').map((e) => e.details.exitCode)).toEqual([0, 0]);
    const commits = ofType(events, 'git_commit');
    expect(commits.flatMap((e) => e.details.changedFiles as string[]).sort()).toEqual(['a.txt', 'b.txt']);
    expect(commits.every((e) => e.details.source === 'chain_merge')).toBe(true);

    const exported = await h.call<AuditBundle>('GET', `/api/audit/export?chainId=${chainId}&format=json`);
    expect(exported.status).toBe(200);
    const bundle = exported.data;
    expect(bundle.manifest).toMatchObject({ version: 1, scope: { chainId }, eventCount: events.length });
    expect(bundle.events).toEqual(events);
    expect(verifyAuditBundleSha256(bundle)).toBe(true);
    expect(verifyAuditBundleSha256({ ...bundle, events: bundle.events.slice(1) })).toBe(false);

    const res = await fetch(`${h.base}/api/audit/export?chainId=${chainId}&format=markdown`);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const markdown = await res.text();
    expect(markdown).toContain('## AgenticDeck Audit Summary');
    expect(markdown).toContain('### Verification Gates');
    expect(markdown).toContain('### Git Commits');
    expect(markdown).toContain('chain_done');

    const limited = await h.events(`chainId=${chainId}&limit=2`);
    expect(limited).toHaveLength(2);
  });

  it('records a chain pause after a failed verify gate', async () => {
    const h = await setup();
    const sourceSessionId = await h.newSession('auto-all');
    const { chain } = (
      await h.call<{ chain: { id: string } }>('POST', '/api/job-chains', {
        sourceSessionId,
        verifyCommand: 'node -e "process.exit(3)"',
        maxVerifyRetries: 0,
        jobs: [{ title: 'A', prompt: 'Write [ok:a.txt]' }],
      })
    ).data;
    const events = await waitFor(() => h.events(`chainId=${chain.id}`), (e) => ofType(e, 'chain_pause').length > 0);
    expect(ofType(events, 'verify_gate')[0]!.details).toMatchObject({ exitCode: 3, ok: false, retryCount: 0 });
    expect(ofType(events, 'chain_pause')[0]!.sessionId).toBe(sourceSessionId);
  });

  it('handles missing and unknown ids', async () => {
    const h = await setup();
    expect((await h.call('GET', '/api/audit/export')).status).toBe(400);
    expect((await h.call('GET', '/api/audit/export?sessionId=&chainId=')).status).toBe(400);
    expect((await h.call('GET', '/api/audit/export?sessionId=nope&format=xml')).status).toBe(400);
    expect((await h.call('GET', '/api/audit/export?sessionId=nope')).status).toBe(404);
    expect(await h.events('sessionId=nope')).toEqual([]);
    expect(await h.events('')).toEqual([]);
  });
});
