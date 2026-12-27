import type { ApprovalMode, MessageRole, PlanItem, SessionBackend, ThinkingMode } from '../types/index.js';

/** Version of the exported chat document (`ChatSyncDocument.format`). */
export const CHAT_SYNC_DOC_FORMAT = 1;
/** Version of the manifest (`ChatSyncManifest.version`). */
export const CHAT_SYNC_MANIFEST_VERSION = 1;

/** A tool call as synced: arguments may be shortened (see `capToolArguments`). */
export interface SyncedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** An attachment as synced: text files keep up to 4 KB, everything else becomes a placeholder. */
export interface SyncedAttachment {
  name: string;
  mimeType: string;
  /** Text body (capped) or the "[attachment <name> not synced]" placeholder. */
  text: string;
  /** True when `text` is a placeholder or was cut. */
  truncated?: boolean;
}

export interface SyncedMessage {
  id: string;
  turnId: string;
  role: MessageRole;
  content: string;
  toolCalls?: SyncedToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  attachments?: SyncedAttachment[];
  createdAt: number;
}

/** Notes about what the size cap removed, written into the file so the reader can tell. */
export interface ChatSyncTruncation {
  /** Tool outputs replaced by a placeholder to fit the 512 KB cap (oldest first). */
  droppedToolOutputs: number;
  /** Message bodies shortened to fit the 512 KB cap (oldest first). */
  trimmedMessages: number;
  note: string;
}

/** Model choices that don't depend on the machine. */
export interface ChatSyncModels {
  modelId: string | null;
  claudeModel: string | null;
  antigravityModel: string | null;
  /** Absent in chats synced by older versions. */
  codexModel?: string | null;
}

/**
 * One synced chat. Holds only workspace-independent fields: no paths, worktree, CLI session ids
 * or attachment files.
 */
export interface ChatSyncDocument {
  format: number;
  id: string;
  title: string;
  backend: SessionBackend;
  models: ChatSyncModels;
  thinkingMode: ThinkingMode | null;
  approvalMode: ApprovalMode;
  systemPromptPresetId: string | null;
  systemPromptOverride: string | null;
  includeProjectInstructions: boolean;
  enabledMcpServers: string[] | null;
  compactedSummary: string | null;
  plan: PlanItem[];
  messages: SyncedMessage[];
  createdAt: number;
  updatedAt: number;
  lastWriterMachine: string;
  truncated?: ChatSyncTruncation;
}

export interface ChatSyncManifestEntry {
  updatedAt: number;
  /** `chatContentHash` of the document (plain JSON, before compression and encryption). */
  hash: string;
  lastWriterMachine: string;
}

export interface ChatSyncManifest {
  version: number;
  chats: Record<string, ChatSyncManifestEntry>;
  /** Tombstones: chat id → deletedAt. Stops a deleted chat coming back from another machine. */
  deleted: Record<string, number>;
  /** Optional encrypted known value so a passphrase can be checked before reading chats. */
  keyCheck?: string;
}
