import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  codexPolicyMismatch,
  codexShellScript,
  codexThreadPolicy,
} from '../src/providers/codex-app-server-approvals.js';
import {
  CodexThreadResumeError,
  runCodexAppServerTurn,
  type CodexAppServerTurnOptions,
} from '../src/providers/codex-app-server-runner.js';
import { codexConfigOverrides } from '../src/providers/codex-runner.js';
import type { AgentEvent, ApprovalDecision, ApprovalRequest, PermissionRule, StoredMessage } from '../src/types/index.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'codex', 'fake-app-server.cjs');
const THREAD = '01a2a5dd-295e-7532-90fd-a884d42ed451';

let tmp: string;
let workspace: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-codex-as-')));
  workspace = path.join(tmp, 'ws');
  fs.mkdirSync(workspace);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const rule = (action: 'allow' | 'deny', kind: 'command' | 'path', pattern: string): PermissionRule => ({
  id: pattern,
  kind,
  pattern,
  action,
  createdAt: 0,
});

type Line = { id?: number; method?: string; params?: Record<string, any>; result?: any; error?: any };

/** Runs a turn against the fake server; `scenario` is the source of its CommonJS module. */
async function play(
  scenario: string,
  extra: Partial<CodexAppServerTurnOptions> & { decide?: (request: ApprovalRequest) => Promise<ApprovalDecision> } = {}
) {
  const script = path.join(tmp, 'scenario.cjs');
  const log = path.join(tmp, 'log.jsonl');
  fs.writeFileSync(script, scenario);
  fs.writeFileSync(log, '');
  const events: AgentEvent[] = [];
  const messages: StoredMessage[] = [];
  const cards: ApprovalRequest[] = [];
  const seen = { thread: '', checkpoints: 0 };
  const { decide, ...options } = extra;
  let error: Error | null = null;
  const result = await runCodexAppServerTurn({
    prompt: 'say hi',
    workspacePath: workspace,
    sessionId: 's1',
    turnId: 't1',
    approvalMode: 'ask',
    binaryOverride: process.execPath,
    argsOverride: [FAKE, script, log],
    skipAuthCheck: true,
    codexHome: tmp,
    checkpoints: { createCheckpoint: async () => (seen.checkpoints++, null) } as never,
    onEvent: (e) => events.push(e),
    onMessagePersist: (m) => messages.push(m),
    onThreadId: (id) => (seen.thread = id),
    requestApproval: async (request) => {
      cards.push(request);
      return decide ? decide(request) : { approved: true };
    },
    ...options,
  }).catch((e: Error) => ((error = e), null));
  const sent = fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
  return {
    result,
    error: error as Error | null,
    events,
    messages,
    cards,
    ...seen,
    sent,
    /** Parameters of the first request the client made with this method. */
    params: (method: string) => sent.find((m) => m.method === method)?.params,
    /** The client's answers to the server's requests, in order. */
    answers: sent.filter((m) => !m.method).map((m) => m.result ?? m.error),
    ends: events.filter((e) => e.type === 'turn_complete' || e.type === 'turn_error'),
  };
}

/** A turn that asks to run a command, then replies. */
const command = (cmd: string, more = '') => `module.exports = { turn: async (s) => {
  await s.ask('item/commandExecution/requestApproval', { kind: 'command', itemId: 'c1', command: ${JSON.stringify(cmd)}, cwd: '/x', reason: 'needs it' });
  ${more}
  s.say('Done.'); s.end();
} };`;

/** A turn that announces a file change, asks for it, then replies. */
const edit = (changes: Array<{ path: string; move?: string }>) => `module.exports = { turn: async (s) => {
  const changes = ${JSON.stringify(changes.map((c) => ({ path: c.path, diff: '+x', kind: { type: 'update', move_path: c.move ?? null } })))};
  s.item('started', { type: 'fileChange', id: 'f1', status: 'inProgress', changes });
  await s.ask('item/fileChange/requestApproval', { itemId: 'f1' });
  s.item('completed', { type: 'fileChange', id: 'f1', status: 'completed', changes });
  s.say('Done.'); s.end();
} };`;

