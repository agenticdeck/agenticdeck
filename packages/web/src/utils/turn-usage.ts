import type { ActivityEntry, ContextUsage, TurnUsage, TurnUsageRecord } from '../types';

/** 950 → "950", 12_345 → "12.3k", 2_500_000 → "2.5M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${trim(n / 1000)}k`;
  return `${trim(n / 1_000_000)}M`;
}

function trim(v: number): string {
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
}

/** "$0.0123" under a cent, else "$1.23". */
export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** "8.4 tok/s", "512 tok/s". */
function formatSpeed(tps: number): string {
  return `${tps < 100 ? tps.toFixed(1).replace(/\.0$/, '') : Math.round(tps)} tok/s`;
}

/** One line for under a reply: "12.3k in (10k cached) · 850 out · $0.04". Estimates get a "≈". */
export function formatTurnUsage(u: TurnUsage): string {
  const parts: string[] = [];
  if (u.inputTokens > 0) {
    parts.push(
      `${formatTokens(u.inputTokens)} in` +
        (u.cachedInputTokens ? ` (${formatTokens(u.cachedInputTokens)} cached)` : '')
    );
  }
  parts.push(`${formatTokens(u.outputTokens)} out`);
  if (u.costUsd !== undefined) parts.push(formatCost(u.costUsd));
  if (u.promptTokensPerSecond !== undefined) parts.push(`read ${formatSpeed(u.promptTokensPerSecond)}`);
  if (u.outputTokensPerSecond !== undefined) parts.push(`write ${formatSpeed(u.outputTokensPerSecond)}`);
  if (u.draftAcceptance !== undefined) parts.push(`${Math.round(u.draftAcceptance * 100)}% draft accepted`);
  return `${u.estimated ? '≈ ' : ''}${parts.join(' · ')}`;
}

/** Totals for a chat; cost only when at least one turn reported it. */
export function sumTurnUsage(records: TurnUsage[]): TurnUsage & { turns: number } {
  const total: TurnUsage & { turns: number } = { inputTokens: 0, outputTokens: 0, turns: records.length };
  let cached = 0;
  for (const r of records) {
    total.inputTokens += r.inputTokens;
    total.outputTokens += r.outputTokens;
    cached += r.cachedInputTokens ?? 0;
    if (r.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + r.costUsd;
    if (r.estimated) total.estimated = true;
  }
  if (cached > 0) total.cachedInputTokens = cached;
  return total;
}

/** Adds or replaces one turn's record (a live `turn_usage` event). */
export function upsertTurnUsage(list: TurnUsageRecord[], rec: TurnUsageRecord): TurnUsageRecord[] {
  const i = list.findIndex((r) => r.turnId === rec.turnId);
  if (i === -1) return [...list, rec];
  const next = list.slice();
  next[i] = rec;
  return next;
}

/** "45s", "3m 05s", "1h 02m" since a turn started. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Board label for a chat's state. */
export function activityStateLabel(e: ActivityEntry): string {
  if (!e.waitingForApproval) return 'Running';
  return e.approvalTool ? `Waiting for approval: ${e.approvalTool}` : 'Waiting for approval';
}

/** Sidebar status indicator for a chat row: Action required replaces the spinner while waiting for approval. */
export function sidebarSessionStatus(session: {
  running?: boolean;
  waitingForApproval?: boolean;
}): 'idle' | 'running' | 'action-required' {
  if (!session.running) return 'idle';
  return session.waitingForApproval ? 'action-required' : 'running';
}

/** Severity bucket for context fill percentage (green / yellow / red). */
export function contextLevel(pct: number): 'ok' | 'warn' | 'danger' {
  if (pct >= 85) return 'danger';
  if (pct >= 65) return 'warn';
  return 'ok';
}

/** Compact pill text for the composer's context & tokens meter. */
export function formatCompactTokensPill(
  contextUsage: ContextUsage | null,
  chatTotal: (TurnUsage & { turns: number }) | null
): string {
  if (contextUsage) {
    const pct = Math.max(0, Math.min(100, Math.round(contextUsage.ratio * 100)));
    return `${formatTokens(contextUsage.estimatedTokens)} · ${pct}%`;
  }
  if (!chatTotal) return '';
  const prefix = chatTotal.estimated ? '≈ ' : '';
  if (chatTotal.inputTokens === 0 && chatTotal.outputTokens > 0) {
    return `${prefix}${formatTokens(chatTotal.outputTokens)} out`;
  }
  const total = chatTotal.inputTokens + chatTotal.outputTokens;
  return `${prefix}${formatTokens(total)} tok`;
}
