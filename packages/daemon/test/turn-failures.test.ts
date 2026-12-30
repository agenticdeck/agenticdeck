import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, SessionBackend, StoredMessage, TurnFailure } from '@local-code/core';
import { LocalCodeDatabase, startDaemon, type RunningDaemon } from '@local-code/daemon';

/** What the next turn's fake CLI does. `runner` replaces the whole runner instead (central guarantees). */
const next = vi.hoisted(() => ({
  scenario: 'ok',
  script: '',
  codexHome: '',
  runner: null as null | ((o: Record<string, any>) => Promise<unknown>),
}));

vi.mock('@local-code/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@local-code/core')>();
  const fake =
    (agent: string, run: (o: any) => Promise<unknown>) =>
    (o: Record<string, unknown>): Promise<unknown> =>
      next.runner
        ? next.runner(o)
        : run({
            ...o,
            binaryOverride: next.scenario === 'spawn-failure' ? path.join(next.codexHome, 'missing-cli') : process.execPath,
            argsOverride: [next.script, agent, next.scenario],
            skipAuthCheck: true,
            codexHome: next.codexHome,
          });
  return {
    ...core,
    runClaudeCodeTurn: fake('claude-code', core.runClaudeCodeTurn),
    runAntigravityTurn: fake('antigravity', core.runAntigravityTurn),
    // The app-server has its own tests (codex-app-server-session.test.ts)
    runCodexAppServerTurn: async () => ({ status: 'unsupported', reason: 'test' }),
    runCodexTurn: fake('codex', core.runCodexTurn),
  };
});

const SECRET = 'sk-ant-api03-abcdefghijklmnop';

/** One fake CLI that speaks the stream format of all three agents. */
const FAKE_CLI = `
const [agent, scenario] = process.argv.slice(2);
const out = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
const agy = (step) => out({ event: 'step_update', step_update: step });
const say = {
  'claude-code': (text) => out({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
  antigravity: (text, i = 1) => agy({ step_index: i, state: 'DONE', step_type: 'agent_response', text_delta: text }),
  codex: (text) => out({ type: 'item.completed', item: { id: 'm' + text.length, type: 'agent_message', text } }),
}[agent];
// Text that was streaming when the CLI died (codex only sends whole messages)
const stream = {
  'claude-code': (text) => out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }),
  antigravity: (text) => agy({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: text }),
  codex: say,
}[agent];
const deniedTool = {
  'claude-code': () => {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Permission denied' }] } });
  },
  antigravity: () => agy({ step_index: 2, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: {}, error: { type: 'TOOL_ERROR', message: 'user denied permission' } } }),
  codex: () => out({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', status: 'declined' } }),
}[agent];
const end = {
  'claude-code': () => out({ type: 'result', subtype: 'success', is_error: false, result: '' }),
  antigravity: (denied) => out({ event: 'result', result: { status: 'SUCCESS', response: '', ...(denied ? { denied_actions: [{ action: 'command', display_name: 'Bash' }] } : {}) } }),
  codex: () => out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
}[agent];
const exit = (code, err = '') => process.stderr.write(err, () => process.stdout.write('', () => process.exit(code)));

if (scenario === 'ok') { say('All done.'); end(); exit(0); }
if (scenario === 'ok-without-end') { say('All done.'); exit(0); }
if (scenario === 'ok-then-exit-1') { say('All done.'); end(); exit(1); }
if (scenario === 'ok-after-denied') { deniedTool(); say('Answered without it.', 3); end(true); exit(0); }
if (scenario === 'empty') exit(0);
if (scenario === 'crash-before-text') exit(3, 'fatal: ANTHROPIC_API_KEY=${SECRET} was rejected\\n');
if (scenario === 'crash-after-text') { stream('Half an ans'); exit(3, 'segfault\\n'); }
if (scenario === 'malformed') { out('{"type": "assistant", "mess'); out('{oops}'); exit(0); }
if (scenario === 'denied') { if (agent === 'antigravity') say('Let me run a command.'); deniedTool(); end(true); exit(0); }
if (scenario === 'hang') { stream('Thinking about it'); setInterval(() => {}, 1000); }
if (scenario === 'orphan') {
  say('Started the server.'); end();
  // A background process that keeps the output pipes open after the CLI is gone
  require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { cwd: require('node:os').tmpdir(), detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }).unref();
  exit(0);
}
`;

const AGENTS: SessionBackend[] = ['claude-code', 'antigravity', 'codex'];

let tmp = '';
let daemon: RunningDaemon;
let events: AgentEvent[] = [];
let oldHome: string | undefined;

