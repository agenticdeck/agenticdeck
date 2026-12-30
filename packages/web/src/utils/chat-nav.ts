import type { JobChain, Session } from '../types';

/** Back/forward stack of visited chat session IDs. */
export interface ChatNavHistory {
  entries: string[];
  index: number;
}

export const MAX_CHAT_NAV_HISTORY = 100;

export const EMPTY_CHAT_NAV: ChatNavHistory = { entries: [], index: -1 };

/** Records a chat visit, discarding any forward entries and skipping consecutive duplicates. */
export function pushChatNav(
  history: ChatNavHistory,
  sessionId: string | null | undefined,
  maxEntries = MAX_CHAT_NAV_HISTORY
): ChatNavHistory {
  if (!sessionId) return history;
  if (history.index >= 0 && history.entries[history.index] === sessionId) return history;

  const base = history.index >= 0 ? history.entries.slice(0, history.index + 1) : [];
  base.push(sessionId);
  const trimmed = base.length > maxEntries ? base.slice(base.length - maxEntries) : base;
  return { entries: trimmed, index: trimmed.length - 1 };
}

/** Removes deleted chat IDs, collapsing any newly adjacent duplicates while keeping the cursor consistent. */
export function pruneChatNav(history: ChatNavHistory, existingIds: Set<string>): ChatNavHistory {
  if (history.entries.length === 0) return history;
  const next: string[] = [];
  let nextIndex = -1;
  let changed = false;

  for (let i = 0; i < history.entries.length; i++) {
    const id = history.entries[i];
    if (!existingIds.has(id)) {
      changed = true;
      continue;
    }
    if (next.length > 0 && next[next.length - 1] === id) {
      changed = true;
      if (i <= history.index) nextIndex = next.length - 1;
      continue;
    }
    next.push(id);
    if (i <= history.index) nextIndex = next.length - 1;
  }

  if (!changed) return history;
  if (next.length === 0) return EMPTY_CHAT_NAV;
  if (nextIndex < 0) nextIndex = 0;
  return { entries: next, index: nextIndex };
}

export function canGoBack(history: ChatNavHistory): boolean {
  return history.index > 0;
}

export function canGoForward(history: ChatNavHistory): boolean {
  return history.index >= 0 && history.index < history.entries.length - 1;
}

export function peekBackChatNav(history: ChatNavHistory): string | null {
  return canGoBack(history) ? history.entries[history.index - 1] : null;
}

export function peekForwardChatNav(history: ChatNavHistory): string | null {
  return canGoForward(history) ? history.entries[history.index + 1] : null;
}

/** Moves one step backward (-1) or forward (1) in the history stack. */
export function stepChatNav(
  history: ChatNavHistory,
  delta: -1 | 1
): { history: ChatNavHistory; sessionId: string | null } {
  const targetIndex = history.index + delta;
  if (targetIndex < 0 || targetIndex >= history.entries.length) {
    return { history, sessionId: null };
  }
  return {
    history: { entries: history.entries, index: targetIndex },
    sessionId: history.entries[targetIndex],
  };
}

// ---- Chat attention alerts (sidebar bell) ----

export type ChatAlertCategory = 'action' | 'ended';

export type ChatAlertKind =
  | 'waiting_approval'
  | 'chain_paused'
  | 'error'
  | 'max_steps'
  | 'file_conflict'
  | 'git_sync_error'
  | 'ended'
  | 'chain_done';

export interface ChatAlert {
  sessionId: string;
  kind: ChatAlertKind;
  category: ChatAlertCategory;
  detail: string;
  timestamp: number;
  /** Live state (e.g. pending tool approval) that clears only when resolved, not on visit or dismiss. */
  persistent?: boolean;
}

export function alertCategory(kind: ChatAlertKind): ChatAlertCategory {
  return kind === 'ended' || kind === 'chain_done' ? 'ended' : 'action';
}

const ALERT_PRIORITY: Record<ChatAlertKind, number> = {
  waiting_approval: 100,
  chain_paused: 80,
  error: 70,
  max_steps: 65,
  git_sync_error: 60,
  file_conflict: 55,
  chain_done: 20,
  ended: 10,
};

export function alertPriority(kind: ChatAlertKind): number {
  return ALERT_PRIORITY[kind];
}

export function makeChatAlert(
  sessionId: string,
  kind: ChatAlertKind,
  detail: string,
  timestamp = Date.now(),
  persistent = kind === 'waiting_approval'
): ChatAlert {
  return {
    sessionId,
    kind,
    category: alertCategory(kind),
    detail,
    timestamp,
    persistent,
  };
}

/**
 * Adds or updates one chat's stored alert.
 * An action-required alert is not downgraded to an ended alert for the same chat;
 * otherwise the newer alert replaces the previous one.
 */
export function upsertChatAlert(
  alerts: Record<string, ChatAlert>,
  incoming: ChatAlert
): Record<string, ChatAlert> {
  const existing = alerts[incoming.sessionId];
  if (existing && existing.category === 'action' && incoming.category === 'ended') {
    return alerts;
  }
  return { ...alerts, [incoming.sessionId]: incoming };
}

