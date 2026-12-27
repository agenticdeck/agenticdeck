import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  antigravityModelHasEmbeddedEffort,
  buildAntigravityInvocation,
  buildAntigravitySideQuestionArgs,
  buildClaudeCodeInvocation,
  ContextOverflowError,
  LMStudioClient,
  parseAntigravityUsage,
  parseClaudeRateLimitEvent,
  storedMessagesToLLM,
} from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

const OVERFLOW_SSE =
  'event: error\ndata: {"error":{"message":"Engine protocol predict request returned 400: {\\"error\\":{\\"code\\":400,\\"message\\":\\"request (8335 tokens) exceeds the available context size (8192 tokens), try increasing it\\",\\"type\\":\\"exceed_context_size_error\\",\\"n_prompt_tokens\\":8335,\\"n_ctx\\":8192}}"}}\n\n';

/** Mock LM Studio: `mode` decides how chat completions respond; request bodies are recorded. */
async function startMockLlm(mode: { current: 'overflow' | 'empty' | 'ok' }) {
  const bodies: Array<Record<string, unknown>> = [];
  mockLlm = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 8192, max_context_length: 262144 }] }));
      return;
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      bodies.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (mode.current === 'overflow') res.end(OVERFLOW_SSE);
      else if (mode.current === 'empty') res.end('data: [DONE]\n\n');
      else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello!' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      }
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`, bodies };
}

describe('LM Studio errors, thinking control & usage meter', () => {
  it('turns an in-stream context overflow into a readable ContextOverflowError', async () => {
    const { url } = await startMockLlm({ current: 'overflow' });
    const client = new LMStudioClient({ baseUrl: url });
    const err = await client.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(ContextOverflowError);
    expect(err.message).toContain('needs 8,335 tokens but the model is loaded with only 8,192');
    expect(err.message).toContain('Context Length');
  });

  it('reports errors as turn_error, never stores empty replies, and sends reasoning_effort when thinking is off', async () => {
    const mode = { current: 'overflow' as 'overflow' | 'empty' | 'ok' };
    const llm = await startMockLlm(mode);
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-think-'));
    tmpDirs.push(repo);
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llm.url }) });
    const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: repo }) })).json()) as { workspace: { id: string } };
    const { session } = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id }) })).json()) as { session: { id: string } };

    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    await new Promise((r) => ws.on('open', r));
    const runTurn = async () => {
      const finished = new Promise<{ type: string; error?: string }>((resolve) => {
        const onMsg = (raw: WebSocket.RawData) => {
          const e = JSON.parse(raw.toString());
          if (e.sessionId === session.id && (e.type === 'turn_complete' || e.type === 'turn_error')) {
            ws.off('message', onMsg);
            resolve(e);
          }
        };
        ws.on('message', onMsg);
      });
      await fetch(`${base}/api/sessions/${session.id}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'hi' }) });
      const evt = await finished;
      await new Promise((r) => setTimeout(r, 50));
      return evt;
    };
    const assistantMessages = async () => {
      const { messages } = (await (await fetch(`${base}/api/sessions/${session.id}/messages`)).json()) as { messages: Array<{ role: string }> };
      return messages.filter((m) => m.role === 'assistant');
    };

    // 1. Context overflow → clear error with token breakdown, nothing stored
    const overflow = await runTurn();
    expect(overflow.type).toBe('turn_error');
    expect(overflow.error).toContain('loaded with only 8,192');
    expect(overflow.error).toContain('Estimated breakdown: system prompt');
    expect(await assistantMessages()).toHaveLength(0);

    // 2. Silent empty stream → error, still nothing stored
    mode.current = 'empty';
    const empty = await runTurn();
    expect(empty.type).toBe('turn_error');
    expect(empty.error).toContain('empty reply');
    expect(await assistantMessages()).toHaveLength(0);

    // 3. Thinking off → reasoning_effort: 'none'; default → field omitted
    mode.current = 'ok';
    await fetch(`${base}/api/sessions/${session.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ thinkingMode: 'none' }) });
    expect((await runTurn()).type).toBe('turn_complete');
    const last = llm.bodies[llm.bodies.length - 1];
    expect(last.reasoning_effort).toBe('none');
    // The three "hi" prompts are merged into one user message so roles keep alternating
    const roles = (last.messages as Array<{ role: string }>).map((m) => m.role);
    expect(roles).toEqual(['system', 'user']);
    expect(await assistantMessages()).toHaveLength(1);

    await fetch(`${base}/api/sessions/${session.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ thinkingMode: 'default' }) });
    await runTurn();
    expect('reasoning_effort' in llm.bodies[llm.bodies.length - 1]).toBe(false);
    ws.close();
  });

  it('skips empty assistant messages left by older builds when building the prompt', () => {
    const msgs = storedMessagesToLLM(
      [
        { id: '1', sessionId: 's', turnId: 't1', role: 'user', content: 'hi', createdAt: 1 },
        { id: '2', sessionId: 's', turnId: 't1', role: 'assistant', content: '', createdAt: 2 },
        { id: '3', sessionId: 's', turnId: 't2', role: 'user', content: 'hi again', createdAt: 3 },
      ],
      { systemPrompt: 'sys' }
    );
    expect(msgs).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi\n\nhi again' },
    ]);
  });

  it('passes --effort to the CLIs and omits it for Antigravity models that embed an effort suffix', () => {
    expect(buildClaudeCodeInvocation({ prompt: 'x', approvalMode: 'ask', effort: 'low', interactivePermissions: false }).args.join(' ')).toContain('--effort low');
    expect(buildAntigravityInvocation({ prompt: 'x', approvalMode: 'ask', effort: 'none' }).args.join(' ')).toContain('--effort none');
    expect(buildAntigravityInvocation({ prompt: 'x', approvalMode: 'ask', model: 'gemini-pro-orchestrator', effort: 'low' }).args.join(' ')).toContain('--effort low');
    expect(buildAntigravityInvocation({ prompt: 'x', approvalMode: 'ask', model: 'gemini-4-neon-high', effort: 'low' }).args).not.toContain('--effort');
    expect(buildAntigravityInvocation({ prompt: 'x', approvalMode: 'ask', model: 'gemini-4-neon-xhigh', effort: 'high' }).args).not.toContain('--effort');
    expect(buildAntigravitySideQuestionArgs({ prompt: 'x', model: 'gemini-4-neon-high', effort: 'low' })).not.toContain('--effort');
    expect(buildAntigravitySideQuestionArgs({ prompt: 'x', model: 'gemini-pro-orchestrator', effort: 'low' }).join(' ')).toContain('--effort low');
    expect(antigravityModelHasEmbeddedEffort('gemini-4-neon-high')).toBe(true);
    expect(antigravityModelHasEmbeddedEffort('claude-opus-5-5-low')).toBe(true);
    expect(antigravityModelHasEmbeddedEffort('gemini-pro-orchestrator-neon')).toBe(false);
    expect(buildAntigravityInvocation({ prompt: 'x', approvalMode: 'ask' }).args).not.toContain('--effort');
  });

  it('parses Claude rate_limit_event and `agy usage` output into usage windows', () => {
    const claude = parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 0.58, resetsAt: 1797545400, status: 'allowed' },
          seven_day: { utilization: 0.21, resetsAt: 1797966000, status: 'allowed' },
        },
      },
    });
    expect(claude).toEqual([
      { group: 'Claude', label: '5-hour limit', usedPercent: 58, resetsAt: new Date(1797545400000).toISOString(), status: 'allowed' },
      { group: 'Claude', label: 'Weekly limit', usedPercent: 21, resetsAt: new Date(1797966000000).toISOString(), status: 'allowed' },
    ]);

    const agy = parseAntigravityUsage(
      'Gemini Models\tWeekly Limit Remaining\t52%\t2026-12-23T18:17:03Z\r\n' +
        'Gemini Models\tFive Hour Limit Remaining\t5%\t2026-12-17T21:10:57Z\n' +
        'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-12-17T23:22:00Z\n'
    );
    expect(agy.map((w) => [w.group, w.label, w.usedPercent])).toEqual([
      ['Gemini Models', 'Weekly Limit', 48],
      ['Gemini Models', '5-hour Limit', 95],
      ['Claude and GPT models', '5-hour Limit', 100],
    ]);
  });
});
