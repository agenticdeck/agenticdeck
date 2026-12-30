import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalRequest, AppSettings, CodexExecTurn, StoredMessage } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

/** Files of the fake Codex: the app-server's scenario, and the log of what reached each command. */
const fake = vi.hoisted(() => ({ server: '', scenario: '', serverLog: '', exec: '', execLog: '', home: '' }));

vi.mock('@local-code/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@local-code/core')>();
  const binary = () => ({ binaryOverride: process.execPath, skipAuthCheck: true, codexHome: fake.home });
  return {
    ...core,
    runCodexAppServerTurn: (o: Parameters<typeof core.runCodexAppServerTurn>[0]) =>
      core.runCodexAppServerTurn({ ...o, ...binary(), argsOverride: [fake.server, fake.scenario, fake.serverLog] }),
    runCodexTurn: (o: Parameters<typeof core.runCodexTurn>[0]) =>
      core.runCodexTurn({ ...o, ...binary(), argsOverride: [fake.exec, fake.execLog] }),
  };
});

const SERVER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../core/test/fixtures/codex/fake-app-server.cjs'
);

/** `codex exec`: notes the prompt it got on stdin and replies. */
const EXEC = `
let prompt = '';
process.stdin.on('data', (d) => (prompt += d)).on('end', () => {
  require('node:fs').appendFileSync(process.argv[2], JSON.stringify(prompt) + '\\n');
  for (const e of [
    { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Exec reply.' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ]) process.stdout.write(JSON.stringify(e) + '\\n');
});`;

/** Asks to run a command and says what it was told. */
const ASKS = `module.exports = { turn: async (s) => {
  const { result } = await s.ask('item/commandExecution/requestApproval', { kind: 'command', itemId: 'c1', command: 'npm test', cwd: '/x' });
  s.say('Answer: ' + result.decision); s.end();
} };`;

let tmp = '';
let daemon: RunningDaemon;
let events: AgentEvent[] = [];
let oldHome: string | undefined;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-codex-session-'));
  oldHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  Object.assign(fake, {
    server: SERVER,
    scenario: path.join(tmp, 'scenario.cjs'),
    serverLog: path.join(tmp, 'server.jsonl'),
    exec: path.join(tmp, 'exec.cjs'),
    execLog: path.join(tmp, 'exec.jsonl'),
    home: path.join(tmp, 'codex-home'),
  });
  await fs.mkdir(path.join(tmp, 'project'));
  await fs.writeFile(fake.scenario, ASKS);
  await fs.writeFile(fake.exec, EXEC);
  events = [];
  daemon = await startDaemon({ port: 0, dbPath: path.join(tmp, 'chats.sqlite') });
  daemon.sessions.subscribe((e) => events.push(e));
});

