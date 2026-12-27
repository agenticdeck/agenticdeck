import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runAntigravityTurn,
  runClaudeCodeTurn,
  TurnUsageTracker,
  usageFromClaudeResult,
  type AgentEvent,
} from '@local-code/core';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-usage-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

/** Writes a fake CLI that prints the given JSON lines and exits. */
async function fakeCli(dir: string, lines: unknown[]): Promise<string> {
  const script = path.join(dir, 'fake-cli.cjs');
  const body = lines.map((l) => `process.stdout.write(${JSON.stringify(JSON.stringify(l) + '\n')});`);
  await fs.writeFile(script, body.join('\n') + '\nprocess.exit(0);\n', 'utf8');
  return script;
}

describe('turn usage', () => {
  it('sends turn_usage once, just before the first final event', () => {
    const tracker = new TurnUsageTracker();
    const out: AgentEvent[] = [];
    const emit = tracker.wrap((e) => out.push(e));
    tracker.add({ inputTokens: 100, outputTokens: 10 });
    tracker.add({ inputTokens: 150, outputTokens: 5, estimated: true });
    emit({ type: 'text_delta', sessionId: 's', turnId: 't', delta: 'x' });
    emit({ type: 'turn_complete', sessionId: 's', turnId: 't', status: 'completed' });
    emit({ type: 'turn_error', sessionId: 's', turnId: 't', error: 'late' });
    expect(out.map((e) => e.type)).toEqual(['text_delta', 'turn_usage', 'turn_complete', 'turn_error']);
    const usage = out.find((e) => e.type === 'turn_usage');
    expect(usage).toMatchObject({ usage: { inputTokens: 250, outputTokens: 15, estimated: true } });
  });

  it('uses live output counts for stopped turns and sends nothing when no tokens were used', () => {
    const stopped = new TurnUsageTracker();
    const out: AgentEvent[] = [];
    const emit = stopped.wrap((e) => out.push(e));
    emit({ type: 'stream_progress', sessionId: 's', turnId: 't', outputTokens: 40 });
    emit({ type: 'turn_complete', sessionId: 's', turnId: 't', status: 'aborted' });
    expect(out.find((e) => e.type === 'turn_usage')).toMatchObject({ usage: { inputTokens: 0, outputTokens: 40 } });

    const empty: AgentEvent[] = [];
    new TurnUsageTracker().wrap((e) => empty.push(e))({ type: 'turn_error', sessionId: 's', turnId: 't', error: 'x' });
    expect(empty.map((e) => e.type)).toEqual(['turn_error']);
  });

  it('reads tokens and cost from a Claude result event', () => {
    expect(
      usageFromClaudeResult({
        type: 'result',
        total_cost_usd: 0.0421,
        usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 5000, output_tokens: 250 },
      })
    ).toEqual({ inputTokens: 5312, outputTokens: 250, cachedInputTokens: 5000, costUsd: 0.0421 });
    expect(usageFromClaudeResult({ type: 'result', result: 'ok' })).toBeNull();
  });

  it('Claude Code runner reports the result event usage and cost', async () => {
    const tmp = await makeTempDir();
    const script = await fakeCli(tmp, [
      { type: 'system', subtype: 'init', session_id: 'cs1' },
      { type: 'assistant', session_id: 'cs1', message: { content: [{ type: 'text', text: 'Done.' }] } },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        total_cost_usd: 0.25,
        usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 400 },
      },
    ]);
    const events: AgentEvent[] = [];
    await runClaudeCodeTurn({
      prompt: 'go',
      workspacePath: tmp,
      sessionId: 's1',
      turnId: 't1',
      approvalMode: 'full-auto',
      binaryOverride: process.execPath,
      argsOverride: [script],
      skipAuthCheck: true,
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
    });
    const types = events.map((e) => e.type);
    expect(types.indexOf('turn_usage')).toBe(types.indexOf('turn_complete') - 1);
    expect(events.find((e) => e.type === 'turn_usage')).toMatchObject({
      usage: { inputTokens: 10_000, cachedInputTokens: 9000, outputTokens: 400, costUsd: 0.25 },
    });
  });

  it('Antigravity runner reports its output tokens', async () => {
    const tmp = await makeTempDir();
    const script = await fakeCli(tmp, [
      {
        event: 'step_update',
        step_update: {
          conversation_id: 'agy-1',
          step_index: 0,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Hi',
          usage: { output_tokens: 30, thinking_tokens: 12 },
        },
      },
      { event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: 'Hi' } },
    ]);
    const events: AgentEvent[] = [];
    await runAntigravityTurn({
      prompt: 'go',
      workspacePath: tmp,
      sessionId: 's2',
      turnId: 't2',
      approvalMode: 'full-auto',
      binaryOverride: process.execPath,
      argsOverride: [script],
      skipAuthCheck: true,
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
    });
    expect(events.find((e) => e.type === 'turn_usage')).toMatchObject({ usage: { inputTokens: 0, outputTokens: 42 } });
  });
});
