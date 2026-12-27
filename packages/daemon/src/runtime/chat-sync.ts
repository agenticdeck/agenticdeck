import crypto from 'node:crypto';
import {
  CHAT_SYNC_MANIFEST_PATH,
  ChatSyncCipher,
  ChatSyncPushRejectedError,
  GitBranchChatSyncTarget,
  applyPlanToManifest,
  chatContentHash,
  chatFilePath,
  conflictCopy,
  decodeChatDocument,
  encodeChatDocument,
  exportChat,
  normalizeGitHubRemote,
  parseManifest,
  planChatSync,
  runGit,
  serializeManifest,
  type ChatSyncAction,
  type ChatSyncDocument,
  type ChatSyncFile,
  type ChatSyncManifestEntry,
  type ChatSyncTarget,
  type LocalChatState,
  type MessageAttachment,
  type PlanItem,
  type Session,
  type StoredMessage,
  type SyncedChatState,
  type Workspace,
  type ChatSyncStatus,
  type ChatSyncCounts,
  type ChatSyncResult,
  type ChatSyncStatusInfo,
  type ChatSyncErrorCode,
  type ChatSyncAllResult,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { buildWorkspaceState } from './git-state.js';

/** Retries after a rejected push (another machine pushed first): fetch, re-plan, push again. */
export const CHAT_SYNC_MAX_RETRIES = 3;

export type { ChatSyncStatus, ChatSyncCounts, ChatSyncResult, ChatSyncStatusInfo, ChatSyncErrorCode };

export class ChatSyncError extends Error {
  constructor(
    readonly code: ChatSyncErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ChatSyncError';
  }
}

/** What the sync needs from SessionManager (kept small so the service is easy to test). */
export interface ChatSyncHost {
  readonly credentials: {
    getGitHubToken(): Promise<string | null>;
    getChatSyncPassphrase(): Promise<string | null>;
  };
  isRunning(sessionId: string): boolean;
  withGitLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Cleanup after the sync deletes a chat here (worktree, drafts, queue). */
  onSyncDeletedChat?(session: Session): Promise<void>;
}

/** Meta key: the next turn of this chat gets the synced-chat recap (`{ from }`). */
export const recapMetaKey = (sessionId: string) => `chatSyncRecap:${sessionId}`;
const lastSyncMetaKey = (repoKey: string) => `chatSyncLast:${repoKey}`;

/** Reads a workspace's GitHub repo key from its `origin` URL (as configured, not rewritten). */
export async function readRepoKey(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['config', '--get', 'remote.origin.url'], { cwd });
    return normalizeGitHubRemote(stdout.trim());
  } catch {
    return null;
  }
}

function trimText(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const PLAN_MARK: Record<PlanItem['status'], string> = {
  completed: '[x]',
  in_progress: '[~]',
  blocked: '[!]',
  pending: '[ ]',
};

/**
 * Short recap for an agent continuing a chat that was last written on another computer (no
 * model call): the goal (first user message), the last 3 exchanges and the plan, each trimmed,
 * followed by the git workspace state. `fullHistory` gives only the header, for the path that
 * replays the whole transcript.
 */
export function buildSyncRecap(input: {
  from: string;
  messages: StoredMessage[];
  plan: PlanItem[];
  workspaceState: string;
  fullHistory?: boolean;
}): string {
  const parts = [
    `[Synced chat] Earlier turns of this chat ran on another computer (${input.from}). Your previous session isn't available here.`,
  ];
  if (!input.fullHistory) {
    const talk = input.messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim());
    const firstUser = talk.find((m) => m.role === 'user');
    const exchanges: Array<{ user: string; assistant: string }> = [];
    for (const m of talk) {
      if (m.role === 'user') exchanges.push({ user: m.content, assistant: '' });
      else if (exchanges.length > 0) exchanges[exchanges.length - 1]!.assistant = m.content;
    }
    parts.push('Short recap of the conversation so far (the user sees the full history; ask if you need more detail):', '<recap>');
    if (firstUser) parts.push(`Goal (first message): ${trimText(firstUser.content, 600)}`);
    const last = exchanges.slice(-3);
    if (last.length > 0) {
      parts.push('Last exchanges:');
      for (const e of last) {
        parts.push(`User: ${trimText(e.user, 400)}`);
        if (e.assistant) parts.push(`Assistant: ${trimText(e.assistant, 600)}`);
      }
    }
    if (input.plan.length > 0) {
      parts.push('Plan:', ...input.plan.map((p) => `- ${PLAN_MARK[p.status] ?? '[ ]'} ${trimText(p.title, 200)}`));
    }
    parts.push('</recap>');
  }
  parts.push("Check the workspace state below before changing anything; don't redo finished work.");
  if (input.workspaceState) parts.push(input.workspaceState);
  return parts.join('\n');
}

