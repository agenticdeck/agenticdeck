import type { AgentEvent, JobChain, QueuedTurn, Session, Workspace } from '../types';
import { repoWorkspaceIds } from './job-chains';

/**
 * Turn file tracking UI helpers: other work in the repo, queued messages
 * per chat, and the per-chat warnings (file overlap, held-back files).
 */

/**
 * True when a send may run alongside other work in the repo: another chat is running (in any folder
 * or worktree) or a job chain is unfinished. The daemon then says what actually holds it
 * (`repo-activity`).
 */
export function otherWorkInRepo(
  sessions: Pick<Session, 'id' | 'workspaceId' | 'running'>[],
  workspaces: Pick<Workspace, 'id' | 'repoFullName'>[],
  chains: Pick<JobChain, 'workspaceId' | 'status'>[],
  target: { sessionId?: string | null; workspaceId: string }
): boolean {
  const group = repoWorkspaceIds(workspaces, target.workspaceId);
  return (
    sessions.some((s) => s.running && s.id !== target.sessionId && group.has(s.workspaceId)) ||
    chains.some((c) => group.has(c.workspaceId) && (c.status === 'running' || c.status === 'waiting' || c.status === 'paused'))
  );
}

/** Queued messages grouped by chat, oldest first. */
export function queuedBySession(queue: QueuedTurn[]): Map<string, QueuedTurn[]> {
  const map = new Map<string, QueuedTurn[]>();
  for (const q of [...queue].sort((a, b) => a.createdAt - b.createdAt)) {
    const list = map.get(q.sessionId) ?? [];
    list.push(q);
    map.set(q.sessionId, list);
  }
  return map;
}

export interface TurnNotice {
  /** Dedup key */
  id: string;
  kind: 'conflict' | 'heldBack';
  text: string;
  at: number;
}

export const MAX_NOTICES_PER_CHAT = 20;

type ConflictEvent = Extract<AgentEvent, { type: 'turn_file_conflict' }>;
type GitSyncEvent = Extract<AgentEvent, { type: 'git_sync' }>;

const titleOf = (sessions: Pick<Session, 'id' | 'title'>[], id: string, fallback = 'another chat') => {
  const t = sessions.find((s) => s.id === id)?.title;
  return t ? `"${t}"` : fallback;
};

export function conflictNotice(evt: ConflictEvent, sessions: Pick<Session, 'id' | 'title'>[]): TurnNotice {
  return {
    id: `conflict:${evt.turnId}:${evt.otherTurnId}:${evt.path}`,
    kind: 'conflict',
    text: `${evt.path} was also changed by ${titleOf(sessions, evt.otherSessionId)}, which is running in the same folder. Check the file before both chats finish.`,
    at: Date.now(),
  };
}

/** One notice per held-back file, naming the other chat(s); null when nothing was held back. */
export function heldBackNotices(evt: GitSyncEvent, sessions: Pick<Session, 'id' | 'title'>[]): TurnNotice[] {
  if (!evt.heldBack || evt.heldBack.length === 0) return [];
  return evt.heldBack.map((file) => {
    const by = (evt.heldBackBy ?? []).filter((h) => h.path === file);
    const names = by.length > 0
      ? by.map((h) => titleOf(sessions, h.otherSessionId, `"${h.otherTitle}"`)).join(', ')
      : 'another chat';
    return {
      id: `heldBack:${evt.turnId}:${file}`,
      kind: 'heldBack' as const,
      text: `${file} was not committed: ${names} changed it too and is still running, so it will be committed when that chat finishes.`,
      at: Date.now(),
    };
  });
}

/** Adds notices to a chat's list (no duplicates, newest kept). */
export function addNotices(
  prev: Record<string, TurnNotice[]>,
  sessionId: string,
  notices: TurnNotice[]
): Record<string, TurnNotice[]> {
  const current = prev[sessionId] ?? [];
  const fresh = notices.filter((n) => !current.some((c) => c.id === n.id));
  if (fresh.length === 0) return prev;
  return { ...prev, [sessionId]: [...current, ...fresh].slice(-MAX_NOTICES_PER_CHAT) };
}

export function dismissNotice(
  prev: Record<string, TurnNotice[]>,
  sessionId: string,
  id?: string
): Record<string, TurnNotice[]> {
  if (!prev[sessionId]) return prev;
  const next = { ...prev };
  const rest = id ? prev[sessionId]!.filter((n) => n.id !== id) : [];
  if (rest.length > 0) next[sessionId] = rest;
  else delete next[sessionId];
  return next;
}
