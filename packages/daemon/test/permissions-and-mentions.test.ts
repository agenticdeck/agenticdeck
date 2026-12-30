import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import type { AgentEvent } from '@local-code/core';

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

type Step = { tool: { name: string; args: Record<string, unknown> } } | { text: string };

/** Mock LM Studio that answers each completion with the next scripted step. */
async function startMockLlm(steps: Step[]) {
  const bodies: Array<Record<string, unknown>> = [];
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      bodies.push(JSON.parse(raw || '{}'));
      const step = steps[(bodies.length - 1) % steps.length];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if ('tool' in step) {
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${bodies.length}`,
                    type: 'function',
                    function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      } else {
        send({ choices: [{ delta: { content: step.text }, finish_reason: 'stop' }] });
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`, bodies };
}

async function setup(llmUrl: string, backend: 'lmstudio' | 'claude-code' = 'lmstudio') {
  const home = await tmpDir('lc-perm-home-');
  process.env.LOCAL_CODE_HOME = home;
  const work = await tmpDir('lc-perm-work-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: work, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'dev@local.test'], { cwd: work, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: work, windowsHide: true });
  await fs.writeFile(path.join(work, 'notes.txt'), 'original notes\n');
  await fs.mkdir(path.join(work, 'src'));
  await fs.writeFile(path.join(work, 'src', 'app.ts'), 'export const app = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: work, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: work, windowsHide: true });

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
  daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  const { session } = (await (
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ workspaceId: workspace.id, backend, modelId: 'm', approvalMode: 'ask' }),
    })
  ).json()) as { session: { id: string } };
  return { base, workspaceId: workspace.id, sessionId: session.id, work };
}

