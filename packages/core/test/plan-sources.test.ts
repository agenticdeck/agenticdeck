import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudePlanTracker,
  normalizePlanStatus,
  planFromAgyUpdateSteps,
  planFromClaudeTodoWrite,
  runAntigravityTurn,
  runClaudeCodeTurn,
  type AgentEvent,
  type PlanItem,
} from '@local-code/core';

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-plan-'));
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

const titles = (plan: PlanItem[]) => plan.map((p) => `${p.title}:${p.status}`);

describe('plan sources', () => {
  it('normalizes statuses from every backend', () => {
    expect(normalizePlanStatus('done')).toBe('completed');
    expect(normalizePlanStatus('completed')).toBe('completed');
    expect(normalizePlanStatus('in-progress')).toBe('in_progress');
    expect(normalizePlanStatus('blocked')).toBe('blocked');
    expect(normalizePlanStatus(undefined)).toBe('pending');
  });

  it('reads Claude TodoWrite and agy update_steps lists', () => {
    expect(
      titles(
        planFromClaudeTodoWrite({
          todos: [
            { content: 'Read code', status: 'completed', activeForm: 'Reading code' },
            { content: 'Write tests', status: 'in_progress', activeForm: 'Writing tests' },
          ],
        })!
      )
    ).toEqual(['Read code:completed', 'Write tests:in_progress']);
    // Shape captured from agy 1.6.1 stream-json output
    expect(
      titles(
        planFromAgyUpdateSteps({
          steps: [
            { status: 'done', title: 'Say hi' },
            { status: 'in_progress', title: 'Say bye' },
          ],
        })!
      )
    ).toEqual(['Say hi:completed', 'Say bye:in_progress']);
    expect(planFromAgyUpdateSteps({ steps: 'nope' })).toBeNull();
  });

  it('tracks Claude TaskCreate / TaskUpdate across calls', () => {
    const t = new ClaudePlanTracker([{ id: '1', title: 'Old task', status: 'pending' }]);
    expect(t.onToolUse('TaskCreate', 'toolu_a', { subject: 'New task' })).not.toBeNull();
    expect(t.onToolResult('toolu_a', 'Task #2 created successfully: New task')).not.toBeNull();
    t.onToolUse('TaskUpdate', 'toolu_b', { taskId: '2', status: 'in_progress' });
    t.onToolUse('TaskUpdate', 'toolu_c', { taskId: '1', status: 'completed' });
    expect(titles(t.current())).toEqual(['Old task:completed', 'New task:in_progress']);
    t.onToolUse('TaskUpdate', 'toolu_d', { taskId: '1', status: 'deleted' });
    expect(t.current().map((p) => p.id)).toEqual(['2']);
    expect(t.onToolUse('TaskUpdate', 'toolu_e', { taskId: '99', status: 'completed' })).toBeNull();
    expect(t.onToolUse('Read', 'toolu_f', { file_path: 'x' })).toBeNull();
  });

  it('Claude Code runner emits and saves plan_updated from TodoWrite', async () => {
    const tmp = await makeTempDir();
    const script = await fakeCli(tmp, [
      { type: 'system', subtype: 'init', session_id: 'cs1' },
      {
        type: 'assistant',
        session_id: 'cs1',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'TodoWrite',
              input: { todos: [{ content: 'Step one', status: 'in_progress', activeForm: 'Doing one' }] },
            },
          ],
        },
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      },
      { type: 'assistant', session_id: 'cs1', message: { content: [{ type: 'text', text: 'Done.' }] } },
      { type: 'result', subtype: 'success', is_error: false, result: 'Done.' },
    ]);
    const events: AgentEvent[] = [];
    const saved: PlanItem[][] = [];
    const res = await runClaudeCodeTurn({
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
      onPlanPersist: (p) => saved.push(p),
    });
    expect(res.status).toBe('completed');
    const planEvents = events.filter((e) => e.type === 'plan_updated');
    expect(planEvents).toHaveLength(1);
    expect(saved).toEqual([[{ id: '1', title: 'Step one', status: 'in_progress' }]]);
  });

  it('Antigravity runner emits and saves plan_updated from update_steps (once per change)', async () => {
    const tmp = await makeTempDir();
    const step = (idx: number, state: string, steps: unknown[]) => ({
      event: 'step_update',
      step_update: {
        conversation_id: 'agy-1',
        step_index: idx,
        state,
        step_type: 'tool',
        tool_name: 'update_steps',
        tool_info: { name: 'update_steps', parameters: { steps }, ...(state === 'DONE' ? { output: 'OK' } : {}) },
      },
    });
    const first = [
      { status: 'in_progress', title: 'Say hi' },
      { status: 'pending', title: 'Say bye' },
    ];
    const second = [
      { status: 'done', title: 'Say hi' },
      { status: 'done', title: 'Say bye' },
    ];
    const script = await fakeCli(tmp, [
      step(1, 'ACTIVE', first),
      step(1, 'DONE', first),
      step(2, 'ACTIVE', second),
      step(2, 'DONE', second),
      {
        event: 'step_update',
        step_update: { conversation_id: 'agy-1', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'ok' },
      },
    ]);
    const events: AgentEvent[] = [];
    const saved: PlanItem[][] = [];
    const res = await runAntigravityTurn({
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
      onPlanPersist: (p) => saved.push(p),
    });
    expect(res.status).toBe('completed');
    expect(events.filter((e) => e.type === 'plan_updated')).toHaveLength(2);
    expect(saved.map(titles)).toEqual([
      ['Say hi:in_progress', 'Say bye:pending'],
      ['Say hi:completed', 'Say bye:completed'],
    ]);
  });
});
