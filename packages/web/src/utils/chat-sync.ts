// Chat sync UI helpers (sidebar status dot, result toast, error text, button events).
// The sync itself runs in the daemon; see dev-docs/CHAT_SYNC.md.
import type { ChatSyncAllResult, ChatSyncCounts, ChatSyncErrorCode, ChatSyncStatus, ChatSyncStatusInfo } from '../types';

export type ChatSyncDotTone = 'ok' | 'pending' | 'idle' | 'warn' | 'off';

export interface ChatSyncDot {
  tone: ChatSyncDotTone;
  /** Tooltip text. */
  label: string;
  /** Whether the group gets a sync button (only groups with a GitHub remote). */
  canSync: boolean;
}

export const NO_REMOTE_TOOLTIP =
  "No GitHub remote (origin): this group's chats can't sync. Chats sync through the repo's localcode-chats branch.";

function formatWhen(ts: number, now: number): string {
  const mins = Math.round((now - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(ts).toLocaleDateString();
}

/** Maps a group's sync status (GET /api/workspaces/:id/chat-sync/status) to the sidebar dot. */
export function chatSyncStatusDot(info: Pick<ChatSyncStatusInfo, 'status' | 'lastSyncedAt'> | null, now = Date.now()): ChatSyncDot {
  if (!info) return { tone: 'off', label: 'Chat sync status unknown', canSync: true };
  const last = info.lastSyncedAt ? ` Last sync: ${formatWhen(info.lastSyncedAt, now)}.` : '';
  const map: Record<ChatSyncStatus, ChatSyncDot> = {
    'in-sync': { tone: 'ok', label: `Chats in sync.${last}`, canSync: true },
    'local-changes': { tone: 'pending', label: `Chats changed since the last sync.${last}`, canSync: true },
    'never-synced': { tone: 'idle', label: 'Chats never synced for this repo yet.', canSync: true },
    'no-passphrase': {
      tone: 'warn',
      label: 'Set a chat sync passphrase in Settings → Chat sync to sync chats.',
      canSync: true,
    },
    'no-remote': { tone: 'off', label: NO_REMOTE_TOOLTIP, canSync: false },
  };
  return map[info.status] ?? { tone: 'off', label: 'Chat sync status unknown', canSync: true };
}

/** "3 uploaded, 2 imported, 1 kept both" (only non-zero counts; "Chats already in sync" when none). */
export function formatChatSyncCounts(counts: Partial<ChatSyncCounts>): string {
  const parts: string[] = [];
  const add = (n: number | undefined, label: string) => {
    if (n && n > 0) parts.push(`${n} ${label}`);
  };
  add(counts.uploaded, 'uploaded');
  add(counts.imported, 'imported');
  add(counts.updated, 'updated');
  add(counts.keptBoth, 'kept both');
  add(counts.deleted, 'deleted');
  add(counts.skipped, 'skipped (running)');
  return parts.length ? parts.join(', ') : 'Chats already in sync';
}

const UNREACHABLE =
  /could not resolve host|unable to access|failed to connect|connection (timed out|refused|reset)|network is unreachable|could not read from remote|timed out|enotfound|econnrefused|eai_again|failed to fetch/i;
const REJECTED = /rejected|non-fast-forward|stale info|fetch first|push rejected/i;

/** Clear text for a failed sync, from the daemon's error code and message. */
export function describeChatSyncError(code: ChatSyncErrorCode | string | undefined, message: string): string {
  switch (code) {
    case 'no-passphrase':
      return 'No chat sync passphrase: set one in Settings → Chat sync.';
    case 'wrong-passphrase':
      return "Wrong passphrase: it doesn't match the one used on the other computer. Use the same passphrase on every machine.";
    case 'no-remote':
      return "This group has no GitHub remote (origin), so its chats can't sync.";
    case 'not-found':
      return 'This group no longer exists.';
  }
  if (REJECTED.test(message)) {
    return 'Push rejected: another computer kept syncing at the same time. Try again in a moment.';
  }
  if (UNREACHABLE.test(message)) return "GitHub unreachable: check the internet connection and try again.";
  return `Chat sync failed: ${message || 'unknown error'}`;
}

export interface ChatSyncToast {
  text: string;
  error: boolean;
}

/** Toast after one group's sync. */
export function chatSyncResultToast(counts: Partial<ChatSyncCounts>): ChatSyncToast {
  return { text: formatChatSyncCounts(counts), error: false };
}

/** Toast after "Sync all": summed counts, then each failed repo. */
export function chatSyncAllToast(result: ChatSyncAllResult): ChatSyncToast {
  if (result.results.length === 0 && result.errors.length === 0) {
    return { text: 'No group with a GitHub remote to sync.', error: false };
  }
  const sum: ChatSyncCounts = { uploaded: 0, imported: 0, updated: 0, keptBoth: 0, deleted: 0, skipped: 0 };
  for (const r of result.results) {
    for (const k of Object.keys(sum) as Array<keyof ChatSyncCounts>) sum[k] += r[k] ?? 0;
  }
  const lines: string[] = [];
  if (result.results.length) lines.push(formatChatSyncCounts(sum));
  // The same passphrase error repeats for every repo: show it once
  const seen = new Set<string>();
  for (const e of result.errors) {
    const text = describeChatSyncError(e.code, e.error);
    const line = e.code === 'no-passphrase' || e.code === 'wrong-passphrase' ? text : `${e.repoKey ?? 'repo'}: ${text}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return { text: lines.join('\n'), error: result.errors.length > 0 };
}

/** Minimal event shape so the handlers can be tested without a DOM. */
export interface SyncButtonEvent {
  stopPropagation(): void;
  preventDefault(): void;
}

/**
 * Event handlers for a sync button inside a draggable sidebar group header: a click syncs and
 * never reaches the header (copy path, fold), and pressing or dragging the button never starts
 * a group drag (drag-to-reorder).
 */
export function syncButtonHandlers(onSync: () => void, isBusy: () => boolean = () => false) {
  return {
    onClick: (e: SyncButtonEvent) => {
      e.stopPropagation();
      e.preventDefault();
      if (!isBusy()) onSync();
    },
    onPointerDown: (e: SyncButtonEvent) => {
      e.stopPropagation();
    },
    onDragStart: (e: SyncButtonEvent) => {
      e.stopPropagation();
      e.preventDefault();
    },
    draggable: true as const,
  };
}