describe('codex app-server settings', () => {
  it('commits to one policy and sandbox per mode', () => {
    expect(codexThreadPolicy('ask')).toEqual({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    expect(codexThreadPolicy('auto-edit')).toEqual({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    expect(codexThreadPolicy('auto-all')).toEqual({ approvalPolicy: 'untrusted', sandbox: 'danger-full-access' });
    expect(codexThreadPolicy('auto-all', true)).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
  });

  it('accepts stricter settings than asked, never looser ones', () => {
    const wanted = codexThreadPolicy('ask');
    const applied = { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' } };
    expect(codexPolicyMismatch(applied, wanted)).toBeNull();
    expect(codexPolicyMismatch({ ...applied, sandbox: { type: 'readOnly' } }, wanted)).toBeNull();
    expect(codexPolicyMismatch({ ...applied, sandbox: { type: 'dangerFullAccess' } }, wanted)).toMatch(/sandbox/);
    expect(codexPolicyMismatch({ ...applied, approvalPolicy: 'on-request' }, wanted)).toMatch(/on-request/);
    expect(codexPolicyMismatch({ ...applied, approvalsReviewer: 'auto_review' }, wanted)).toMatch(/reviewer/);
  });

  it('keeps the Windows sandbox override and the MCP settings of codex exec', () => {
    const base = { platform: 'win32' as const, mcpServers: ['blender'] };
    const sandbox = ['-c', 'windows.sandbox="unelevated"'];
    const approve = ['-c', 'mcp_servers.blender.default_tools_approval_mode="approve"'];
    expect(codexConfigOverrides({ ...base, approvalMode: 'ask' })).toEqual(sandbox);
    expect(codexConfigOverrides({ ...base, approvalMode: 'auto-edit' })).toEqual([...sandbox, ...approve]);
    expect(codexConfigOverrides({ ...base, approvalMode: 'auto-all' })).toEqual(approve);
    expect(codexConfigOverrides({ ...base, approvalMode: 'auto-all', readOnly: true })).toEqual([
      ...sandbox,
      '-c',
      'mcp_servers.blender.enabled=false',
    ]);
  });

  it('reads the script out of the shell wrapper, quotes included', () => {
    expect(codexShellScript(`/bin/bash -lc 'git push'`)).toBe('git push');
    expect(codexShellScript(`bash -lc 'echo '"'"'a b'"'"' && ls'`)).toBe(`echo 'a b' && ls`);
    expect(codexShellScript(`/usr/bin/zsh -lc "echo \\"hi\\""`)).toBe('echo "hi"');
    expect(codexShellScript(`'C:\\Program Files\\pwsh.exe' -NoProfile -Command 'git status'`)).toBe('git status');
    expect(codexShellScript('git status -s')).toBe('git status -s');
    expect(codexShellScript(`bash -lc 'open`)).toBe(`bash -lc 'open`);
  });
});

describe('codex app-server turns', () => {
  it('shakes hands, starts a thread and streams the turn', async () => {
    const r = await play(
      `module.exports = { turn: async (s) => {
        s.notify('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 0, delta: 'Hmm' });
        s.notify('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 1, delta: 'ok' });
        s.item('completed', { type: 'reasoning', id: 'r1', summary: ['Hmm', 'ok'], content: [] });
        s.notify('turn/plan/updated', { explanation: null, plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'inProgress' }] });
        const cmd = { type: 'commandExecution', id: 'c1', command: "/bin/bash -lc 'echo hi'", aggregatedOutput: null };
        s.item('started', { ...cmd, status: 'inProgress' });
        s.notify('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'hi\\n' });
        s.item('completed', { ...cmd, status: 'completed', exitCode: 0 });
        s.item('completed', { type: 'mcpToolCall', id: 'm1', server: 'blender', tool: 'look', status: 'completed', arguments: { a: 1 },
          result: { content: [{ type: 'text', text: 'seen' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }, error: null });
        s.send({ method: 'item/agentMessage/delta', params: { threadId: 'a-subagent', turnId: 'x', itemId: 'z', delta: 'NOT MINE' } });
        for (const delta of ['Do', 'ne']) s.notify('item/agentMessage/delta', { itemId: 'msg-1', delta });
        s.say('Done.');
        const t = (n) => ({ totalTokens: n * 3, inputTokens: n * 2, cachedInputTokens: n, outputTokens: n });
        s.notify('thread/tokenUsage/updated', { tokenUsage: { total: t(110), last: t(10) } });
        s.notify('thread/tokenUsage/updated', { tokenUsage: { total: t(130), last: t(20) } });
        s.end();
      } };`,
      {
        model: 'gpt-x',
        effort: 'none',
        attachments: [
          { id: '1', name: 'a.png', kind: 'image', mimeType: 'image/png', size: 1, savedPath: '/x/a.png' },
          { id: '2', name: 'b.pdf', kind: 'file', mimeType: 'application/pdf', size: 2, savedPath: '/x/b.pdf' },
        ],
      }
    );
    expect(r.error).toBeNull();
    expect(r.result).toEqual({ status: 'completed' });
    expect(r.sent.map((m) => m.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
    expect(r.params('initialize')!.capabilities).toEqual({ experimentalApi: false, requestAttestation: false });
    // No cwd: Codex would write a trust entry to the user's config
    expect(r.params('thread/start')).toEqual({
      approvalPolicy: 'untrusted',
      sandbox: 'workspace-write',
      approvalsReviewer: 'user',
      model: 'gpt-x',
    });
    const turn = r.params('turn/start')!;
    expect(turn).toMatchObject({ threadId: THREAD, model: 'gpt-x', effort: 'low' });
    expect(turn.input[0].text).toContain('/x/b.pdf');
    expect(turn.input[0].text).not.toContain('read-only');
    expect(turn.input[1]).toEqual({ type: 'localImage', path: '/x/a.png' });
    expect([r.thread, r.checkpoints]).toEqual([THREAD, 1]);

    const deltas = (type: string) => r.events.flatMap((e) => (e.type === type ? [(e as { delta: string }).delta] : []));
    expect(deltas('text_delta')).toEqual(['Do', 'ne', '.']);
    expect(deltas('thinking_delta').join('')).toBe('Hmm\n\nok');
    expect(r.messages.map((m) => [m.role, m.toolName, m.content, m.isError])).toEqual([
      ['tool', 'Bash', 'hi', false],
      ['tool', 'mcp__blender__look', 'seen', false],
      ['assistant', undefined, 'Done.', undefined],
    ]);
    expect(r.messages[0]!.toolCalls![0]!.arguments).toEqual({ command: 'echo hi' });
    expect(r.messages[1]!.images).toHaveLength(1);
    expect(r.messages[2]!.thinking).toBe('Hmm\n\nok');
    expect(r.events.find((e) => e.type === 'plan_updated')).toMatchObject({
      plan: [{ status: 'completed' }, { title: 'b', status: 'in_progress' }],
    });
    expect(r.events.find((e) => e.type === 'turn_usage')).toMatchObject({
      usage: { inputTokens: 60, cachedInputTokens: 30, outputTokens: 30 },
    });
    expect(r.ends).toHaveLength(1);
  });

  it('shows a card for a command and sends the answer', async () => {
    const yes = await play(command(`/bin/bash -lc 'pnpm build'`));
    expect(yes.cards).toHaveLength(1);
    expect(yes.cards[0]).toMatchObject({
      toolCall: { id: 'codex_t1_c1', name: 'Bash', arguments: { command: 'pnpm build' } },
      riskLevel: 'shell',
      reason: 'needs it',
      suggestedRule: { kind: 'command', pattern: 'pnpm build' },
    });
    expect(yes.answers).toEqual([{ decision: 'accept' }]);

    const no = await play(command('pnpm build'), { decide: async () => ({ approved: false }) });
    expect(no.answers).toEqual([{ decision: 'decline' }]);
    expect(no.events.find((e) => e.type === 'tool_approval_resolved')).toMatchObject({ decision: { approved: false } });
    expect(no.result).toEqual({ status: 'completed' });
  });

  it('declines what would need a card when nobody can answer', async () => {
    const r = await play(command('pnpm build'), { requestApproval: undefined });
    expect(r.answers).toEqual([{ decision: 'decline' }]);
  });

  it('applies deny and allow rules before the mode', async () => {
    const getPermissionRules = () => [rule('deny', 'command', 'git push*'), rule('allow', 'command', 'pnpm test*')];
    for (const approvalMode of ['ask', 'auto-edit', 'auto-all'] as const) {
      const denied = await play(command(`/bin/bash -lc 'git push origin'`), { approvalMode, getPermissionRules });
      expect([denied.answers, denied.cards.length]).toEqual([[{ decision: 'decline' }], 0]);
    }
    const allowed = await play(command('pnpm test core'), { getPermissionRules });
    expect([allowed.answers, allowed.cards.length]).toEqual([[{ decision: 'accept' }], 0]);
  });

  it('auto-edit accepts edits inside the workspace only', async () => {
    fs.mkdirSync(path.join(tmp, 'outside'));
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(workspace, 'link'), 'junction');
    const inside = path.join(workspace, 'src', 'a.ts');
    const cards = async (changes: Parameters<typeof edit>[0], extra: Parameters<typeof play>[1] = {}) => {
      const r = await play(edit(changes), { approvalMode: 'auto-edit', decide: async () => ({ approved: false }), ...extra });
      return [r.cards.length, r.answers[0].decision];
    };
    expect(await cards([{ path: inside }])).toEqual([0, 'accept']);
    expect(await cards([{ path: inside }], { approvalMode: 'ask' })).toEqual([1, 'decline']);
    expect(await cards([{ path: inside }, { path: path.join(tmp, 'b.ts') }])).toEqual([1, 'decline']);
    expect(await cards([{ path: inside, move: path.join(tmp, 'b.ts') }])).toEqual([1, 'decline']);
    expect(await cards([{ path: path.join(workspace, 'link', 'b.ts') }])).toEqual([1, 'decline']);
    // Codex protects these, and an approved edit would skip that; `.git/hooks/**` is also hard-denied by baseline safety
    expect(await cards([{ path: path.join(workspace, '.git', 'config') }])).toEqual([1, 'decline']);
    expect(await cards([{ path: path.join(workspace, '.git', 'hooks', 'pre-commit') }])).toEqual([0, 'decline']);
    expect(
      await cards([{ path: path.join(workspace, '.git', 'hooks', 'pre-commit') }], { baselineSafety: false })
    ).toEqual([1, 'decline']);
    // The request came without the files it is about
    expect(await cards([])).toEqual([1, 'decline']);

    const deny = { getPermissionRules: () => [rule('deny', 'path', 'src')] };
    expect(await cards([{ path: inside }], deny)).toEqual([0, 'decline']);
    expect(await cards([{ path: path.join(workspace, 'b.ts') }, { path: inside }], deny)).toEqual([0, 'decline']);
    expect(await cards([], deny)).toEqual([0, 'decline']);
    const allow = { approvalMode: 'ask' as const, getPermissionRules: () => [rule('allow', 'path', 'src')] };
    expect(await cards([{ path: inside }], allow)).toEqual([0, 'accept']);
    expect(await cards([{ path: inside }, { path: path.join(workspace, 'b.ts') }], allow)).toEqual([1, 'decline']);
  });

  it('auto-edit asks for commands; auto-all never does', async () => {
    const edits = await play(command('pnpm build'), { approvalMode: 'auto-edit' });
    expect(edits.cards).toHaveLength(1);
    const all = await play(command('pnpm build'), { approvalMode: 'auto-all' });
    expect([all.cards.length, all.answers]).toEqual([0, [{ decision: 'accept' }]]);
    expect(all.params('thread/start')).toMatchObject({ sandbox: 'danger-full-access' });
  });

  it('stops asking after the user switches to auto-all on a card', async () => {
    const modes: string[] = [];
    const again = `await s.ask('item/commandExecution/requestApproval', { itemId: 'c2', command: 'pnpm lint' });`;
    const r = await play(command('pnpm build', again), {
      decide: async () => ({ approved: true, upgradeMode: 'auto-all' }),
      onApprovalModeChange: (mode) => modes.push(mode),
    });
    expect([r.cards.length, modes]).toEqual([1, ['auto-all']]);
    expect(r.answers).toEqual([{ decision: 'accept' }, { decision: 'accept' }]);
  });

  it('asks about MCP tools, permissions and network access', async () => {
    const turn = `module.exports = { turn: async (s) => {
      const meta = { codex_approval_kind: 'mcp_tool_call', tool_name: 'draw', tool_params: { x: 1 } };
      await s.ask('mcpServer/elicitation/request', { serverName: 'blender', mode: 'form', message: 'ok?', _meta: meta });
      await s.ask('item/permissions/requestApproval', { itemId: 'p1', permissions: { network: { enabled: true }, fileSystem: null } });
      await s.ask('item/commandExecution/requestApproval', { itemId: 'n1', networkApprovalContext: { host: 'example.com', protocol: 'https' } });
      s.say('Done.'); s.end();
    } };`;
    const ask = await play(turn);
    expect(ask.cards.map((c) => c.toolCall.name)).toEqual(['mcp__blender__draw', 'RequestPermissions', 'WebFetch']);
    expect(ask.answers).toEqual([
      { action: 'accept', content: null, _meta: null },
      { permissions: { network: { enabled: true } }, scope: 'turn' },
      { decision: 'accept' },
    ]);
    const edits = await play(turn, { approvalMode: 'auto-edit', decide: async () => ({ approved: false }) });
    expect(edits.cards.map((c) => c.toolCall.name)).toEqual(['RequestPermissions', 'WebFetch']);
    expect(edits.answers.slice(1)).toEqual([{ permissions: {}, scope: 'turn' }, { decision: 'decline' }]);
  });

  it('refuses requests it does not know or support, even in auto-all', async () => {
    const r = await play(
      `module.exports = { turn: async (s) => {
        await s.ask('something/new', {});
        await s.ask('execCommandApproval', { command: ['rm'] });
        await s.ask('account/chatgptAuthTokens/refresh', {});
        await s.ask('mcpServer/elicitation/request', { serverName: 'x', mode: 'url', url: 'https://example.com', _meta: null });
        await s.ask('item/tool/call', { tool: 't' });
        await s.ask('item/tool/requestUserInput', { questions: [] });
        await s.ask('item/commandExecution/requestApproval', { itemId: 'h', kind: 'humanCommand', command: 'ls' });
        s.say('Done.'); s.end();
      } };`,
      { approvalMode: 'auto-all' }
    );
    expect(r.result).toEqual({ status: 'completed' });
    expect(r.answers.slice(0, 3).map((a) => a.code)).toEqual([-32601, -32601, -32601]);
    expect(r.answers[3].action).toBe('decline');
    expect(r.answers[4].success).toBe(false);
    expect(r.answers[5]).toEqual({ answers: {} });
    expect(r.answers[6]).toEqual({ decision: 'decline' });
  });

  it('takes a card back when Codex withdraws the request', async () => {
    const r = await play(
      `module.exports = { turn: async (s) => {
        s.ask('item/commandExecution/requestApproval', { itemId: 'c1', command: 'ls' }, 7);
        setTimeout(() => { s.notify('serverRequest/resolved', { requestId: 7 }); s.say('Done.'); s.end(); }, 50);
      } };`,
      { decide: () => new Promise(() => {}) }
    );
    expect(r.result).toEqual({ status: 'completed' });
    expect(r.events.filter((e) => e.type === 'tool_approval_resolved')).toHaveLength(1);
  });

  it('keeps read-only turns read-only and declines every write', async () => {
    const readOnly = { readOnly: true, approvalMode: 'auto-all' as const };
    const getPermissionRules = () => [rule('allow', 'command', '*'), rule('allow', 'path', '**')];
    const r = await play(command('touch a'), { ...readOnly, getPermissionRules });
    expect(r.params('thread/start')).toMatchObject({ approvalPolicy: 'never', sandbox: 'read-only' });
    expect([r.answers, r.cards.length, r.checkpoints]).toEqual([[{ decision: 'decline' }], 0, 0]);
    const e = await play(edit([{ path: path.join(workspace, 'a.ts') }]), { ...readOnly, getPermissionRules });
    expect(e.answers).toEqual([{ decision: 'decline' }]);
  });

  it('interrupts the turn on abort, also with a card open, and leaves no process behind', async () => {
    const abort = new AbortController();
    const r = await play(
      `require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'pid'))}, String(process.pid));
      ${command('sleep 100')}`,
      {
        signal: abort.signal,
        decide: () => {
          setTimeout(() => abort.abort(), 20);
          return new Promise(() => {});
        },
      }
    );
    expect(r.result).toEqual({ status: 'aborted' });
    expect(r.ends).toMatchObject([{ type: 'turn_complete', status: 'aborted' }]);
    expect(r.params('turn/interrupt')).toEqual({ threadId: THREAD, turnId: 'turn-1' });
    expect(r.answers).toEqual([{ decision: 'cancel' }]);
    const pid = Number(fs.readFileSync(path.join(tmp, 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('kills a server that ignores both the interrupt and the end of its input', async () => {
    const abort = new AbortController();
    const r = await play(
      `require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'pid'))}, String(process.pid));
      process.on('SIGTERM', () => {}); process.exit = () => {}; setInterval(() => {}, 1000);
      module.exports = { methods: { 'turn/interrupt': () => ({}) } };`,
      {
        signal: abort.signal,
        onEvent: (e) => {
          if (e.type === 'stream_progress') abort.abort();
        },
      }
    );
    expect(r.result).toEqual({ status: 'aborted' });
    const pid = Number(fs.readFileSync(path.join(tmp, 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);

  it('does not start anything when it was stopped before', async () => {
    const abort = new AbortController();
    abort.abort();
    const r = await play(command('ls'), { signal: abort.signal });
    expect([r.result, r.sent.length, r.ends.length]).toEqual([{ status: 'aborted' }, 0, 1]);
  });

  it('reports a crash in the middle of a turn, and never as unsupported', async () => {
    const r = await play(`module.exports = { turn: async (s) => {
      s.say('Let me look.');
      process.stderr.write('panicked at core', () => process.kill(process.pid, 'SIGKILL'));
    } };`);
    expect(r.error?.message).toMatch(
      /Codex CLI (was ended by SIGKILL|exited with code 1) before finishing its reply: panicked at core/
    );
    expect(r.ends).toMatchObject([{ type: 'turn_error', details: { reason: 'exit_code' } }]);

    const quiet = await play(`module.exports = { turn: async (s) => { s.say('Hi'); setTimeout(() => process.exit(0), 50); } };`);
    expect(quiet.ends).toMatchObject([{ type: 'turn_error', details: { reason: 'incomplete' } }]);
  });

  it('reports the error of a failed turn and of a refused one', async () => {
    const failed = await play(`module.exports = { turn: async (s) => {
      s.notify('error', { error: { message: 'retrying' }, willRetry: true });
      s.end('failed', { message: 'You hit your usage limit' });
    } };`);
    expect(failed.ends).toMatchObject([
      { type: 'turn_error', error: 'You hit your usage limit', details: { reason: 'agent_error', exitCode: 0 } },
    ]);
    const refused = await play(
      `module.exports = { methods: { 'turn/start': () => { throw Object.assign(new Error('method not found'), { code: -32601 }); } } };`
    );
    expect(refused.ends).toMatchObject([{ type: 'turn_error', error: 'method not found' }]);
  });

  it('says so when this Codex has no usable app-server, before doing anything', async () => {
    const scenarios = [
      `process.stderr.write("error: unrecognized subcommand 'app-server'\\n"); process.exitCode = 2; process.stdin.destroy(); module.exports = {};`,
      `module.exports = { methods: { 'thread/start': () => { throw Object.assign(new Error('nope'), { code: -32601 }); } } };`,
      `module.exports = { applied: { approvalPolicy: undefined } };`,
    ];
    for (const scenario of scenarios) {
      const r = await play(scenario);
      expect(r.result).toMatchObject({ status: 'unsupported' });
      expect([r.events.length, r.checkpoints, r.thread, r.params('turn/start')]).toEqual([0, 0, '', undefined]);
    }
  });

  it('does not start a turn with looser settings than asked for', async () => {
    const r = await play(`module.exports = { applied: { approvalPolicy: 'never' } };`);
    expect(r.error?.message).toMatch(/did not accept the approval settings/);
    expect(r.params('turn/start')).toBeUndefined();
  });

  it('resumes a thread, counting only the new tokens', async () => {
    const t = `const t = (n) => ({ inputTokens: n, cachedInputTokens: 0, outputTokens: n });`;
    const r = await play(
      `${t} module.exports = {
        methods: { 'thread/resume': (p, s) => {
          s.notify('thread/tokenUsage/updated', { turnId: 'old', tokenUsage: { total: t(100), last: t(40) } });
          return { thread: { id: p.threadId }, approvalPolicy: p.approvalPolicy, approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' } };
        } },
        turn: async (s) => {
          s.notify('thread/tokenUsage/updated', { tokenUsage: { total: t(107), last: t(7) } });
          s.say('Done.'); s.end();
        },
      };`,
      { codexThreadId: THREAD }
    );
    expect(r.result).toEqual({ status: 'completed' });
    expect(r.params('thread/start')).toBeUndefined();
    expect(r.params('thread/resume')).toMatchObject({ threadId: THREAD, cwd: workspace, approvalsReviewer: 'user' });
    expect(r.events.find((e) => e.type === 'turn_usage')).toMatchObject({ usage: { inputTokens: 7, outputTokens: 7 } });
  });

  it('fails in a recoverable way when the thread cannot be resumed', async () => {
    const r = await play(
      `module.exports = { methods: { 'thread/resume': (p) => { throw new Error('no rollout found for thread id ' + p.threadId); } } };`,
      { codexThreadId: THREAD }
    );
    expect(r.error).toBeInstanceOf(CodexThreadResumeError);
    expect((r.error as CodexThreadResumeError).threadId).toBe(THREAD);
    expect(r.error?.message).toMatch(/nothing was run: no rollout found/);
    expect([r.ends.length, r.params('turn/start'), r.checkpoints]).toEqual([1, undefined, 0]);
  });
});
