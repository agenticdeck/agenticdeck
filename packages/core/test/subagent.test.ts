import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SUBAGENTS_PER_TURN,
  runAgentTurn,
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
  options: { mode?: 'ask' | 'auto-all'; rules?: PermissionRule[]; subagentMaxSteps?: number; approve?: boolean } = {}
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
