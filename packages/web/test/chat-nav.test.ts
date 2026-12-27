import { describe, expect, it } from 'vitest';
import type { JobChain } from '../src/types';
import {
  EMPTY_CHAT_NAV,
  alertFromChainTransition,
  bellTooltip,
  canGoBack,
  canGoForward,
  clearChatAlert,
  formatAlertAge,
  makeChatAlert,
  mergeLiveAlerts,
  peekBackChatNav,
  peekForwardChatNav,
  pruneChatAlerts,
  pruneChatNav,
  pushChatNav,
  stepChatNav,
  upsertChatAlert,
} from '../src/utils/chat-nav';

describe('Chat navigation history', () => {
  it('pushes visits, skips consecutive duplicates, and steps back and forward', () => {
    let nav = EMPTY_CHAT_NAV;
    expect(canGoBack(nav)).toBe(false);
    expect(canGoForward(nav)).toBe(false);

    nav = pushChatNav(nav, 'a');
    nav = pushChatNav(nav, 'a');
    nav = pushChatNav(nav, 'b');
    nav = pushChatNav(nav, 'c');
    expect(nav).toEqual({ entries: ['a', 'b', 'c'], index: 2 });
    expect(canGoBack(nav)).toBe(true);
    expect(canGoForward(nav)).toBe(false);
    expect(peekBackChatNav(nav)).toBe('b');

    const back1 = stepChatNav(nav, -1);
    expect(back1.sessionId).toBe('b');
    expect(canGoBack(back1.history)).toBe(true);
    expect(canGoForward(back1.history)).toBe(true);
    expect(peekBackChatNav(back1.history)).toBe('a');
    expect(peekForwardChatNav(back1.history)).toBe('c');

    const fwd1 = stepChatNav(back1.history, 1);
    expect(fwd1.sessionId).toBe('c');
    expect(canGoForward(fwd1.history)).toBe(false);

    // Navigating to a new chat from the middle drops forward entries
    const branched = pushChatNav(back1.history, 'd');
    expect(branched).toEqual({ entries: ['a', 'b', 'd'], index: 2 });
    expect(canGoForward(branched)).toBe(false);
  });

  it('caps history length and keeps cursor at the end', () => {
    let nav = EMPTY_CHAT_NAV;
    for (let i = 0; i < 6; i++) nav = pushChatNav(nav, `s${i}`, 4);
    expect(nav).toEqual({ entries: ['s2', 's3', 's4', 's5'], index: 3 });
  });

  it('prunes deleted chats and collapses newly adjacent duplicates', () => {
    const nav = { entries: ['a', 'b', 'a', 'c'], index: 2 };
    const pruned = pruneChatNav(nav, new Set(['a', 'c']));
    expect(pruned).toEqual({ entries: ['a', 'c'], index: 0 });

    const allGone = pruneChatNav(nav, new Set());
    expect(allGone).toEqual(EMPTY_CHAT_NAV);
  });
});

describe('Chat notifications (bell)', () => {
  it('merges live waiting approvals ahead of stored action and ended alerts', () => {
    let stored = upsertChatAlert({}, makeChatAlert('s1', 'ended', 'Turn completed', 3000));
    stored = upsertChatAlert(stored, makeChatAlert('s2', 'error', 'Turn failed', 2000));
    // Ended does not downgrade an unseen action alert on the same chat
    stored = upsertChatAlert(stored, makeChatAlert('s2', 'ended', 'Turn completed', 4000));
    expect(stored.s2.kind).toBe('error');

    const merged = mergeLiveAlerts(
      stored,
      [
        { id: 's1', running: false, waitingForApproval: false },
        { id: 's2', running: false, waitingForApproval: false },
        { id: 's3', running: true, waitingForApproval: true },
      ],
      new Map([['s3', 1000]]),
      5000
    );

    expect(merged.map((a) => `${a.sessionId}:${a.kind}`)).toEqual([
      's3:waiting_approval',
      's2:error',
      's1:ended',
    ]);
    expect(merged[0].persistent).toBe(true);
    expect(merged[0].timestamp).toBe(1000);
  });

  it('clears and prunes stored alerts cleanly', () => {
    let stored = upsertChatAlert({}, makeChatAlert('s1', 'ended', 'Turn completed', 1000));
    stored = upsertChatAlert(stored, makeChatAlert('s2', 'ended', 'Turn completed', 2000));
    stored = clearChatAlert(stored, 's1');
    expect(Object.keys(stored)).toEqual(['s2']);

    const pruned = pruneChatAlerts(stored, new Set(['other']));
    expect(pruned).toEqual({});
  });

  it('derives chain alerts on status transitions and ignores user pauses', () => {
    const baseChain = {
      id: 'c1',
      workspaceId: 'w1',
      sourceSessionId: 'src',
      title: 'Deploy',
      status: 'paused',
      pauseReason: 'usage_limit',
      jobs: [
        { id: 'j1', title: 'Job 1', status: 'done', sessionId: 's1' },
        { id: 'j2', title: 'Job 2', status: 'paused', sessionId: 's2' },
      ],
    } as unknown as JobChain;

    expect(alertFromChainTransition(undefined, baseChain)).toBeNull();
    expect(alertFromChainTransition('paused', baseChain)).toBeNull();

    const paused = alertFromChainTransition('running', baseChain, 1000);
    expect(paused).toMatchObject({
      sessionId: 's2',
      kind: 'chain_paused',
      category: 'action',
      detail: 'Job chain paused (usage limit)',
    });

    const userPaused = alertFromChainTransition('running', { ...baseChain, pauseReason: 'user' }, 1000);
    expect(userPaused).toBeNull();

    const done = alertFromChainTransition('running', { ...baseChain, status: 'done', pauseReason: null }, 2000);
    expect(done).toMatchObject({
      sessionId: 'src',
      kind: 'chain_done',
      category: 'ended',
      detail: 'Job chain finished',
    });
  });

  it('formats relative ages and bell tooltips', () => {
    expect(formatAlertAge(100_000, 110_000)).toBe('just now');
    expect(formatAlertAge(100_000, 220_000)).toBe('2m ago');
    expect(formatAlertAge(0, 3 * 3600_000)).toBe('3h ago');

    expect(bellTooltip([])).toContain('no chats');
    expect(
      bellTooltip([makeChatAlert('s1', 'waiting_approval', 'Waiting for approval', 1)], () => 'Fix bug')
    ).toBe('Waiting for approval: Fix bug');
    expect(
      bellTooltip([
        makeChatAlert('s1', 'waiting_approval', 'Waiting for approval', 1),
        makeChatAlert('s2', 'ended', 'Turn completed', 2),
      ])
    ).toBe('Notifications: 1 requires action, 1 ended');
  });
});
