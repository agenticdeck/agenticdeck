import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepeatDetector } from '../src/agent/repeat-detector.js';
import {
  runAgentTurn,
  type AgentEvent,
  type LMStudioClient,
  type StoredMessage,
  type ToolExecutionResult,
  type ToolRiskLevel,
} from '../src/index.js';

const ok = (content: string, extra: Partial<ToolExecutionResult> = {}): ToolExecutionResult => ({
  toolCallId: 'c',
  name: 't',
  content,
  ...extra,
});

let ref = 0;
const see = (
  d: RepeatDetector,
  name: string,
  args: Record<string, unknown>,
  result: ToolExecutionResult,
  risk: ToolRiskLevel = 'read'
) => d.observe({ id: 'c', name, arguments: args }, risk, result, `m${ref++}`);

const DIFF = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n';
const NO_DIFF = '--- a/a.txt\n+++ b/a.txt\n';

describe('RepeatDetector', () => {
  const read = (d: RepeatDetector, content = 'same') => see(d, 'read_file', { path: 'a.txt' }, ok(content));
  const test = (d: RepeatDetector) => see(d, 'run_command', { command: 'npm test' }, ok('1 failed'), 'shell');

  it('warns on the 3rd identical call and stops on the next', () => {
    const d = new RepeatDetector();
    expect([read(d), read(d), read(d), read(d)]).toEqual(['ok', 'ok', 'warn', 'stop']);
  });

  it('normalizes argument order, path spelling and command spacing', () => {
    const d = new RepeatDetector();
    see(d, 'read_file', { path: 'src/a.txt', limit: 5 }, ok('x'));
    see(d, 'read_file', { limit: 5, path: './src/a.txt', offset: undefined }, ok('x'));
    expect(see(d, 'read_file', { path: 'src\\a.txt', limit: 5 }, ok('x'))).toBe('warn');
  });

  it('keeps different arguments apart', () => {
    const d = new RepeatDetector();
    for (const q of ['a', ' a', 'a ']) expect(see(d, 'grep', { pattern: q }, ok('none'))).toBe('ok');
  });

  it('ignores the log file name of truncated output', () => {
    const d = new RepeatDetector();
    const out = (n: number) => ok(`x\n... [9 characters truncated. Full output saved to: /tmp/cmd_${n}.log] ...\ny`);
    see(d, 'grep', {}, out(1));
    see(d, 'grep', {}, out(2));
    expect(see(d, 'grep', {}, out(3))).toBe('warn');
  });

  it('never flags a call whose result changed', () => {
    const d = new RepeatDetector();
    for (const content of ['1', '2', '3', '4', '5', '1']) expect(read(d, content)).toBe('ok');
  });

  it('never flags a re-read after an edit', () => {
    const d = new RepeatDetector();
    for (let i = 0; i < 5; i++) {
      expect(read(d)).toBe('ok');
      see(d, 'edit_file', { path: 'other.txt', old_text: `${i}` }, ok('Edited', { diff: DIFF }), 'write');
    }
  });

  it('never flags tests re-run after an edit, made by a tool or by a command', () => {
    const d = new RepeatDetector();
    for (let i = 0; i < 5; i++) {
      expect(test(d)).toBe('ok');
      see(d, 'write_file', { path: 'a.txt', content: 'b' }, ok('Updated', { diff: DIFF }), 'write');
    }
    for (let i = 0; i < 5; i++) {
      expect(test(d)).toBe('ok');
      see(d, 'run_command', { command: `sed -i s/${i}/x/ a.txt` }, ok('Exit code: 0'), 'shell');
    }
  });

  it('still flags repeats around edits that change nothing', () => {
    const d = new RepeatDetector();
    const noop = () => see(d, 'write_file', { path: 'a.txt', content: 'a' }, ok('Updated', { diff: NO_DIFF }), 'write');
    expect([noop(), noop(), noop(), noop()]).toEqual(['ok', 'ok', 'warn', 'stop']);
    const e = new RepeatDetector();
    const verdicts = [0, 1, 2].map((i) => {
      see(e, 'edit_file', { old_text: `${i}` }, ok('Could not find old_text', { isError: true }), 'write');
      return read(e);
    });
    expect(verdicts).toEqual(['ok', 'ok', 'warn']);
  });

  it('flags two commands taking turns', () => {
    const d = new RepeatDetector();
    const ls = () => see(d, 'run_command', { command: 'ls' }, ok('a.txt'), 'shell');
    const verdicts: string[] = [];
    for (let i = 0; i < 4; i++) verdicts.push(test(d), ls());
    expect(verdicts).toContain('warn');
    expect(verdicts).toContain('stop');
  });

  it('forgets results that compaction dropped', () => {
    const d = new RepeatDetector();
    const call = { id: 'c', name: 'read_file', arguments: {} };
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      expect(d.observe(call, 'read', ok('x'), id)).toBe('ok');
      d.forget([id]);
    }
  });
});