async function start(): Promise<void> {
  daemon = await startDaemon({ port: 0, dbPath: path.join(tmp, 'chats.sqlite') });
  daemon.sessions.subscribe((e) => events.push(e));
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-failures-'));
  oldHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  next.script = path.join(tmp, 'fake-cli.cjs');
  next.codexHome = path.join(tmp, 'codex-home');
  next.scenario = 'ok';
  next.runner = null;
  await fs.mkdir(path.join(tmp, 'project'));
  await fs.writeFile(next.script, FAKE_CLI, 'utf8');
  events = [];
  await start();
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

async function newChat(backend: SessionBackend): Promise<string> {
  const { workspace } = await call<{ workspace: { id: string } }>('POST', '/api/workspaces', { path: path.join(tmp, 'project') });
  const { session } = await call<{ session: { id: string } }>('POST', '/api/sessions', { workspaceId: workspace.id, backend });
  return session.id;
}

type Detail = { running: boolean; messages: StoredMessage[]; turnFailures: TurnFailure[] };
const detail = (id: string) => call<Detail>('GET', `/api/sessions/${id}/messages`);

async function send(id: string, scenario: string): Promise<string> {
  next.scenario = scenario;
  return (await call<{ turnId: string }>('POST', `/api/sessions/${id}/turns`, { prompt: `do ${scenario}` })).turnId;
}

const outcomes = (turnId: string) =>
  events.filter((e) => (e.type === 'turn_complete' || e.type === 'turn_error') && e.turnId === turnId);

/** Waits for the turn to be over and returns its one and only outcome. */
async function outcome(id: string, turnId: string) {
  await vi.waitFor(() => expect(daemon.sessions.isRunning(id)).toBe(false), { timeout: 12_000, interval: 20 });
  const all = outcomes(turnId);
  expect(all).toHaveLength(1);
  const status = events.filter((e) => e.type === 'session_status' && e.turnId === turnId && !e.running);
  expect(status).toHaveLength(1);
  return all[0]!;
}

async function expectChatStillWorks(id: string): Promise<void> {
  next.runner = null;
  const turnId = await send(id, 'ok');
  expect(await outcome(id, turnId)).toMatchObject({ type: 'turn_complete', status: 'completed' });
  const { messages, turnFailures } = await detail(id);
  expect(messages.filter((m) => m.turnId === turnId).map((m) => m.role)).toEqual(['user', 'assistant']);
  expect(turnFailures.some((f) => f.turnId === turnId)).toBe(false);
}

describe.each(AGENTS)('Failed turns of %s', (agent) => {
  const failures: Array<[scenario: string, reason: string, error: RegExp, text: string[]]> = [
    ['empty', 'no_reply', /finished without a reply/, []],
    ['crash-before-text', 'exit_code', /exited with code 3: .*\[redacted\] was rejected/, []],
    ['crash-after-text', 'exit_code', /exited with code 3.*segfault/, ['Half an ans']],
    ['spawn-failure', 'spawn', /Could not start .*ENOENT/, []],
    ['malformed', 'malformed_output', /could not read/, []],
    agent === 'antigravity'
      ? ['denied', 'denied', /before finishing because headless mode .*Bash \(command\)/, ['Let me run a command.']]
      : ['denied', 'no_reply', /finished without a reply/, []],
  ];

  it.each(failures)('%s: one stored error, and the chat goes on', async (scenario, reason, error, text) => {
    const id = await newChat(agent);
    const turnId = await send(id, scenario);
    const end = await outcome(id, turnId);
    expect(end).toMatchObject({ type: 'turn_error', details: { reason } });
    expect((end as { error: string }).error).toMatch(error);

    const { messages, turnFailures } = await detail(id);
    expect(turnFailures).toHaveLength(1);
    expect(turnFailures[0]).toMatchObject({ turnId, error: (end as { error: string }).error, details: { reason } });
    expect(JSON.stringify({ events, turnFailures })).not.toContain(SECRET);
    const reply = messages.filter((m) => m.turnId === turnId && m.role === 'assistant' && m.content);
    expect(reply.map((m) => m.content)).toEqual(text);

    await expectChatStillWorks(id);
  });

  it('hang: keeps running and reports the silence, until the user stops it', async () => {
    const id = await newChat(agent);
    const turnId = await send(id, 'hang');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'text_delta' && e.turnId === turnId)).toBe(true), {
      timeout: 8000,
      interval: 20,
    });
    const { lastOutputAt } = daemon.sessions.liveState(id);
    await new Promise((r) => setTimeout(r, 300));
    const live = daemon.sessions.liveState(id);
    expect(live.running).toBe(true);
    expect(live.lastOutputAt).toBe(lastOutputAt);
    expect(outcomes(turnId)).toHaveLength(0);

    expect(daemon.sessions.abortTurn(id)).toBe(true);
    expect(await outcome(id, turnId)).toMatchObject({ type: 'turn_complete', status: 'aborted' });
    expect((await detail(id)).turnFailures).toEqual([]);
    await expectChatStillWorks(id);
  });

  it('user abort right after sending is not an error', async () => {
    const id = await newChat(agent);
    const turnId = await send(id, 'hang');
    daemon.sessions.abortTurn(id);
    expect(await outcome(id, turnId)).toMatchObject({ type: 'turn_complete', status: 'aborted' });
    expect((await detail(id)).turnFailures).toEqual([]);
    await expectChatStillWorks(id);
  });

  it.each(['ok-without-end', 'ok-then-exit-1', 'ok-after-denied'])('%s is not a failure', async (scenario) => {
    const id = await newChat(agent);
    const turnId = await send(id, scenario);
    expect(await outcome(id, turnId)).toMatchObject({ type: 'turn_complete', status: 'completed' });
    expect((await detail(id)).turnFailures).toEqual([]);
  });
});

