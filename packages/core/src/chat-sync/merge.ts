import crypto from 'node:crypto';
import type { ChatSyncManifest, ChatSyncManifestEntry } from './types.js';

/** A chat on this machine, as the planner sees it (hash = `chatContentHash` of its export). */
export interface LocalChatState {
  id: string;
  updatedAt: number;
  hash: string;
}

/** What both sides agreed on the last time this chat was synced from this machine. */
export interface SyncedChatState {
  hash: string;
  updatedAt: number;
}

export interface ChatSyncPlanInput {
  local: LocalChatState[];
  remote: ChatSyncManifest;
  /** Per chat id: state at the last successful sync from this machine. */
  lastSynced: Record<string, SyncedChatState>;
  /**
   * Chats deleted on this machine since the last sync, with their deletion time. Optional: a chat
   * with a last-synced state that is missing locally is treated as deleted at `now`.
   */
  localDeleted?: Record<string, number>;
  /** New id for keep-both copies (default random UUID). */
  newId?: () => string;
  now?: number;
}

export type ChatSyncAction =
  /** Local chat not on the remote: write it. `resurrect` = it was deleted remotely but edited here afterwards; remove the tombstone. */
  | { type: 'upload'; id: string; resurrect?: boolean }
  /** Remote chat not on this machine: create it locally. */
  | { type: 'import'; id: string }
  /** Only the remote copy changed since the last sync: replace the local chat. */
  | { type: 'update-local'; id: string }
  /** Only the local copy changed since the last sync: replace the remote file. */
  | { type: 'update-remote'; id: string }
  /**
   * Both changed: keep the local chat (and write it to the remote under `id`), and import the
   * remote one as a copy with `copyId` and a "(from <remoteMachine>)" title suffix (then upload it).
   */
  | { type: 'keep-both'; id: string; copyId: string; remoteMachine: string }
  /** Deleted on another machine and not edited here since: delete the local chat. */
  | { type: 'delete-local'; id: string; deletedAt: number }
  /** Deleted here: remove the remote file and add a tombstone. */
  | { type: 'delete-remote'; id: string; deletedAt: number };

export interface ChatSyncPlan {
  actions: ChatSyncAction[];
  /** Same content on both sides: nothing to move (record it as synced). */
  unchanged: string[];
  /** Ids whose last-synced state can be dropped (gone on both sides). */
  forget: string[];
}

/**
 * Decides, per chat, what a sync must do. Pure: no I/O, the same input gives the same plan
 * (except keep-both copy ids, which come from `newId`).
 */
export function planChatSync(input: ChatSyncPlanInput): ChatSyncPlan {
  const now = input.now ?? Date.now();
  const newId = input.newId ?? (() => crypto.randomUUID());
  const localById = new Map(input.local.map((c) => [c.id, c]));
  const localDeleted = input.localDeleted ?? {};
  const ids = new Set<string>([
    ...localById.keys(),
    ...Object.keys(input.remote.chats),
    ...Object.keys(input.remote.deleted),
    ...Object.keys(input.lastSynced),
    ...Object.keys(localDeleted),
  ]);
  const plan: ChatSyncPlan = { actions: [], unchanged: [], forget: [] };

  for (const id of [...ids].sort()) {
    const local = localById.get(id);
    const synced = input.lastSynced[id];
    const entry = input.remote.chats[id];
    const tomb = input.remote.deleted[id];
    // A remote entry newer than its tombstone wins (it was brought back on purpose).
    const remote: ChatSyncManifestEntry | undefined = entry && (tomb === undefined || entry.updatedAt > tomb) ? entry : undefined;
    const remoteDeletedAt = remote ? undefined : tomb;

    if (local) {
      const localChanged = !synced || local.hash !== synced.hash;
      if (remote) {
        if (remote.hash === local.hash) {
          plan.unchanged.push(id);
          continue;
        }
        const remoteChanged = !synced || remote.hash !== synced.hash;
        if (localChanged && remoteChanged) {
          plan.actions.push({ type: 'keep-both', id, copyId: newId(), remoteMachine: remote.lastWriterMachine });
        } else if (localChanged) {
          plan.actions.push({ type: 'update-remote', id });
        } else {
          plan.actions.push({ type: 'update-local', id });
        }
      } else if (remoteDeletedAt !== undefined) {
        if (localChanged && local.updatedAt > remoteDeletedAt) plan.actions.push({ type: 'upload', id, resurrect: true });
        else plan.actions.push({ type: 'delete-local', id, deletedAt: remoteDeletedAt });
      } else {
        plan.actions.push({ type: 'upload', id });
      }
      continue;
    }

    // Not on this machine: deleted here (known or inferred from the last-synced state), or new remotely.
    const deletedHere = localDeleted[id] ?? (synced ? now : undefined);
    if (remote) {
      if (deletedHere === undefined) {
        plan.actions.push({ type: 'import', id });
      } else {
        const remoteChanged = !synced || remote.hash !== synced.hash;
        // Edited elsewhere after we deleted it: bring it back rather than lose that work.
        if (remoteChanged && remote.updatedAt > deletedHere) plan.actions.push({ type: 'import', id });
        else plan.actions.push({ type: 'delete-remote', id, deletedAt: deletedHere });
      }
    } else if (remoteDeletedAt !== undefined) {
      if (synced || localDeleted[id] !== undefined) plan.forget.push(id);
    } else if (synced) {
      // Was synced, now gone on both sides without a tombstone: add one so stale machines don't re-upload it.
      plan.actions.push({ type: 'delete-remote', id, deletedAt: deletedHere! });
    }
    // Deleted here before it was ever synced: nothing to do.
  }
  return plan;
}

/**
 * Manifest after the plan's remote writes. `entries` holds the manifest entry of every document
 * written (upload, update-remote, and both ids of keep-both).
 */
export function applyPlanToManifest(
  remote: ChatSyncManifest,
  plan: ChatSyncPlan,
  entries: Record<string, ChatSyncManifestEntry>,
): ChatSyncManifest {
  const next: ChatSyncManifest = { ...remote, chats: { ...remote.chats }, deleted: { ...remote.deleted } };
  const put = (id: string) => {
    const e = entries[id];
    if (!e) throw new Error(`Missing manifest entry for synced chat ${id}.`);
    next.chats[id] = e;
  };
  for (const a of plan.actions) {
    switch (a.type) {
      case 'upload':
        put(a.id);
        if (a.resurrect) delete next.deleted[a.id];
        break;
      case 'update-remote':
        put(a.id);
        break;
      case 'keep-both':
        put(a.id);
        put(a.copyId);
        break;
      case 'delete-remote':
        delete next.chats[a.id];
        next.deleted[a.id] = Math.max(a.deletedAt, next.deleted[a.id] ?? 0);
        break;
      default:
        break; // import / update-local / delete-local only change this machine
    }
  }
  return next;
}
