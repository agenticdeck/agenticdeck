import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SUBAGENTS_PER_TURN,
  runAgentTurn,
  type AcquireSubagentHelper,
  type AgentEvent,
  type ApprovalRequest,
  type LMStudioClient,
  type PermissionRule,
  type StoredMessage,
} from '../src/index.js';

interface Reply {
  content?: string;
  calls?: Array<{ name: string; arguments: Record<string, unknown> }>;
}
interface Request {
  messages: Array<{ role: string; content: unknown }>;
  tools: string[];
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** Parent and child share the model: the replies are consumed in call order. */
async function run(
  replies: Reply[],
  options: { mode?: 'ask' | 'auto-all'; rules?: PermissionRule[]; subagentMaxSteps?: number; approve?: boolean; acquireSubagentHelper?: AcquireSubagentHelper } = {}
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-subagent-'));
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'a.txt'), 'needle\n');
  const requests: Request[] = [];
  const events: AgentEvent[] = [];
  const messages: StoredMessage[] = [];
  const approvals: ApprovalRequest[] = [];
  let next = 0;
  const llm = {
    streamChat: async (req: { messages: Request['messages']; tools?: Array<{ function: { name: string } }> }) => {
      requests.push({ messages: structuredClone(req.messages), tools: (req.tools ?? []).map((t) => t.function.name) });
      const reply = replies[next++] ?? { content: 'done' };
      return {
        content: reply.content ?? '',
        thinking: '',
        toolCalls: (reply.calls ?? []).map((c, i) => ({ id: `call_${next}_${i}`, ...c })),
        finishReason: 'stop',
        usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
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
    history: [],
    approvalMode: options.mode ?? 'auto-all',
    repoMapTokens: 0,
    subagentMaxSteps: options.subagentMaxSteps,
    acquireSubagentHelper: options.acquireSubagentHelper,
    getPermissionRules: () => options.rules ?? [],
    onEvent: (e) => events.push(e),
    onMessagePersist: (m) => messages.push(m),
    requestApproval: async (request) => {
      approvals.push(request);
      return { approved: options.approve ?? false };
    },
  });
  const results = messages.filter((m) => m.role === 'tool');
  return { dir, requests, events, messages, results, approvals };
}

const task = (extra: Record<string, unknown> = {}) => ({
  name: 'task',
  arguments: { description: 'Look around', prompt: 'Find the needle', ...extra },
});