/** Runs one turn; approval requests are answered by `onApproval` (default: reject). */
async function runTurn(
  base: string,
  sessionId: string,
  prompt: string,
  onApproval: (evt: Extract<AgentEvent, { type: 'tool_approval_required' }>) => Record<string, unknown> = () => ({
    approved: false,
  })
) {
  const events: AgentEvent[] = [];
  const done = new Promise<void>((resolve, reject) => {
    const unsub = daemon!.sessions.subscribe((evt) => {
      if (evt.sessionId !== sessionId) return;
      events.push(evt);
      if (evt.type === 'tool_approval_required') {
        void fetch(`${base}/api/sessions/${sessionId}/approvals/${evt.request.approvalId}`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify(onApproval(evt)),
        });
      } else if (evt.type === 'turn_complete') {
        unsub();
        resolve();
      } else if (evt.type === 'turn_error') {
        unsub();
        reject(new Error(evt.error));
      }
    });
  });
  const res = await fetch(`${base}/api/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ prompt }),
  });
  expect(res.status).toBe(202);
  await done;
  return events;
}

const putRules = (base: string, workspaceId: string, rules: unknown) =>
  fetch(`${base}/api/workspaces/${workspaceId}/permission-rules`, {
    method: 'PUT',
    headers: json,
    body: JSON.stringify({ rules }),
  }).then((r) => r.json() as Promise<{ rules: Array<{ id: string; kind: string; action: string; pattern: string }> }>);

describe('permission rules', () => {
  it('GET / PUT sanitizes and stores the rules per workspace', async () => {
    const { base, workspaceId } = await setup('http://127.0.0.1:9');
    const saved = await putRules(base, workspaceId, [
      { kind: 'command', action: 'allow', pattern: ' pnpm test* ' },
      { kind: 'command', action: 'allow', pattern: 'pnpm test*' }, // duplicate
      { kind: 'bogus', action: 'allow', pattern: 'x' },
      { kind: 'path', action: 'deny', pattern: '' },
    ]);
    expect(saved.rules).toHaveLength(1);
    expect(saved.rules[0]).toMatchObject({ kind: 'command', action: 'allow', pattern: 'pnpm test*' });
    expect(saved.rules[0].id).toBeTruthy();
    const got = (await (await fetch(`${base}/api/workspaces/${workspaceId}/permission-rules`)).json()) as {
      rules: unknown[];
    };
    expect(got.rules).toEqual(saved.rules);
  });

  it('a deny rule blocks a local tool call without asking; an allow rule skips the approval card', async () => {
    const llm = await startMockLlm([
      { tool: { name: 'write_file', args: { path: 'secrets/key.txt', content: 'k' } } },
      { tool: { name: 'write_file', args: { path: 'notes.txt', content: 'allowed edit\n' } } },
      { text: 'done' },
    ]);
    const { base, workspaceId, sessionId, work } = await setup(llm.url);
    await putRules(base, workspaceId, [
      { kind: 'path', action: 'deny', pattern: 'secrets/' },
      { kind: 'path', action: 'allow', pattern: 'notes.txt' },
    ]);

    const events = await runTurn(base, sessionId, 'edit things');
    expect(events.some((e) => e.type === 'tool_approval_required')).toBe(false);
    await expect(fs.access(path.join(work, 'secrets', 'key.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(work, 'notes.txt'), 'utf8')).toBe('allowed edit\n');
    const results = events.filter((e) => e.type === 'tool_result') as Array<
      Extract<AgentEvent, { type: 'tool_result' }>
    >;
    expect(results[0].result.isError).toBe(true);
    expect(results[0].result.content).toContain('Blocked by a workspace permission rule');
  });

  it('"Always allow this" writes an allow rule from the approval card; Auto-All does not', async () => {
    const llm = await startMockLlm([
      { tool: { name: 'run_command', args: { command: 'node --version' } } },
      { text: 'done' },
    ]);
    const { base, workspaceId, sessionId } = await setup(llm.url);
    let suggested: unknown = null;
    await runTurn(base, sessionId, 'check node', (evt) => {
      suggested = evt.request.suggestedRule;
      expect(evt.request.canAlwaysAllow).toBe(true);
      return { approved: true, rememberPermission: true };
    });
    expect(suggested).toEqual({ kind: 'command', pattern: 'node --version' });
    const rules = daemon!.db.getPermissionRules(workspaceId);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ kind: 'command', action: 'allow', pattern: 'node --version' });

    // Next time the same command runs without an approval card
    const again = await runTurn(base, sessionId, 'check node again');
    expect(again.some((e) => e.type === 'tool_approval_required')).toBe(false);

    // Auto-All (rememberPermission + upgradeMode) changes the mode but writes no rule
    daemon!.db.setPermissionRules(workspaceId, []);
    daemon!.db.updateSession(sessionId, { approvalMode: 'ask' });
    await runTurn(base, sessionId, 'once more', () => ({
      approved: true,
      rememberPermission: true,
      upgradeMode: 'auto-all',
    }));
    expect(daemon!.db.getPermissionRules(workspaceId)).toHaveLength(0);
  });
});

describe('@ mentions', () => {
  it('picker lists @diff, files and folders', async () => {
    const { base, workspaceId } = await setup('http://127.0.0.1:9');
    const all = (await (await fetch(`${base}/api/workspaces/${workspaceId}/mentions?q=`)).json()) as {
      entries: Array<{ value: string; kind: string }>;
    };
    expect(all.entries[0]).toMatchObject({ value: 'diff', kind: 'diff' });
    const app = (await (await fetch(`${base}/api/workspaces/${workspaceId}/mentions?q=app`)).json()) as {
      entries: Array<{ value: string; kind: string }>;
    };
    expect(app.entries[0]).toEqual({ value: 'src/app.ts', kind: 'file' });
    const src = (await (await fetch(`${base}/api/workspaces/${workspaceId}/mentions?q=src`)).json()) as {
      entries: Array<{ value: string; kind: string }>;
    };
    expect(src.entries.some((e) => e.value === 'src/' && e.kind === 'folder')).toBe(true);
  });

  it('local loop: file content and @diff are inlined as mention attachments and sent to the model', async () => {
    const llm = await startMockLlm([{ text: 'ok' }]);
    const { base, sessionId, work } = await setup(llm.url);
    await fs.writeFile(path.join(work, 'notes.txt'), 'changed notes\n');

    await runTurn(base, sessionId, 'Look at @src/app.ts and @diff, then @nobody');
    const user = daemon!.db.listMessages(sessionId, true).find((m) => m.role === 'user')!;
    expect(user.content).toBe('Look at @src/app.ts and @diff, then @nobody');
    expect(user.attachments?.map((a) => [a.name, a.mention])).toEqual([
      ['@src/app.ts', true],
      ['@diff', true],
    ]);
    const sent = JSON.stringify(llm.bodies[0].messages);
    expect(sent).toContain('export const app = 1;');
    expect(sent).toContain('+changed notes');
  });
});

describe('repo map and saved prompts', () => {
  it('local loop: sends the repo map in the preamble, and not when the budget is 0', async () => {
    const llm = await startMockLlm([{ text: 'ok' }]);
    const { base, sessionId } = await setup(llm.url);
    await runTurn(base, sessionId, 'hello');
    const first = JSON.stringify(llm.bodies[0].messages);
    expect(first).toContain('[Repo Map]');
    expect(first).toContain('src/app.ts: app');

    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ repoMapTokens: 0 }) });
    await runTurn(base, sessionId, 'again');
    expect(JSON.stringify(llm.bodies[llm.bodies.length - 1].messages)).not.toContain('[Repo Map]');
  });

  it('saves, lists and deletes prompts, and reads .claude/commands', async () => {
    const { base, workspaceId, work } = await setup('http://127.0.0.1:9');
    await fs.mkdir(path.join(work, '.claude', 'commands'), { recursive: true });
    await fs.writeFile(path.join(work, '.claude', 'commands', 'review.md'), 'Review $ARGUMENTS');
    const put = await fetch(`${base}/api/workspaces/${workspaceId}/prompts/fix`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ body: 'Fix the failing tests' }),
    });
    expect(put.status).toBe(200);
    const bad = await fetch(`${base}/api/workspaces/${workspaceId}/prompts/${encodeURIComponent('a b')}`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ body: 'x' }),
    });
    expect(bad.status).toBe(400);
    const list = (await (await fetch(`${base}/api/workspaces/${workspaceId}/prompts`)).json()) as {
      prompts: Array<{ name: string; source: string }>;
    };
    expect(list.prompts.map((p) => `${p.name}:${p.source}`)).toEqual(['fix:localcode', 'review:claude']);
    expect(await fs.readFile(path.join(work, '.localcode', 'prompts', 'fix.md'), 'utf8')).toBe('Fix the failing tests\n');
    expect((await fetch(`${base}/api/workspaces/${workspaceId}/prompts/fix`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${base}/api/workspaces/${workspaceId}/prompts/review`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('folder hooks trust', () => {
  it('trusts only the reviewed version of the hooks file and asks again when it changes', async () => {
    const { base, workspaceId } = await setup('http://127.0.0.1:9');
    const work = daemon!.db.getWorkspace(workspaceId)!.path;
    const file = path.join(work, '.localcode', 'hooks.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo a' }] }] } }));

    const url = `${base}/api/workspaces/${workspaceId}/hooks`;
    const status = async () => (await (await fetch(url)).json()) as { hash: string; trusted: boolean };
    const trust = (hash: string) =>
      fetch(`${url}/trust`, { method: 'PUT', headers: json, body: JSON.stringify({ hash }) });

    const first = await status();
    expect(first.trusted).toBe(false);
    expect((await trust('not-the-hash')).status).toBe(409);
    expect((await trust(first.hash)).status).toBe(200);
    expect((await status()).trusted).toBe(true);

    await fs.writeFile(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo b' }] }] } }));
    expect((await status()).trusted).toBe(false);
  });
});