describe('The session manager ends every turn', () => {
  const runners: Array<[name: string, run: (o: Record<string, any>) => Promise<unknown>, error: RegExp]> = [
    ['throws without an event', async () => { throw new Error('the real cause'); }, /^the real cause$/],
    ['throws synchronously', () => { throw new Error('bad options'); }, /^bad options$/],
    ['resolves without an event', async () => ({ status: 'completed' }), /without saying how the turn ended/],
    [
      'completes without a reply',
      async (o) => o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' }),
      /finished without a reply/,
    ],
    [
      'reports the error and throws it again',
      async (o) => {
        o.onEvent({ type: 'turn_error', sessionId: o.sessionId, turnId: o.turnId, error: 'reported once' });
        o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
        throw new Error('reported again');
      },
      /^reported once$/,
    ],
  ];

  it.each(runners)('when a runner %s', async (_name, run, error) => {
    const id = await newChat('claude-code');
    next.runner = run;
    const end = await outcome(id, await send(id, 'custom'));
    expect(end.type).toBe('turn_error');
    expect((end as { error: string }).error).toMatch(error);
    await expectChatStillWorks(id);
  });

  it('and says so in the chat when the step limit stopped it', async () => {
    const id = await newChat('claude-code');
    next.runner = async (o) =>
      o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'max_steps' });
    const turnId = await send(id, 'custom');
    expect(await outcome(id, turnId)).toMatchObject({ type: 'turn_complete', status: 'max_steps' });
    expect((await detail(id)).turnFailures).toMatchObject([{ turnId, error: expect.stringContaining('step limit') }]);
  });

  it('when a background process keeps the output of a finished CLI open', async () => {
    const id = await newChat('codex');
    const started = Date.now();
    expect(await outcome(id, await send(id, 'orphan'))).toMatchObject({ type: 'turn_complete', status: 'completed' });
    expect(Date.now() - started).toBeLessThan(5500);
  });

  it('when a runner never comes back after Stop', async () => {
    daemon.sessions.abortGraceMs = 50;
    const id = await newChat('codex');
    next.runner = () => new Promise(() => {});
    const turnId = await send(id, 'custom');
    daemon.sessions.abortTurn(id);
    expect(await outcome(id, turnId)).toMatchObject({ type: 'turn_complete', status: 'aborted' });
    await expectChatStillWorks(id);
  });
});

describe('Stored failures', () => {
  it('survive a restart with redacted details, and Retry removes them', async () => {
    const id = await newChat('claude-code');
    const turnId = await send(id, 'crash-before-text');
    await outcome(id, turnId);
    const before = (await detail(id)).turnFailures;

    await daemon.close();
    await start();
    const { messages, turnFailures } = await detail(id);
    expect(turnFailures).toEqual(before);
    expect(turnFailures[0]).toMatchObject({
      turnId,
      details: { reason: 'exit_code', exitCode: 3, stderr: 'fatal: ANTHROPIC_API_KEY=[redacted] was rejected' },
    });

    next.scenario = 'ok';
    const prompt = messages.find((m) => m.turnId === turnId && m.role === 'user')!;
    const retry = await call<{ turnId: string }>('POST', `/api/sessions/${id}/messages/${prompt.id}/rerun`, {});
    expect(await outcome(id, retry.turnId)).toMatchObject({ type: 'turn_complete', status: 'completed' });
    expect((await detail(id)).turnFailures).toEqual([]);
  });

  it('include a turn that was cut off by a crash', async () => {
    const id = await newChat('codex');
    const turnId = await send(id, 'ok');
    await outcome(id, turnId);
    await daemon.close();

    const db = new LocalCodeDatabase(path.join(tmp, 'chats.sqlite'));
    db.markTurnRunning(id, turnId);
    expect(db.listTurnFailures(id)).toEqual([]);
    db.close();

    await start();
    expect((await detail(id)).turnFailures).toMatchObject([
      { turnId, error: expect.stringContaining('closed or crashed'), details: { reason: 'interrupted' } },
    ]);
  });
});