afterEach(async () => {
  await daemon.close();
  if (oldHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = oldHome;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${daemon.url}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  expect(res.ok, JSON.stringify(json)).toBe(true);
  return json;
}

const db = () => daemon.db;
const lines = async (file: string) =>
  (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
/** How often a prompt reached the app-server as a turn, and `codex exec`. */
const runs = async () => ({
  server: (await lines(fake.serverLog)).filter((m) => m.method === 'turn/start').length,
  exec: (await lines(fake.execLog)).length,
});
const detail = (id: string) =>
  call<{ messages: StoredMessage[]; pendingApprovals: ApprovalRequest[]; codexExecTurns: CodexExecTurn[] }>(
    'GET',
    `/api/sessions/${id}/messages`
  );
const replies = async (id: string) =>
  (await detail(id)).messages.filter((m) => m.role === 'assistant').map((m) => m.content);
const ends = () => events.filter((e) => e.type === 'turn_complete' || e.type === 'turn_error');

function newChat() {
  const ws = db().createOrOpenWorkspace(path.join(tmp, 'project'));
  db().updateWorkspaceSecurity(ws.id, { trusted: true, allowAutonomousAutoAll: true });
  return db().createSession({ workspaceId: ws.id, title: 'T', backend: 'codex', approvalMode: 'ask' });
}
const send = (id: string, prompt = 'run the tests') =>
  call<{ turnId: string }>('POST', `/api/sessions/${id}/turns`, { prompt });
const settled = (id: string) =>
  vi.waitFor(() => expect(daemon.sessions.isRunning(id)).toBe(false), { timeout: 12_000, interval: 20 });
const card = (id: string) =>
  vi.waitFor(
    async () => {
      const { pendingApprovals } = await detail(id);
      expect(pendingApprovals).toHaveLength(1);
      return pendingApprovals[0]!;
    },
    { timeout: 12_000, interval: 20 }
  );

describe('Codex chats over the app-server', () => {
  it('shows a card, marks the chat as waiting, and passes the approval on', async () => {
    const { id } = newChat();
    await send(id);
    const request = await card(id);
    expect(request.toolCall.arguments).toMatchObject({ command: 'npm test' });
    // What the activity board, chains and push alerts follow
    expect(daemon.sessions.activity()).toMatchObject([{ sessionId: id, waitingForApproval: true }]);
    expect(events.some((e) => e.type === 'session_status' && e.waitingForApproval === true)).toBe(true);

    await call('POST', `/api/sessions/${id}/approvals/${request.approvalId}`, { approved: true });
    await settled(id);
    expect(await replies(id)).toEqual(['Answer: accept']);
    expect((await detail(id)).pendingApprovals).toEqual([]);
    expect(await runs()).toEqual({ server: 1, exec: 0 });
    expect((await detail(id)).codexExecTurns).toEqual([]);
    expect(db().getSession(id)!.codexThreadId).toBeTruthy();
  });

  it('declines, and the turn goes on', async () => {
    const { id } = newChat();
    await send(id);
    const request = await card(id);
    await call('POST', `/api/sessions/${id}/approvals/${request.approvalId}`, { approved: false });
    await settled(id);
    expect(await replies(id)).toEqual(['Answer: decline']);
  });

  it.each(['allow', 'deny'] as const)('applies an %s rule without a card', async (action) => {
    const chat = newChat();
    daemon.sessions.addPermissionRule(chat.id, { kind: 'command', pattern: 'npm test', action });
    await send(chat.id);
    await settled(chat.id);
    expect(await replies(chat.id)).toEqual([`Answer: ${action === 'allow' ? 'accept' : 'decline'}`]);
    expect(events.some((e) => e.type === 'tool_approval_required')).toBe(false);
  });

  it('"Always allow" stores the rule and "Allow All" the mode', async () => {
    const chat = newChat();
    await send(chat.id);
    let request = await card(chat.id);
    await call('POST', `/api/sessions/${chat.id}/approvals/${request.approvalId}`, { approved: true, rememberPermission: true });
    await settled(chat.id);
    expect(db().getPermissionRules(chat.workspaceId)).toMatchObject([{ action: 'allow', pattern: 'npm test' }]);

    db().setPermissionRules(chat.workspaceId, []);
    await send(chat.id);
    request = await card(chat.id);
    await call('POST', `/api/sessions/${chat.id}/approvals/${request.approvalId}`, { approved: true, upgradeMode: 'auto-all' });
    await settled(chat.id);
    expect(db().getSession(chat.id)!.approvalMode).toBe('auto-all');
  });

  it('makes a job chain wait for the answer, then go on', async () => {
    await fs.writeFile(fake.scenario, ASKS.replace("result.decision)", "result.decision + '\\n\\nJOB DONE')"));
    const { workspaceId } = newChat();
    const { chains } = daemon.sessions;
    const { id } = chains.create({
      workspaceId,
      title: 'Chain',
      jobs: [{ title: 'Job 1', prompt: 'run the tests', backend: 'codex', approvalMode: 'ask' }],
    });
    const chain = () => chains.list().find((c) => c.id === id)!;
    await vi.waitFor(() => expect(chain().status).toBe('waiting'), { timeout: 12_000, interval: 20 });
    const sessionId = chain().jobs[0]!.sessionId!;
    const request = await card(sessionId);
    await call('POST', `/api/sessions/${sessionId}/approvals/${request.approvalId}`, { approved: true });
    await vi.waitFor(() => expect(chain().status).toBe('done'), { timeout: 12_000, interval: 20 });
  });

  it('stops while a card is open', async () => {
    const { id } = newChat();
    await send(id);
    await card(id);
    daemon.sessions.abortTurn(id);
    await settled(id);
    expect(ends()).toMatchObject([{ type: 'turn_complete', status: 'aborted' }]);
    expect((await detail(id)).pendingApprovals).toEqual([]);
    expect(daemon.sessions.isWaitingForApproval(id)).toBe(false);
    expect(await runs()).toEqual({ server: 1, exec: 0 });
  });

  it('goes on in a new thread with a recap when the old one is gone', async () => {
    const { id } = newChat();
    await fs.writeFile(fake.scenario, `module.exports = { turn: (s) => { s.say('First.'); s.end(); } };`);
    await send(id, 'remember the number 42');
    await settled(id);
    await fs.writeFile(
      fake.scenario,
      `module.exports = {
        methods: { 'thread/resume': () => { throw new Error('no rollout found'); } },
        turn: (s) => { s.say('Second.'); s.end(); },
      };`
    );
    await send(id, 'which number?');
    await settled(id);
    expect(await replies(id)).toEqual(['First.', 'Second.']);
    expect(ends().map((e) => e.type)).toEqual(['turn_complete', 'turn_complete']);
    const turns = (await lines(fake.serverLog)).filter((m) => m.method === 'turn/start');
    expect(turns).toHaveLength(2);
    expect(turns[1].params.input[0].text).toMatch(/remember the number 42[\s\S]*which number\?/);
  });
});

describe('Codex chats over `codex exec`', () => {
  it('falls back when the app-server is missing, runs the prompt once and says so', async () => {
    fake.server = path.join(tmp, 'no-app-server.cjs');
    await fs.writeFile(fake.server, `process.stderr.write("error: unrecognized subcommand 'app-server'\\n"); process.exit(2);`);
    const { id } = newChat();
    const { turnId } = await send(id);
    await settled(id);
    expect(await replies(id)).toEqual(['Exec reply.']);
    expect(await runs()).toEqual({ server: 0, exec: 1 });
    expect(ends()).toHaveLength(1);
    expect(events.filter((e) => e.type === 'codex_exec_turn')).toHaveLength(1);
    // Still there after a reload
    const [turn, ...more] = (await detail(id)).codexExecTurns;
    expect(more).toEqual([]);
    expect(turn).toMatchObject({ turnId, reason: 'unsupported', readOnly: false });
    expect(turn!.detail).toMatch(/unrecognized subcommand/);
  });

  it('does not run a prompt again when the app-server dies during the turn', async () => {
    await fs.writeFile(fake.scenario, `module.exports = { turn: () => process.exit(3) };`);
    const { id } = newChat();
    await send(id);
    await settled(id);
    expect(ends()).toMatchObject([{ type: 'turn_error' }]);
    expect(await runs()).toEqual({ server: 1, exec: 0 });
  });

  it("codexTransport 'exec' never starts the app-server", async () => {
    expect((await call<AppSettings>('GET', '/api/settings')).codexTransport).toBe('auto');
    await call('PUT', '/api/settings', { codexTransport: 'exec' });
    const { id } = newChat();
    await send(id);
    await settled(id);
    expect(await replies(id)).toEqual(['Exec reply.']);
    expect(await lines(fake.serverLog)).toEqual([]);
    // The user chose it, so there is nothing to point out
    expect((await detail(id)).codexExecTurns).toEqual([]);
  });

  it('keeps code reviews and scheduled prompts on it', async () => {
    const review = newChat();
    await daemon.sessions.startTurn(review.id, 'review', undefined, [], { readOnly: true });
    await settled(review.id);
    const scheduled = newChat();
    await daemon.sessions.startTurn(scheduled.id, 'nightly', undefined, [], { codexExec: true });
    await settled(scheduled.id);
    expect(await runs()).toEqual({ server: 0, exec: 2 });
    expect((await detail(scheduled.id)).codexExecTurns).toMatchObject([{ reason: 'schedule' }]);
  });
});
