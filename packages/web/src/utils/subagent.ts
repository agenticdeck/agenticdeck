import type { SubagentRun } from '../types';

const STATUS_LABELS: Record<SubagentRun['status'], string> = {
  running: 'running',
  completed: 'done',
  turn_limit: 'turn limit',
  error: 'error',
  aborted: 'stopped',
};

export function subagentStatusLabel(status: SubagentRun['status']): string {
  return STATUS_LABELS[status] ?? status;
}

/** "3 tool calls · 4.2k tokens" for the card header. */
export function subagentTotals(run: SubagentRun): string {
  const calls = `${run.calls.length} tool ${run.calls.length === 1 ? 'call' : 'calls'}`;
  const tokens = run.inputTokens + run.outputTokens;
  if (tokens <= 0) return calls;
  return `${calls} · ${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tokens`;
}
