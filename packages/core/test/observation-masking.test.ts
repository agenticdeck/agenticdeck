import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatCurrentPlanBlock,
  isMaskedObservation,
  maskOldObservations,
  OBSERVATION_MASK_KEEP_RECENT,
  storedMessagesToLLM,
} from '../src/context/context-manager.js';
import { updatePlanTool } from '../src/tools/plan-git-tools.js';
import { runAgentTurn } from '../src/agent/agent-loop.js';
import { GitService } from '../src/git/git-service.js';
import type { LMStudioClient } from '../src/llm/lmstudio-client.js';
import type { AgentEvent, LLMMessage, PlanItem, StoredMessage } from '../src/types/index.js';

const bulkyText = (label: string, lines = 40): string =>
  Array.from({ length: lines }, (_, i) => `${i + 1}: ${label} line payload ${'x'.repeat(25)}`).join('\n');

function toolPair(
  idx: number,
  turnId: string,
  name: string,
  args: Record<string, unknown>,
  content: string,
  extra: Partial<StoredMessage> = {}
): StoredMessage[] {
  const callId = `tc_${idx}`;
  return [
    {
      id: `a_${idx}`,
      sessionId: 's',
      turnId,
      role: 'assistant',
      content: '',
      toolCalls: [{ id: callId, name, arguments: args }],
      createdAt: idx * 2,
    },
    {
      id: `t_${idx}`,
      sessionId: 's',
      turnId,
      role: 'tool',
      toolCallId: callId,
      toolName: name,
      content,
      createdAt: idx * 2 + 1,
      ...extra,
    },
  ];
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('maskOldObservations', () => {
  it('masks bulky tool outputs older than the most recent 6 tool messages', () => {
    const history: StoredMessage[] = [
      { id: 'u1', sessionId: 's', turnId: 't1', role: 'user', content: 'start', createdAt: 0 },
    ];
    for (let i = 1; i <= 8; i++) {
      history.push(
        ...toolPair(i, 't1', 'read_file', { path: `src/file${i}.ts` }, bulkyText(`f${i}`, 30), {
          filePath: `src/file${i}.ts`,
        })
      );
    }

    const res = maskOldObservations(history);
    expect(res.maskedCount).toBe(8 - OBSERVATION_MASK_KEEP_RECENT);
    expect(res.savedChars).toBeGreaterThan(0);

    const toolMsgs = res.messages.filter((m) => m.role === 'tool');
    expect(isMaskedObservation(toolMsgs[0].content)).toBe(true);
    expect(isMaskedObservation(toolMsgs[1].content)).toBe(true);
    expect(toolMsgs[0].content).toContain('read_file on src/file1.ts');
    expect(toolMsgs[0].content).toContain('30 lines');
    expect(toolMsgs[0].content).toContain('chars');
    expect(toolMsgs[0].content).toContain('re-read if needed');

    // Most recent 6 tool messages remain intact
    for (let i = 2; i < toolMsgs.length; i++) {
      expect(isMaskedObservation(toolMsgs[i].content)).toBe(false);
    }

    // Original input array/objects are never mutated
    const origTool0 = history.find((m) => m.id === 't_1')!;
    expect(isMaskedObservation(origTool0.content)).toBe(false);

    // Idempotent on second pass
    const second = maskOldObservations(res.messages);
    expect(second.maskedCount).toBe(0);
    expect(second.savedChars).toBe(0);
  });

  it('preserves command target and overflow log path in masked placeholders', () => {
    const logPath = '/tmp/local_code_logs/s/run_command_12345.log';
    const cmdOutput =
      bulkyText('test output', 35) +
      `\n\n... [5000 characters truncated. Full output saved to: ${logPath}] ...`;
    const history: StoredMessage[] = [
      ...toolPair(1, 't1', 'run_command', { command: 'pnpm test --run' }, cmdOutput),
      ...Array.from({ length: 6 }, (_, i) =>
        toolPair(i + 2, 't1', 'read_file', { path: `a${i}.ts` }, 'short')
      ).flat(),
    ];

    const res = maskOldObservations(history);
    expect(res.maskedCount).toBe(1);
    const masked = res.messages.find((m) => m.id === 't_1')!;
    expect(masked.content).toContain('run_command `pnpm test --run`');
    expect(masked.content).toContain(`full output: ${logPath}`);
    expect(masked.content).toContain('re-run if needed');
  });

  it('keeps error results, small outputs (<=600 chars), and the latest update_plan intact', () => {
    const bigPlan = `[Current Plan]\n${Array.from({ length: 20 }, (_, i) => `- [pending] (p${i}) Step description ${'z'.repeat(20)}`).join('\n')}`;
    const history: StoredMessage[] = [
      ...toolPair(1, 't1', 'run_command', { command: 'tsc' }, bulkyText('error', 30), { isError: true }),
      ...toolPair(2, 't1', 'read_file', { path: 'small.ts' }, 'x'.repeat(600), { filePath: 'small.ts' }),
      ...toolPair(3, 't1', 'update_plan', { items: [] }, bigPlan),
      ...toolPair(4, 't1', 'read_file', { path: 'old-ok.ts' }, bulkyText('ok', 30), { filePath: 'old-ok.ts' }),
      ...Array.from({ length: 6 }, (_, i) =>
        toolPair(i + 5, 't1', 'read_file', { path: `r${i}.ts` }, 'short')
      ).flat(),
    ];

    const res = maskOldObservations(history);
    expect(res.maskedCount).toBe(1);
    expect(isMaskedObservation(res.messages.find((m) => m.id === 't_1')!.content)).toBe(false);
    expect(isMaskedObservation(res.messages.find((m) => m.id === 't_2')!.content)).toBe(false);
    expect(isMaskedObservation(res.messages.find((m) => m.id === 't_3')!.content)).toBe(false);
    expect(isMaskedObservation(res.messages.find((m) => m.id === 't_4')!.content)).toBe(true);
  });

  it('protects active-turn tool outputs unless includeActiveTurn is true', () => {
    const history: StoredMessage[] = [
      ...toolPair(1, 't1', 'read_file', { path: 'prev.ts' }, bulkyText('prev', 30), { filePath: 'prev.ts' }),
      ...toolPair(2, 't2', 'read_file', { path: 'cur.ts' }, bulkyText('cur', 30), { filePath: 'cur.ts' }),
      ...Array.from({ length: 6 }, (_, i) =>
        toolPair(i + 3, 't2', 'read_file', { path: `r${i}.ts` }, 'short')
      ).flat(),
    ];

    const guarded = maskOldObservations(history, { activeTurnId: 't2' });
    expect(guarded.maskedCount).toBe(1);
    expect(isMaskedObservation(guarded.messages.find((m) => m.id === 't_1')!.content)).toBe(true);
    expect(isMaskedObservation(guarded.messages.find((m) => m.id === 't_2')!.content)).toBe(false);

    const allowed = maskOldObservations(guarded.messages, { activeTurnId: 't2', includeActiveTurn: true });
    expect(allowed.maskedCount).toBe(1);
    expect(isMaskedObservation(allowed.messages.find((m) => m.id === 't_2')!.content)).toBe(true);
  });

  it('parses file path from read_file output header when filePath and tool call hint are absent', () => {
    const history: StoredMessage[] = [
      {
        id: 't_raw',
        sessionId: 's',
        turnId: 't1',
        role: 'tool',
        toolCallId: 'missing',
        toolName: 'read_file',
        content: `File: src/foo.ts (180 lines)\n${bulkyText('body', 30)}`,
        createdAt: 1,
      },
      ...Array.from({ length: 6 }, (_, i) =>
        toolPair(i + 2, 't1', 'read_file', { path: `r${i}.ts` }, 'short')
      ).flat(),
    ];

    const res = maskOldObservations(history);
    expect(res.maskedCount).toBe(1);
    expect(res.messages[0].content).toContain('read_file on src/foo.ts');
  });
});

describe('agent loop observation masking before compaction', () => {
  it('masks old observations at >=58% usage and avoids compactHistory when masking frees enough room', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-mask-'));
    tempDirs.push(dir);

    const history: StoredMessage[] = [
      { id: 'u0', sessionId: 's', turnId: 't1', role: 'user', content: 'Inspect files', createdAt: 0 },
    ];
    for (let i = 1; i <= 4; i++) {
      history.push(
        ...toolPair(i, 't1', 'read_file', { path: `src/big${i}.ts` }, bulkyText(`big${i}`, 60), {
          filePath: `src/big${i}.ts`,
        })
      );
    }
    for (let i = 5; i <= 10; i++) {
      history.push(...toolPair(i, 't1', 'read_file', { path: `src/s${i}.ts` }, 'ok'));
    }
    history.push({ id: 'u1', sessionId: 's', turnId: 't2', role: 'user', content: 'Now summarize', createdAt: 99 });

    let capturedMessages: LLMMessage[] = [];
    const llm = {
      streamChat: async (params: { messages: LLMMessage[] }) => {
        capturedMessages = params.messages;
        return { content: 'done', thinking: '', toolCalls: [], finishReason: 'stop' };
      },
    } as unknown as LMStudioClient;

    const events: AgentEvent[] = [];
    await runAgentTurn({
      llm,
      model: 'm',
      // Chosen so raw history crosses 58% (and even 72% is avoidable once bulky tool outputs are masked)
      maxContextTokens: 4800,
      workspacePath: dir,
      sessionId: 's',
      turnId: 't2',
      approvalMode: 'auto-all',
      history,
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
      requestApproval: async (r) => ({ approvalId: r.approvalId, approved: true }),
    });

    expect(events.some((e) => e.type === 'compaction')).toBe(false);
    const toolMsgs = capturedMessages.filter((m) => m.role === 'tool');
    expect(toolMsgs.slice(0, 4).every((m) => typeof m.content === 'string' && isMaskedObservation(m.content))).toBe(
      true
    );
    expect(toolMsgs.slice(4).every((m) => m.content === 'ok')).toBe(true);
  });

  it('falls back to compactHistory when masking alone still exceeds 72%', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-mask-compact-'));
    tempDirs.push(dir);

    const history: StoredMessage[] = [];
    for (let i = 1; i <= 10; i++) {
      history.push({
        id: `u${i}`,
        sessionId: 's',
        turnId: `t${i}`,
        role: 'user',
        content: `User context ${i} ${'a'.repeat(1100)}`,
        createdAt: i * 2,
      });
      history.push({
        id: `a${i}`,
        sessionId: 's',
        turnId: `t${i}`,
        role: 'assistant',
        content: `Reply ${i} ${'b'.repeat(1100)}`,
        createdAt: i * 2 + 1,
      });
    }

    const llm = {
      streamChat: async () => ({ content: 'done', thinking: '', toolCalls: [], finishReason: 'stop' }),
    } as unknown as LMStudioClient;

    const events: AgentEvent[] = [];
    let compactedSummary = '';
    await runAgentTurn({
      llm,
      model: 'm',
      maxContextTokens: 4000,
      workspacePath: dir,
      sessionId: 's',
      turnId: 't11',
      approvalMode: 'auto-all',
      history,
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
      onCompactionPersist: (summary) => {
        compactedSummary = summary;
      },
      requestApproval: async (r) => ({ approvalId: r.approvalId, approved: true }),
    });

    expect(events.some((e) => e.type === 'compaction')).toBe(true);
    expect(compactedSummary).toContain('User: User context 1');
  });
});