interface Call {
  name: string;
  arguments: Record<string, unknown>;
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** Each entry is one model reply: its tool calls, or none for a final answer. */
async function run(replies: Call[][]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-repeat-'));
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'a.txt'), 'needle\n');
  const events: AgentEvent[] = [];
  const messages: StoredMessage[] = [];
  let next = 0;
  const llm = {
    streamChat: async () => {
      const calls = replies[next++] ?? [];
      return {
        content: calls.length ? '' : 'done',
        thinking: '',
        toolCalls: calls.map((c, i) => ({ id: `call_${next}_${i}`, ...c })),
        finishReason: 'stop',
      };
    },
  } as unknown as LMStudioClient;

  await runAgentTurn({
    llm,
    model: 'm',
    maxContextTokens: 32000,
    workspacePath: dir,
    sessionId: 's',
    turnId: 't',
    approvalMode: 'auto-all',
    history: [{ id: 'u', sessionId: 's', turnId: 't', role: 'user', content: 'go', createdAt: 1 }],
    onEvent: (e) => events.push(e),
    onMessagePersist: (m) => messages.push(m),
    requestApproval: async (r) => ({ approvalId: r.approvalId, approved: true }),
  });
  const tools = messages.filter((m) => m.role === 'tool');
  const end = events.filter((e) => e.type === 'turn_error' || e.type === 'turn_complete');
  return { tools, end, modelCalls: next };
}

const READ: Call = { name: 'read_file', arguments: { path: 'a.txt' } };

describe('repeated calls in the agent loop', () => {
  it('adds a note, then ends the turn with a reason', async () => {
    const { tools, end, modelCalls } = await run([[READ], [READ], [READ], [READ, READ], [READ]]);
    expect(tools.map((m) => m.content.includes('[Repeated call'))).toEqual([false, false, true, false, false]);
    expect(tools[4].content).toBe('Not run: the turn was ended.');
    expect(modelCalls).toBe(4);
    expect(end).toHaveLength(1);
    expect(end[0]).toMatchObject({ type: 'turn_error', error: expect.stringContaining('"read_file"') });
  });

  it('lets a file be read again after each edit', async () => {
    const edit = (from: string, to: string): Call => ({
      name: 'edit_file',
      arguments: { path: 'a.txt', old_text: from, new_text: to },
    });
    const same: Call = { name: 'list_dir', arguments: { path: '.' } };
    const { tools, end } = await run([
      [same],
      [edit('needle', 'n1')],
      [same],
      [edit('n1', 'n2')],
      [same],
      [edit('n2', 'n3')],
      [same],
    ]);
    expect(tools.some((m) => m.content.includes('[Repeated call'))).toBe(false);
    expect(end[0]).toMatchObject({ type: 'turn_complete', status: 'completed' });
  });

  it('ends a repeating subagent with the reason, and the parent goes on', async () => {
    const task: Call = { name: 'task', arguments: { prompt: 'look' } };
    const { tools, end } = await run([[task], [READ], [READ], [READ], [READ], []]);
    expect(tools).toHaveLength(1);
    expect(tools[0].content).toContain('kept calling "read_file"');
    expect(tools[0].subagent?.status).toBe('error');
    expect(end[0]).toMatchObject({ type: 'turn_complete', status: 'completed' });
  });
});