describe('subagents', () => {
  it('runs a child with read-only tools and returns only its summary', async () => {
    const { requests, messages, results } = await run([
      { calls: [task()] },
      { content: 'child thinking aloud', calls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] },
      { content: 'The needle is in a.txt.' },
      { content: 'Parent answer' },
    ]);
    expect(requests[1].tools.sort()).toEqual(['code_impact', 'diagnostics', 'glob', 'grep', 'list_dir', 'read_file']);
    // The child sees its task and nothing of the parent chat
    expect(requests[1].messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(requests[1].messages[1].content).toBe('Find the needle');
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('The needle is in a.txt.');
    expect(JSON.stringify(requests[3].messages)).not.toContain('child thinking aloud');
    expect(messages).toHaveLength(3);
    expect(results[0].subagent?.status).toBe('completed');
    expect(results[0].subagent?.calls.map((c) => [c.name, c.status])).toEqual([['read_file', 'ok']]);
  });

  it('gives only the named tools, never task or update_plan', async () => {
    const { requests, results } = await run([
      { calls: [task({ tools: ['grep'] })] },
      { calls: [{ name: 'write_file', arguments: { path: 'b.txt', content: 'x' } }] },
      { content: 'ok' },
      { calls: [task({ tools: ['task'] }), task({ tools: ['update_plan'] })] },
    ]);
    expect(requests[1].tools).toEqual(['grep']);
    expect(JSON.stringify(requests[2].messages)).toContain('Unknown tool \\"write_file\\"');
    expect(results.slice(1).map((r) => r.isError)).toEqual([true, true]);
  });

  it('cannot go deeper than one level', async () => {
    const { requests, results } = await run([{ calls: [task()] }, { calls: [task()] }, { content: 'stopped there' }]);
    expect(requests[1].tools).not.toContain('task');
    expect(results).toHaveLength(1);
    expect(results[0].subagent?.calls[0].status).toBe('error');
  });

  it(`allows ${MAX_SUBAGENTS_PER_TURN} per turn`, async () => {
    const { results } = await run([
      { calls: [task(), task(), task(), task()] },
      { content: 'one' },
      { content: 'two' },
      { content: 'three' },
    ]);
    expect(results.map((r) => r.content).slice(0, 3)).toEqual(['one', 'two', 'three']);
    expect(results[3].isError).toBe(true);
    expect(results[3].content).toContain('Only 3 subagents');
  });

  it('forces a summary on the last step', async () => {
    const list = { calls: [{ name: 'list_dir', arguments: {} }] };
    const { requests, results } = await run([{ calls: [task()] }, list, { content: 'partial' }], {
      subagentMaxSteps: 2,
    });
    expect(requests[2].tools).toEqual([]);
    expect(JSON.stringify(requests[2].messages)).toContain('Turn limit reached');
    expect(results[0].content).toContain('partial');
    expect(results[0].subagent?.status).toBe('turn_limit');
  });

  it('adds the child tokens to the turn', async () => {
    const { events, results } = await run([{ calls: [task()] }, { content: 'sum' }, { content: 'answer' }]);
    const usage = events.flatMap((e) => (e.type === 'turn_usage' ? [e.usage] : []));
    expect(usage).toEqual([{ inputTokens: 300, outputTokens: 30 }]);
    expect(results[0].subagent).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  it('keeps permission rules and approvals inside the child', async () => {
    const write = { name: 'write_file', arguments: { path: 'b.txt', content: 'x' } };
    const denied = await run([{ calls: [task({ tools: ['write_file'] })] }, { calls: [write] }, { content: 'blocked' }], {
      rules: [{ id: '1', kind: 'path', pattern: 'b.txt', action: 'deny', createdAt: 0 }],
    });
    expect(JSON.stringify(denied.requests[2].messages)).toContain('Blocked by a workspace permission rule');
    await expect(fs.access(path.join(denied.dir, 'b.txt'))).rejects.toThrow();

    const rejected = await run([{ calls: [task({ tools: ['write_file'] })] }, { calls: [write] }, { content: 'no' }], {
      mode: 'ask',
    });
    expect(rejected.approvals.map((a) => [a.toolCall.name, a.description.startsWith('[Subagent] ')])).toEqual([
      ['write_file', true],
    ]);
    await expect(fs.access(path.join(rejected.dir, 'b.txt'))).rejects.toThrow();
  });
});

describe('subagents on the helper model', () => {
  /** `replies` are used in order; an Error makes that request fail. */
  function helper(replies: Array<Reply | Error>, maxContextTokens = 8192) {
    const seen = { asked: 0, released: 0, requests: [] as Array<{ model: string; messages: Request['messages'] }> };
    const acquireSubagentHelper: AcquireSubagentHelper = async () => {
      seen.asked++;
      const llm = {
        streamChat: async (req: { model: string; messages: Request['messages'] }) => {
          seen.requests.push({ model: req.model, messages: structuredClone(req.messages) });
          const reply = replies[seen.requests.length - 1] ?? { content: 'helper done' };
          if (reply instanceof Error) throw reply;
          return {
            content: reply.content ?? '',
            thinking: '',
            toolCalls: (reply.calls ?? []).map((c, i) => ({ id: `h${i}`, ...c })),
            finishReason: 'stop',
          };
        },
      } as unknown as LMStudioClient;
      return { llm, modelId: 'small', maxContextTokens, release: () => void seen.released++ };
    };
    return { seen, acquireSubagentHelper };
  }
  const read = { calls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] };

  it('runs a read-only child on the helper', async () => {
    const { seen, ...options } = helper([read, { content: 'found by the helper' }]);
    const { requests, results } = await run([{ calls: [task()] }, { content: 'Parent answer' }], options);
    expect(results[0].content).toBe('found by the helper');
    expect(seen.requests.map((r) => r.model)).toEqual(['small', 'small']);
    expect(requests).toHaveLength(2);
    expect(seen).toMatchObject({ asked: 1, released: 1 });
  });

  it('keeps a child that can write or run commands on the main model', async () => {
    const { seen, ...options } = helper([]);
    const { results } = await run(
      [{ calls: [task({ tools: ['read_file', 'write_file'] })] }, { content: 'main did it' }],
      options
    );
    expect(results[0].content).toBe('main did it');
    expect(seen.asked).toBe(0);
  });

  it('uses the main model when the helper is unavailable, fails or answers nothing', async () => {
    const replies = [{ calls: [task()] }, { content: 'main did it' }];
    const none = await run(replies, { acquireSubagentHelper: async () => null });
    expect(none.results[0].content).toBe('main did it');
    for (const reply of [new Error('stopped'), { content: ' ' }]) {
      const { seen, ...options } = helper([reply]);
      const { results } = await run(replies, options);
      expect(results[0].content).toBe('main did it');
      expect(results[0].subagent?.status).toBe('completed');
      expect(seen).toMatchObject({ asked: 1, released: 1 });
    }
  });

  it('goes on with the main model and the whole history when the helper stops half-way', async () => {
    const { seen, ...options } = helper([read, new Error('stopped')]);
    const { requests, results } = await run([{ calls: [task()] }, { content: 'main finished it' }], options);
    expect(results[0].content).toBe('main finished it');
    expect(JSON.stringify(requests[1].messages)).toContain('needle');
    expect(seen.released).toBe(1);
  });

  it('moves to the main model when the history outgrows the smaller context', async () => {
    const { seen, ...options } = helper([{ content: 'z'.repeat(8000), ...read }], 3000);
    const { requests, results } = await run([{ calls: [task()] }, { content: 'main finished it' }], options);
    expect(results[0].content).toBe('main finished it');
    expect(seen.requests).toHaveLength(1);
    expect(JSON.stringify(requests[1].messages)).toContain('z'.repeat(8000));
    expect(seen.released).toBe(1);
  });
});