describe('plan reminder & update_plan checklist', () => {
  const samplePlan: PlanItem[] = [
    { id: '1', title: 'Read files', status: 'completed' },
    { id: '2', title: 'Edit code', status: 'in_progress' },
  ];

  it('returns the formatted [Current Plan] checklist from update_plan tool result', async () => {
    let saved: PlanItem[] | undefined;
    const result = await updatePlanTool.execute(
      { items: samplePlan },
      {
        workspacePath: '/tmp',
        sessionId: 's',
        turnId: 't',
        overflowDir: '/tmp',
        git: new GitService(),
        onPlanUpdated: (plan) => {
          saved = plan;
        },
      },
      'call_plan_1'
    );

    expect(saved).toEqual(samplePlan);
    expect(result.content).toContain('[Current Plan]');
    expect(result.content).toContain(formatCurrentPlanBlock(samplePlan));
    expect(result.content).toContain('- [completed] (1) Read files');
    expect(result.content).toContain('- [in_progress] (2) Edit code');
  });

  it('handles empty plan updates cleanly', async () => {
    const result = await updatePlanTool.execute(
      { items: [] },
      {
        workspacePath: '/tmp',
        sessionId: 's',
        turnId: 't',
        overflowDir: '/tmp',
        git: new GitService(),
      },
      'call_plan_empty'
    );

    expect(result.content).toBe('Plan cleared (0 items).');
    expect(result.content).not.toContain('[Current Plan]');
  });

  it('keeps [Current Plan] on step 1 user message without mutating earlier messages on tool steps', () => {
    const step1 = storedMessagesToLLM(
      [{ id: 'u1', sessionId: 's', turnId: 't1', role: 'user', content: 'Build it', createdAt: 1 }],
      { plan: samplePlan }
    );
    expect(step1[step1.length - 1].role).toBe('user');
    expect(step1[step1.length - 1].content).toContain('[Current Plan]');

    const step2 = storedMessagesToLLM(
      [
        { id: 'u1', sessionId: 's', turnId: 't1', role: 'user', content: 'Build it', createdAt: 1 },
        ...toolPair(1, 't1', 'update_plan', { items: samplePlan }, `Plan updated (2 items).\n\n${formatCurrentPlanBlock(samplePlan)}`),
      ],
      { plan: samplePlan }
    );
    // Earlier user message stays unmutated; active checklist lives in update_plan's tool result
    const userMsg = step2.find((m) => m.role === 'user');
    expect(userMsg?.content).toBe('Build it');
    const lastMsg = step2[step2.length - 1];
    expect(lastMsg.role).toBe('tool');
    expect(lastMsg.content).toContain('[Current Plan]');
  });
});