export function clearChatAlert(
  alerts: Record<string, ChatAlert>,
  sessionId: string
): Record<string, ChatAlert> {
  if (!(sessionId in alerts)) return alerts;
  const next = { ...alerts };
  delete next[sessionId];
  return next;
}

export function pruneChatAlerts(
  alerts: Record<string, ChatAlert>,
  existingIds: Set<string>
): Record<string, ChatAlert> {
  let changed = false;
  const next: Record<string, ChatAlert> = {};
  for (const [id, alert] of Object.entries(alerts)) {
    if (existingIds.has(id)) {
      next[id] = alert;
    } else {
      changed = true;
    }
  }
  return changed ? next : alerts;
}

/**
 * Combines live waiting-for-approval chats with stored ended/action alerts,
 * deduplicated per chat and sorted with action-required chats first, then newest.
 */
export function mergeLiveAlerts(
  storedAlerts: Record<string, ChatAlert>,
  sessions: ReadonlyArray<Pick<Session, 'id' | 'running' | 'waitingForApproval'>>,
  approvalSince: ReadonlyMap<string, number>,
  now = Date.now()
): ChatAlert[] {
  const existingIds = new Set(sessions.map((s) => s.id));
  const bySession = new Map<string, ChatAlert>();

  for (const [id, alert] of Object.entries(storedAlerts)) {
    if (existingIds.has(id)) bySession.set(id, alert);
  }

  for (const s of sessions) {
    if (s.running && s.waitingForApproval) {
      bySession.set(
        s.id,
        makeChatAlert(
          s.id,
          'waiting_approval',
          'Waiting for approval',
          approvalSince.get(s.id) ?? now,
          true
        )
      );
    }
  }

  return Array.from(bySession.values()).sort((a, b) => {
    const catDiff = (b.category === 'action' ? 1 : 0) - (a.category === 'action' ? 1 : 0);
    if (catDiff !== 0) return catDiff;
    const liveDiff = (b.kind === 'waiting_approval' ? 1 : 0) - (a.kind === 'waiting_approval' ? 1 : 0);
    if (liveDiff !== 0) return liveDiff;
    return b.timestamp - a.timestamp || alertPriority(b.kind) - alertPriority(a.kind);
  });
}

/** Pause reasons caused by the user themselves (don't trigger a bell alert). */
const USER_CHAIN_PAUSES = new Set(['user', 'stopped']);

const CHAIN_PAUSE_DETAIL: Record<string, string> = {
  blocked: 'Job chain blocked',
  error: 'Job chain failed',
  step_limit: 'Job chain hit step limit',
  push_conflict: 'Job chain push conflict',
  verify_failed: 'Job chain verification failed',
  sensitive_changes: 'Job chain paused (review sensitive changes)',
  ci_failed: 'Job chain CI checks failed',
  usage_limit: 'Job chain paused (usage limit)',
  missing_marker: 'Job chain paused (needs review)',
};

/**
 * Turns a job chain status transition into a chat alert, matching taskbar-alert rules:
 * ignores user pauses and repeated updates with the same status.
 */
export function alertFromChainTransition(
  previousStatus: string | undefined,
  chain: JobChain,
  now = Date.now()
): ChatAlert | null {
  if (previousStatus === undefined || previousStatus === chain.status) return null;

  if (chain.status === 'paused' && !USER_CHAIN_PAUSES.has(chain.pauseReason ?? '')) {
    const pausedJob =
      chain.jobs.find((j) => j.status === 'paused' && j.sessionId) ??
      [...chain.jobs].reverse().find((j) => j.sessionId);
    const targetSessionId = pausedJob?.sessionId ?? chain.sourceSessionId;
    if (!targetSessionId) return null;
    const detail = CHAIN_PAUSE_DETAIL[chain.pauseReason ?? ''] ?? 'Job chain paused';
    return makeChatAlert(targetSessionId, 'chain_paused', detail, now, false);
  }

  if (chain.status === 'done') {
    const lastJob = [...chain.jobs].reverse().find((j) => j.sessionId);
    const targetSessionId = chain.sourceSessionId ?? lastJob?.sessionId;
    if (!targetSessionId) return null;
    return makeChatAlert(targetSessionId, 'chain_done', 'Job chain finished', now, false);
  }

  return null;
}

/** Human-readable relative age for notification items. */
export function formatAlertAge(timestamp: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (sec < 45) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/** Tooltip text for the sidebar bell button. */
export function bellTooltip(alerts: ReadonlyArray<ChatAlert>, sessionTitle?: (id: string) => string | undefined): string {
  if (alerts.length === 0) return 'Notifications: no chats require action or have ended';
  if (alerts.length === 1) {
    const a = alerts[0];
    const name = sessionTitle?.(a.sessionId);
    return name ? `${a.detail}: ${name}` : a.detail;
  }
  const actionCount = alerts.filter((a) => a.category === 'action').length;
  const endedCount = alerts.length - actionCount;
  const parts: string[] = [];
  if (actionCount > 0) parts.push(`${actionCount} require${actionCount === 1 ? 's' : ''} action`);
  if (endedCount > 0) parts.push(`${endedCount} ended`);
  return `Notifications: ${parts.join(', ')}`;
}
