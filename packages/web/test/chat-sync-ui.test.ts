import { describe, expect, it, vi } from 'vitest';
import {
  NO_REMOTE_TOOLTIP,
  chatSyncAllToast,
  chatSyncResultToast,
  chatSyncStatusDot,
  describeChatSyncError,
  formatChatSyncCounts,
  syncButtonHandlers,
} from '../src/utils/chat-sync';
import { isPointerMove } from '../src/utils/clipboard';

const zero = { uploaded: 0, imported: 0, updated: 0, keptBoth: 0, deleted: 0, skipped: 0 };
const result = (counts: Partial<typeof zero>, workspaceId = 'w1') => ({
  ...zero,
  ...counts,
  workspaceId,
  repoKey: 'u/r',
  squashed: false,
  attempts: 1,
  changedChatIds: [],
});

describe('chat sync status dot', () => {
  it('maps every daemon status to a tone, tooltip and button visibility', () => {
    const now = 10 * 60_000;
    expect(chatSyncStatusDot({ status: 'in-sync', lastSyncedAt: now - 5 * 60_000 }, now)).toEqual({
      tone: 'ok',
      label: 'Chats in sync. Last sync: 5 min ago.',
      canSync: true,
    });
    expect(chatSyncStatusDot({ status: 'local-changes', lastSyncedAt: null }, now)).toMatchObject({
      tone: 'pending',
      canSync: true,
    });
    expect(chatSyncStatusDot({ status: 'never-synced', lastSyncedAt: null })).toMatchObject({ tone: 'idle', canSync: true });
    expect(chatSyncStatusDot({ status: 'no-passphrase', lastSyncedAt: null })).toMatchObject({ tone: 'warn', canSync: true });
    expect(chatSyncStatusDot({ status: 'no-passphrase', lastSyncedAt: null }).label).toMatch(/Settings → Chat sync/);
  });

  it('hides the button for groups without a GitHub remote and says why', () => {
    const dot = chatSyncStatusDot({ status: 'no-remote', lastSyncedAt: null });
    expect(dot.canSync).toBe(false);
    expect(dot.label).toBe(NO_REMOTE_TOOLTIP);
    expect(dot.label).toMatch(/No GitHub remote/);
  });

  it('keeps the button when the status could not be read', () => {
    expect(chatSyncStatusDot(null)).toMatchObject({ tone: 'off', canSync: true });
  });
});

describe('chat sync toast text', () => {
  it('lists only non-zero counts in a fixed order', () => {
    expect(formatChatSyncCounts({ uploaded: 3, imported: 2, keptBoth: 1 })).toBe('3 uploaded, 2 imported, 1 kept both');
    expect(chatSyncResultToast(result({ keptBoth: 1, imported: 2, uploaded: 3 }))).toEqual({
      text: '3 uploaded, 2 imported, 1 kept both',
      error: false,
    });
    expect(formatChatSyncCounts({ updated: 1, deleted: 2, skipped: 1 })).toBe('1 updated, 2 deleted, 1 skipped (running)');
    expect(formatChatSyncCounts(zero)).toBe('Chats already in sync');
  });

  it('gives clear errors for each failure', () => {
    expect(describeChatSyncError('no-passphrase', 'Set a chat sync passphrase first.')).toMatch(/^No chat sync passphrase/);
    expect(describeChatSyncError('wrong-passphrase', 'x')).toMatch(/^Wrong passphrase/);
    expect(
      describeChatSyncError('failed', "git ls-remote failed: fatal: unable to access 'https://github.com/u/r/': Could not resolve host: github.com")
    ).toMatch(/^GitHub unreachable/);
    expect(describeChatSyncError('failed', 'Failed to fetch')).toMatch(/^GitHub unreachable/);
    expect(
      describeChatSyncError('failed', ' ! [rejected] refs/localcode/chats -> localcode-chats (fetch first)')
    ).toMatch(/^Push rejected/);
    expect(describeChatSyncError('failed', 'git push failed: stale info')).toMatch(/^Push rejected/);
    expect(describeChatSyncError('failed', 'disk full')).toBe('Chat sync failed: disk full');
    expect(describeChatSyncError('no-remote', '')).toMatch(/no GitHub remote/);
  });

  it('sums Sync all results and shows each error once', () => {
    const toast = chatSyncAllToast({
      results: [result({ uploaded: 2, imported: 1 }), result({ uploaded: 1, keptBoth: 1 }, 'w2')],
      errors: [
        { workspaceId: 'w3', repoKey: 'a/b', error: 'x', code: 'wrong-passphrase' },
        { workspaceId: 'w4', repoKey: 'c/d', error: 'x', code: 'wrong-passphrase' },
        { workspaceId: 'w5', repoKey: 'e/f', error: 'Could not resolve host: github.com', code: 'failed' },
      ],
    });
    expect(toast.error).toBe(true);
    const lines = toast.text.split('\n');
    expect(lines[0]).toBe('3 uploaded, 1 imported, 1 kept both');
    expect(lines.filter((l) => l.startsWith('Wrong passphrase'))).toHaveLength(1);
    expect(lines[2]).toMatch(/^e\/f: GitHub unreachable/);
    expect(chatSyncAllToast({ results: [], errors: [] })).toEqual({
      text: 'No group with a GitHub remote to sync.',
      error: false,
    });
  });
});

describe('group sync button inside the draggable header', () => {
  const fakeEvent = () => ({ stopPropagation: vi.fn(), preventDefault: vi.fn() });

  it('syncs on click without reaching the header (copy path / fold)', () => {
    const onSync = vi.fn();
    const copyPath = vi.fn();
    const h = syncButtonHandlers(onSync);
    // Simulated bubbling: the header handler only runs if the button didn't stop the event
    const e = fakeEvent();
    h.onClick(e);
    if (!e.stopPropagation.mock.calls.length) copyPath();
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(copyPath).not.toHaveBeenCalled();
  });

  it('never starts a group drag and keeps the pointer away from the name click', () => {
    const h = syncButtonHandlers(vi.fn());
    expect(h.draggable).toBe(true);
    const drag = fakeEvent();
    h.onDragStart(drag);
    expect(drag.preventDefault).toHaveBeenCalled();
    expect(drag.stopPropagation).toHaveBeenCalled();
    const down = fakeEvent();
    h.onPointerDown(down);
    expect(down.stopPropagation).toHaveBeenCalled();
    // The group name's own click vs drag rule still holds
    expect(isPointerMove({ x: 0, y: 0 }, { clientX: 0, clientY: 20 })).toBe(true);
  });

  it('ignores clicks while a sync runs', () => {
    const onSync = vi.fn();
    const h = syncButtonHandlers(onSync, () => true);
    h.onClick(fakeEvent());
    expect(onSync).not.toHaveBeenCalled();
  });
});