/** A synced document turned back into a local chat (machine-specific fields left empty). */
export function documentToChat(
  doc: ChatSyncDocument,
  workspaceId: string,
  options: { newMessageIds?: boolean } = {}
): { session: Parameters<LocalCodeDatabase['writeSyncedChat']>[0]['session']; messages: StoredMessage[] } {
  const session = {
    id: doc.id,
    workspaceId,
    title: doc.title || 'Synced chat',
    // Chats synced from a version that still had Gemini CLI
    backend: (doc.backend as string) === 'gemini' ? 'antigravity' : doc.backend,
    modelId: doc.models?.modelId ?? null,
    claudeModel: doc.models?.claudeModel ?? null,
    antigravityModel: doc.models?.antigravityModel ?? null,
    codexModel: doc.models?.codexModel ?? null,
    approvalMode: doc.approvalMode,
    plan: Array.isArray(doc.plan) ? doc.plan : [],
    compactedSummary: doc.compactedSummary ?? null,
    enabledMcpServers: doc.enabledMcpServers ?? [],
    systemPromptPresetId: doc.systemPromptPresetId ?? null,
    systemPromptOverride: doc.systemPromptOverride ?? null,
    includeProjectInstructions: doc.includeProjectInstructions !== false,
    thinkingMode: doc.thinkingMode ?? 'default',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
  const messages: StoredMessage[] = doc.messages.map((m) => {
    const attachments: MessageAttachment[] | undefined = m.attachments?.map((a, i) => {
      const placeholder = a.truncated && a.text === `[attachment ${a.name} not synced]`;
      return {
        id: `att_sync_${i}`,
        name: a.name,
        mimeType: a.mimeType,
        size: placeholder ? 0 : Buffer.byteLength(a.text, 'utf8'),
        kind: 'file',
        ...(placeholder ? {} : { textContent: a.text }),
      };
    });
    return {
      id: options.newMessageIds ? `msg_${crypto.randomUUID().slice(0, 12)}` : m.id,
      sessionId: doc.id,
      turnId: m.turnId,
      role: m.role,
      content: m.content,
      ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
      ...(m.isError ? { isError: true } : {}),
      ...(attachments?.length ? { attachments } : {}),
      createdAt: m.createdAt,
    };
  });
  return { session, messages };
}

type LocalWrite =
  | { kind: 'write'; doc: ChatSyncDocument; workspaceId: string; remoteHash: string; count: 'imported' | 'updated' | 'keptBoth'; fromMachine: string }
  | { kind: 'delete'; session: Session }
  | { kind: 'synced'; id: string; hash: string; localHash: string }
  | { kind: 'clear-deletion'; id: string };

/**
 * Syncs a group's chats with the `localcode-chats` branch of its GitHub repo. Groups are
 * matched by repo key (owner/repo from `origin`), never by name or path, so every local group
 * of the same repo shares one set of synced chats.
 */
export class ChatSyncService {
  /** scrypt cost (log2 N) for the sync key; tests lower it. */
  cipherLogN: number | undefined;
  /** Test hook: build the storage target for a folder. */
  targetFactory: (cwd: string, token: string | null) => ChatSyncTarget = (cwd, token) =>
    new GitBranchChatSyncTarget({ cwd, token });

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ChatSyncHost
  ) {}

  /**
   * Note for the first turn here of a chat last written on another computer (and clears the
   * flag). Default: the short recap, and the CLI replays no transcript (`replayHistory` false).
   * `chatSyncFullHistory`, and local models (which always get their full history), get only the
   * header and git state. `replayHistory` is true whenever no recap is due.
   */
  async takeTurnNote(
    session: Session,
    existingMessages: StoredMessage[],
    cwd: string,
    hasHandoffNote: boolean
  ): Promise<{ note: string; replayHistory: boolean }> {
    const key = recapMetaKey(session.id);
    const from = this.db.getMeta<{ from: string }>(key)?.from;
    if (from === undefined) return { note: '', replayHistory: true };
    this.db.deleteMeta(key);
    if (existingMessages.length === 0) return { note: '', replayHistory: true };
    const full = session.chatSyncFullHistory === true || session.backend === 'lmstudio';
    const note = buildSyncRecap({
      from,
      messages: existingMessages,
      plan: session.plan ?? [],
      // The handover note already carries the git state
      workspaceState: hasHandoffNote ? '' : await buildWorkspaceState(cwd),
      fullHistory: full,
    });
    return { note, replayHistory: full };
  }

  machineName(): string {
    return this.db.getSettings().chatSyncMachineName;
  }

  /** Refreshes the cached repo key of a workspace (one local git call). */
  async refreshRepoKey(ws: Workspace): Promise<string | null> {
    const key = await readRepoKey(ws.path);
    this.db.setRepoKeyCache(ws.id, key);
    return key;
  }

  /** Every workspace whose repo key is `repoKey` (keys of all workspaces refreshed first). */
  private async group(repoKey: string): Promise<Workspace[]> {
    const out: Workspace[] = [];
    for (const ws of this.db.listWorkspaces()) {
      if ((await this.refreshRepoKey(ws)) === repoKey) out.push(ws);
    }
    return out;
  }

  private localState(sessions: Session[], machine: string) {
    const local: LocalChatState[] = [];
    const lastSynced: Record<string, SyncedChatState> = {};
    const docs = new Map<string, { doc: ChatSyncDocument; hash: string }>();
    for (const s of sessions) {
      const doc = exportChat(s, this.db.listMessages(s.id, true), { machine });
      const hash = chatContentHash(doc);
      docs.set(s.id, { doc, hash });
      const state = this.db.getChatSyncState(s.id);
      // A chat that wasn't touched since it was synced may export a little differently than the
      // synced file (caps applied twice): treat its own export hash as "unchanged".
      const plannerHash = state && state.localHash === hash ? state.hash : hash;
      local.push({ id: s.id, updatedAt: s.updatedAt, hash: plannerHash });
      if (state) lastSynced[s.id] = { hash: state.hash, updatedAt: s.updatedAt };
    }
    return { local, lastSynced, docs };
  }

  async status(workspaceId: string): Promise<ChatSyncStatusInfo> {
    const ws = this.db.getWorkspace(workspaceId);
    if (!ws) throw new ChatSyncError('not-found', 'Workspace not found.');
    const machine = this.machineName();
    const repoKey = await this.refreshRepoKey(ws);
    if (!repoKey) return { status: 'no-remote', repoKey: null, lastSyncedAt: null, machine };
    const last = this.db.getMeta<{ at: number }>(lastSyncMetaKey(repoKey));
    const lastSyncedAt = last?.at ?? null;
    if (!(await this.host.credentials.getChatSyncPassphrase().catch(() => null))) {
      return { status: 'no-passphrase', repoKey, lastSyncedAt, machine };
    }
    if (!last) return { status: 'never-synced', repoKey, lastSyncedAt, machine };
    const group = await this.group(repoKey);
    const sessions = group.flatMap((w) => this.db.listSessions(w.id));
    const { docs } = this.localState(sessions, machine);
    const changed =
      this.db.listChatSyncDeletions(group.map((w) => w.id)).length > 0 ||
      sessions.some((s) => {
        const state = this.db.getChatSyncState(s.id);
        const hash = docs.get(s.id)!.hash;
        return !state || (hash !== state.localHash && hash !== state.hash);
      });
    return { status: changed ? 'local-changes' : 'in-sync', repoKey, lastSyncedAt, machine };
  }

  /** Syncs every group that has a GitHub remote, one repo at a time. */
  async syncAll(): Promise<ChatSyncAllResult> {
    const results: ChatSyncResult[] = [];
    const errors: ChatSyncAllResult['errors'] = [];
    const seen = new Set<string>();
    for (const ws of this.db.listWorkspaces()) {
      const key = await this.refreshRepoKey(ws);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      try {
        results.push(await this.syncWorkspace(ws.id));
      } catch (err) {
        errors.push({
          workspaceId: ws.id,
          repoKey: key,
          error: err instanceof Error ? err.message : String(err),
          code: err instanceof ChatSyncError ? err.code : 'failed',
        });
      }
    }
    return { results, errors };
  }

  async syncWorkspace(workspaceId: string): Promise<ChatSyncResult> {
    const ws = this.db.getWorkspace(workspaceId);
    if (!ws) throw new ChatSyncError('not-found', 'Workspace not found.');
    const repoKey = await this.refreshRepoKey(ws);
    if (!repoKey) throw new ChatSyncError('no-remote', 'This group has no GitHub remote (origin), so its chats can\'t sync.');
    const passphrase = await this.host.credentials.getChatSyncPassphrase().catch(() => null);
    if (!passphrase) throw new ChatSyncError('no-passphrase', 'Set a chat sync passphrase first.');
    const token = await this.host.credentials.getGitHubToken().catch(() => null);
    const cipher = new ChatSyncCipher(passphrase, this.cipherLogN ? { logN: this.cipherLogN } : {});
    const machine = this.machineName();

    // Same lock as Always push, so a turn-end commit and a sync never run git at the same time here
    return this.host.withGitLock(ws.path, async () => {
      let attempt = 0;
      for (;;) {
        attempt++;
        const target = this.targetFactory(ws.path, token);
        try {
          return await this.syncOnce(ws, repoKey, target, cipher, machine, attempt);
        } catch (err) {
          if (err instanceof ChatSyncPushRejectedError && attempt <= CHAT_SYNC_MAX_RETRIES) continue;
          throw err;
        }
      }
    });
  }

  private async syncOnce(
    ws: Workspace,
    repoKey: string,
    target: ChatSyncTarget,
    cipher: ChatSyncCipher,
    machine: string,
    attempt: number
  ): Promise<ChatSyncResult> {
    const files = await target.read();
    const byPath = new Map(files.map((f) => [f.path, f.data!]));
    const manifest = parseManifest(byPath.get(CHAT_SYNC_MANIFEST_PATH) ?? null);
    if (manifest.keyCheck && !cipher.verifyKeyCheck(manifest.keyCheck)) {
      throw new ChatSyncError('wrong-passphrase', 'The chat sync passphrase doesn\'t match the one used on the other computer.');
    }

    const group = await this.group(repoKey);
    const groupIds = group.map((w) => w.id);
    const sessions = group.flatMap((w) => this.db.listSessions(w.id));
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const { local, lastSynced, docs } = this.localState(sessions, machine);
    const deletions = this.db.listChatSyncDeletions(groupIds);
    const localDeleted: Record<string, number> = {};
    for (const d of deletions) {
      localDeleted[d.sessionId] = d.deletedAt;
      lastSynced[d.sessionId] = { hash: d.hash, updatedAt: d.deletedAt };
    }
    const plan = planChatSync({
      local,
      remote: manifest,
      lastSynced,
      localDeleted,
      newId: () => `sess_${crypto.randomUUID().slice(0, 10)}`,
    });

    const counts: ChatSyncCounts = { uploaded: 0, imported: 0, updated: 0, keptBoth: 0, deleted: 0, skipped: 0 };
    const writes: ChatSyncFile[] = [];
    const entries: Record<string, ChatSyncManifestEntry> = {};
    const localWrites: LocalWrite[] = [];
    const kept: ChatSyncAction[] = [];
    const remoteDoc = (id: string): ChatSyncDocument | null => {
      const data = byPath.get(chatFilePath(id));
      if (!data) return null;
      try {
        return decodeChatDocument(data, cipher);
      } catch {
        return null;
      }
    };
    const upload = (doc: ChatSyncDocument, hash: string) => {
      writes.push({ path: chatFilePath(doc.id), data: encodeChatDocument(doc, cipher) });
      entries[doc.id] = { updatedAt: doc.updatedAt, hash, lastWriterMachine: doc.lastWriterMachine };
    };

    for (const action of plan.actions) {
      // Running chats are left alone until their turn ends (they are still changing)
      if (this.host.isRunning(action.id)) {
        counts.skipped++;
        continue;
      }
      switch (action.type) {
        case 'upload':
        case 'update-remote': {
          const d = docs.get(action.id)!;
          upload(d.doc, d.hash);
          localWrites.push({ kind: 'synced', id: action.id, hash: d.hash, localHash: d.hash });
          counts.uploaded++;
          break;
        }
        case 'import':
        case 'update-local': {
          const doc = remoteDoc(action.id);
          const other = this.db.getSession(action.id);
          // Unreadable, or the same id already lives in a group of another repo: leave it
          if (!doc || (other && !groupIds.includes(other.workspaceId))) {
            counts.skipped++;
            continue;
          }
          localWrites.push({
            kind: 'write',
            doc,
            workspaceId: sessionById.get(action.id)?.workspaceId ?? ws.id,
            remoteHash: manifest.chats[action.id]!.hash,
            count: action.type === 'import' ? 'imported' : 'updated',
            fromMachine: doc.lastWriterMachine,
          });
          if (localDeleted[action.id] !== undefined) localWrites.push({ kind: 'clear-deletion', id: action.id });
          break;
        }
        case 'keep-both': {
          const d = docs.get(action.id)!;
          const remote = remoteDoc(action.id);
          if (!remote) {
            // Remote copy unreadable: keep ours and overwrite it
            upload(d.doc, d.hash);
            localWrites.push({ kind: 'synced', id: action.id, hash: d.hash, localHash: d.hash });
            counts.uploaded++;
            kept.push({ type: 'update-remote', id: action.id });
            continue;
          }
          upload(d.doc, d.hash);
          localWrites.push({ kind: 'synced', id: action.id, hash: d.hash, localHash: d.hash });
          const copy = conflictCopy(remote, action.copyId);
          // The copy's messages get new ids (the originals already exist here under the local chat)
          const fresh = documentToChat(copy, sessionById.get(action.id)?.workspaceId ?? ws.id, { newMessageIds: true });
          const copyDoc: ChatSyncDocument = { ...copy, messages: copy.messages.map((m, i) => ({ ...m, id: fresh.messages[i]!.id })) };
          const copyHash = chatContentHash(copyDoc);
          upload(copyDoc, copyHash);
          localWrites.push({
            kind: 'write',
            doc: copyDoc,
            workspaceId: fresh.session.workspaceId,
            remoteHash: copyHash,
            count: 'keptBoth',
            fromMachine: remote.lastWriterMachine,
          });
          break;
        }
        case 'delete-local': {
          const s = sessionById.get(action.id);
          if (s) localWrites.push({ kind: 'delete', session: s });
          break;
        }
        case 'delete-remote':
          writes.push({ path: chatFilePath(action.id), data: null });
          localWrites.push({ kind: 'clear-deletion', id: action.id });
          counts.deleted++;
          break;
      }
      kept.push(action);
    }
    for (const id of plan.unchanged) {
      const d = docs.get(id);
      const entry = manifest.chats[id];
      if (d && entry) localWrites.push({ kind: 'synced', id, hash: entry.hash, localHash: d.hash });
    }
    for (const id of plan.forget) localWrites.push({ kind: 'clear-deletion', id });

    let squashed = false;
    const next = applyPlanToManifest(manifest, { ...plan, actions: kept }, entries);
    const needsKeyCheck = !next.keyCheck;
    if (needsKeyCheck) next.keyCheck = cipher.makeKeyCheck();
    if (writes.length > 0 || needsKeyCheck || files.length === 0) {
      writes.push({ path: CHAT_SYNC_MANIFEST_PATH, data: Buffer.from(serializeManifest(next), 'utf8') });
      const changed = writes.length - 1;
      await target.write(writes, `AgenticDeck chat sync from ${machine}: ${changed} file${changed === 1 ? '' : 's'} changed`);
      squashed = Boolean((target as { lastWriteSquashed?: boolean }).lastWriteSquashed);
    }

    // The remote is up to date: now change this machine
    const now = Date.now();
    const changedChatIds: string[] = [];
    for (const w of localWrites) {
      switch (w.kind) {
        case 'synced':
          this.db.setChatSynced(w.id, { hash: w.hash, localHash: w.localHash, syncedAt: now });
          break;
        case 'clear-deletion':
          this.db.clearChatSyncDeletion(w.id);
          break;
        case 'write': {
          if (this.host.isRunning(w.doc.id)) {
            counts.skipped++;
            break;
          }
          const chat = documentToChat(w.doc, w.workspaceId);
          try {
            this.db.writeSyncedChat({ ...chat, originMachine: w.fromMachine || null });
          } catch {
            counts.skipped++;
            break;
          }
          const written = this.db.getSession(w.doc.id)!;
          const localHash = chatContentHash(exportChat(written, this.db.listMessages(written.id, true), { machine }));
          this.db.setChatSynced(w.doc.id, { hash: w.remoteHash, localHash, syncedAt: now });
          if (w.fromMachine && w.fromMachine !== machine) this.db.setMeta(recapMetaKey(w.doc.id), { from: w.fromMachine });
          counts[w.count]++;
          changedChatIds.push(w.doc.id);
          break;
        }
        case 'delete': {
          if (this.host.isRunning(w.session.id)) {
            counts.skipped++;
            break;
          }
          this.db.deleteSession(w.session.id, { recordSyncDeletion: false });
          this.db.deleteMeta(recapMetaKey(w.session.id));
          await this.host.onSyncDeletedChat?.(w.session).catch(() => {});
          counts.deleted++;
          changedChatIds.push(w.session.id);
          break;
        }
      }
    }
    this.db.setMeta(lastSyncMetaKey(repoKey), { at: now, machine });
    return { workspaceId: ws.id, repoKey, ...counts, squashed, attempts: attempt, changedChatIds };
  }
}
