import { describe, expect, it } from 'vitest';
import {
  activityStateLabel,
  contextLevel,
  formatCompactTokensPill,
  formatCost,
  formatElapsed,
  formatTokens,
  formatTurnUsage,
  sidebarSessionStatus,
  sumTurnUsage,
  upsertTurnUsage,
} from '../src/utils/turn-usage';
import type { ActivityEntry, TurnUsageRecord } from '../src/types';

describe('turn usage formatting', () => {
  it('formats token counts and costs compactly', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(12_345)).toBe('12.3k');
    expect(formatTokens(2000)).toBe('2k');
    expect(formatTokens(250_000)).toBe('250k');
    expect(formatTokens(2_500_000)).toBe('2.5M');
    expect(formatCost(0.0042)).toBe('$0.0042');
    expect(formatCost(1.234)).toBe('$1.23');
  });

  it('builds the line under a reply', () => {
    expect(formatTurnUsage({ inputTokens: 12_300, cachedInputTokens: 10_000, outputTokens: 850, costUsd: 0.04 })).toBe(
      '12.3k in (10k cached) · 850 out · $0.04'
    );
    // agy reports only output; local servers without usage are estimates
    expect(formatTurnUsage({ inputTokens: 0, outputTokens: 42 })).toBe('42 out');
    expect(formatTurnUsage({ inputTokens: 900, outputTokens: 30, estimated: true })).toBe('≈ 900 in · 30 out');
  });

  it('sums a chat and replaces a turn on a repeated event', () => {
    const rec = (turnId: string, extra: Partial<TurnUsageRecord> = {}): TurnUsageRecord => ({
      sessionId: 's',
      turnId,
      inputTokens: 100,
      outputTokens: 10,
      createdAt: 1,
      ...extra,
    });
    const total = sumTurnUsage([rec('a', { costUsd: 0.1, cachedInputTokens: 50 }), rec('b')]);
    expect(total).toEqual({ inputTokens: 200, outputTokens: 20, costUsd: 0.1, cachedInputTokens: 50, turns: 2 });
    expect(sumTurnUsage([rec('a')]).costUsd).toBeUndefined();

    const list = upsertTurnUsage([rec('a')], rec('b'));
    expect(list.map((r) => r.turnId)).toEqual(['a', 'b']);
    expect(upsertTurnUsage(list, rec('a', { outputTokens: 99 }))[0].outputTokens).toBe(99);
  });

  it('labels activity rows', () => {
    const e: ActivityEntry = {
      sessionId: 's',
      title: 't',
      backend: 'claude-code',
      workspaceId: 'w',
      workspaceName: 'Repo',
      branch: 'work',
      turnId: 'x',
      startedAt: 0,
      waitingForApproval: false,
    };
    expect(activityStateLabel(e)).toBe('Running');
    expect(activityStateLabel({ ...e, waitingForApproval: true, approvalTool: 'Bash' })).toBe('Waiting for approval: Bash');
    expect(sidebarSessionStatus({ running: false, waitingForApproval: false })).toBe('idle');
    expect(sidebarSessionStatus({ running: false, waitingForApproval: true })).toBe('idle');
    expect(sidebarSessionStatus({ running: true, waitingForApproval: false })).toBe('running');
    expect(sidebarSessionStatus({ running: true, waitingForApproval: true })).toBe('action-required');
    expect(formatElapsed(45_000)).toBe('45s');
    expect(formatElapsed(185_000)).toBe('3m 05s');
    expect(formatElapsed(3_720_000)).toBe('1h 02m');
  });

  it('classifies context fill levels and formats compact pill labels', () => {
    expect(contextLevel(0)).toBe('ok');
    expect(contextLevel(64)).toBe('ok');
    expect(contextLevel(65)).toBe('warn');
    expect(contextLevel(84)).toBe('warn');
    expect(contextLevel(85)).toBe('danger');
    expect(contextLevel(100)).toBe('danger');

    expect(formatCompactTokensPill(null, null)).toBe('');
    expect(
      formatCompactTokensPill(
        { estimatedTokens: 12_340, maxTokens: 32_768, ratio: 0.3766, compactedCount: 0 },
        { inputTokens: 20_000, outputTokens: 1_000, turns: 2 }
      )
    ).toBe('12.3k · 38%');
    expect(
      formatCompactTokensPill(null, {
        inputTokens: 2_500_000,
        cachedInputTokens: 2_400_000,
        outputTokens: 31_400,
        costUsd: 1.25,
        turns: 14,
      })
    ).toBe('2.5M tok');
    expect(
      formatCompactTokensPill(null, { inputTokens: 0, outputTokens: 850, turns: 1 })
    ).toBe('850 out');
    expect(
      formatCompactTokensPill(null, { inputTokens: 900, outputTokens: 100, estimated: true, turns: 1 })
    ).toBe('≈ 1k tok');
  });
});
