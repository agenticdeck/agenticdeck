import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { MessageAttachment, Session, StoredMessage } from '../types/index.js';
import type { ChatSyncCipher } from './crypto.js';
import {
  CHAT_SYNC_DOC_FORMAT,
  type ChatSyncDocument,
  type SyncedAttachment,
  type SyncedMessage,
  type SyncedToolCall,
} from './types.js';

/** Strict caps applied on export. */
export const CHAT_SYNC_CAPS = {
  /** Text attachment body. */
  textAttachmentBytes: 4 * 1024,
  /** Tool output (tool message content) and serialized tool call arguments. */
  toolOutputBytes: 1024,
  /** Whole chat after gzip (before encryption, which adds a fixed 52 bytes). */
  chatCompressedBytes: 512 * 1024,
  /** What a message body is cut to when the chat is still over the size cap. */
  trimmedBodyBytes: 200,
} as const;

/** Session fields read by `exportChat` (machine-specific ones are ignored). */
export type ExportableSession = Pick<
  Session,
  'id' | 'title' | 'backend' | 'modelId' | 'approvalMode' | 'plan' | 'compactedSummary' | 'createdAt' | 'updatedAt'
> &
  Partial<
    Pick<
      Session,
      | 'enabledMcpServers'
      | 'systemPromptPresetId'
      | 'systemPromptOverride'
      | 'includeProjectInstructions'
      | 'thinkingMode'
      | 'claudeModel'
      | 'antigravityModel'
      | 'codexModel'
    >
  >;

export interface ExportChatOptions {
  /** Name of this machine, stored as `lastWriterMachine`. */
  machine: string;
  caps?: Partial<typeof CHAT_SYNC_CAPS>;
}

/** Cuts a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; cut: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return { text, cut: false };
  let out = Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxBytes)).toString('utf8');
  // A split multi-byte character decodes as U+FFFD at the end: drop it.
  while (out.endsWith('\uFFFD') && Buffer.byteLength(out, 'utf8') > 0) out = out.slice(0, -1);
  return { text: out, cut: true };
}

function cutWithNote(text: string, maxBytes: number, what: string): string {
  const { text: head, cut } = truncateUtf8(text, maxBytes);
  if (!cut) return text;
  const kb = (Buffer.byteLength(text, 'utf8') / 1024).toFixed(1);
  return `${head}\n[${what} cut for sync: ${kb} KB total]`;
}

export function attachmentPlaceholder(name: string): string {
  return `[attachment ${name} not synced]`;
}

function isTextAttachment(a: MessageAttachment): boolean {
  return a.kind === 'file' && typeof a.textContent === 'string' && !a.mimeType.startsWith('image/');
}

function exportAttachments(msg: StoredMessage, maxBytes: number): SyncedAttachment[] | undefined {
  const out: SyncedAttachment[] = [];
  for (const a of msg.attachments ?? []) {
    if (a.mention) continue; // rebuilt from the workspace on the other machine
    if (isTextAttachment(a)) {
      const { text, cut } = truncateUtf8(a.textContent!, maxBytes);
      out.push({ name: a.name, mimeType: a.mimeType, text: cut ? `${text}\n[cut for sync]` : text, ...(cut ? { truncated: true } : {}) });
    } else {
      out.push({ name: a.name, mimeType: a.mimeType, text: attachmentPlaceholder(a.name), truncated: true });
    }
  }
  (msg.images ?? []).forEach((img, i) => {
    const name = `image-${i + 1}`;
    out.push({ name, mimeType: img.mimeType, text: attachmentPlaceholder(name), truncated: true });
  });
  return out.length ? out : undefined;
}

function exportToolCalls(msg: StoredMessage, maxBytes: number): SyncedToolCall[] | undefined {
  if (!msg.toolCalls?.length) return undefined;
  return msg.toolCalls.map((c) => {
    const json = JSON.stringify(c.arguments ?? {});
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) return { id: c.id, name: c.name, arguments: c.arguments ?? {} };
    return { id: c.id, name: c.name, arguments: { _truncated: truncateUtf8(json, maxBytes).text } };
  });
}

function exportMessage(msg: StoredMessage, caps: typeof CHAT_SYNC_CAPS): SyncedMessage {
  const out: SyncedMessage = {
    id: msg.id,
    turnId: msg.turnId,
    role: msg.role,
    content: msg.role === 'tool' ? cutWithNote(msg.content, caps.toolOutputBytes, 'tool output') : msg.content,
    createdAt: msg.createdAt,
  };
  const toolCalls = exportToolCalls(msg, caps.toolOutputBytes);
  if (toolCalls) out.toolCalls = toolCalls;
  if (msg.toolCallId) out.toolCallId = msg.toolCallId;
  if (msg.toolName) out.toolName = msg.toolName;
  if (msg.isError) out.isError = true;
  const attachments = exportAttachments(msg, caps.textAttachmentBytes);
  if (attachments) out.attachments = attachments;
  // thinking, diff, filePath (a local path) and image bytes are never synced.
  return out;
}

/** gzip size of the document's JSON: what the 512 KB cap measures. */
export function compressedSize(doc: ChatSyncDocument): number {
  return zlib.gzipSync(Buffer.from(JSON.stringify(doc), 'utf8')).length;
}

const DROPPED_TOOL_OUTPUT = '[tool output dropped: chat over the sync size cap]';

/** Smallest k in [0, n] for which fits(k) is true (fits is monotone), or -1 if none. */
function smallestFitting(n: number, fits: (k: number) => boolean): number {
  if (fits(0)) return 0;
  if (!fits(n)) return -1;
  let lo = 0;
  let hi = n; // fits(hi) true, fits(lo) false
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Applies the 512 KB compressed cap: drops the oldest tool outputs first, then trims the oldest
 * message bodies, then (last resort) leaves out the oldest messages. Records what it did in `truncated`.
 */
export function applySizeCap(doc: ChatSyncDocument, caps: typeof CHAT_SYNC_CAPS = CHAT_SYNC_CAPS): ChatSyncDocument {
  const limit = caps.chatCompressedBytes;
  if (compressedSize(doc) <= limit) return doc;
  const base = doc.messages;
  const toolIdx = base.map((m, i) => (m.role === 'tool' && m.content !== DROPPED_TOOL_OUTPUT ? i : -1)).filter((i) => i >= 0);

  const withDropped = (k: number): SyncedMessage[] => {
    const drop = new Set(toolIdx.slice(0, k));
    return base.map((m, i) => (drop.has(i) ? { ...m, content: DROPPED_TOOL_OUTPUT, toolCalls: undefined } : m));
  };
  const withTrimmed = (msgs: SyncedMessage[], k: number): SyncedMessage[] =>
    msgs.map((m, i) => {
      if (i >= k) return m;
      const t: SyncedMessage = { ...m, content: cutWithNote(m.content, caps.trimmedBodyBytes, 'message') };
      if (t.attachments) t.attachments = t.attachments.map((a) => ({ ...a, text: attachmentPlaceholder(a.name), truncated: true }));
      if (t.toolCalls) t.toolCalls = t.toolCalls.map((c) => ({ ...c, arguments: {} }));
      return t;
    });
  const build = (messages: SyncedMessage[], dropped: number, trimmed: number, omitted: number): ChatSyncDocument => {
    const parts = [`${dropped} oldest tool output(s) dropped`];
    if (trimmed) parts.push(`${trimmed} oldest message(s) trimmed`);
    if (omitted) parts.push(`${omitted} oldest message(s) left out`);
    return {
      ...doc,
      messages,
      truncated: {
        droppedToolOutputs: dropped,
        trimmedMessages: trimmed,
        note: `Chat was over the ${Math.round(limit / 1024)} KB sync cap: ${parts.join(', ')}.`,
      },
    };
  };
  const fits = (d: ChatSyncDocument) => compressedSize(d) <= limit;

  const k = smallestFitting(toolIdx.length, (n) => fits(build(withDropped(n), n, 0, 0)));
  if (k >= 0) return build(withDropped(k), k, 0, 0);
  const allDropped = withDropped(toolIdx.length);
  const t = smallestFitting(base.length, (n) => fits(build(withTrimmed(allDropped, n), toolIdx.length, n, 0)));
  if (t >= 0) return build(withTrimmed(allDropped, t), toolIdx.length, t, 0);
  const allTrimmed = withTrimmed(allDropped, base.length);
  const o = smallestFitting(base.length, (n) => fits(build(allTrimmed.slice(n), toolIdx.length, base.length, n)));
  const omitted = o === -1 ? base.length : o;
  return build(allTrimmed.slice(omitted), toolIdx.length, base.length, omitted);
}

/** Builds the synced document for one chat, with every cap applied. */
export function exportChat(session: ExportableSession, messages: StoredMessage[], options: ExportChatOptions): ChatSyncDocument {
  const caps = { ...CHAT_SYNC_CAPS, ...options.caps };
  const doc: ChatSyncDocument = {
    format: CHAT_SYNC_DOC_FORMAT,
    id: session.id,
    title: session.title,
    backend: session.backend,
    models: {
      modelId: session.modelId ?? null,
      claudeModel: session.claudeModel ?? null,
      antigravityModel: session.antigravityModel ?? null,
      codexModel: session.codexModel ?? null,
    },
    thinkingMode: session.thinkingMode ?? null,
    approvalMode: session.approvalMode,
    systemPromptPresetId: session.systemPromptPresetId ?? null,
    systemPromptOverride: session.systemPromptOverride ?? null,
    includeProjectInstructions: session.includeProjectInstructions ?? true,
    enabledMcpServers: session.enabledMcpServers ?? null,
    compactedSummary: session.compactedSummary ?? null,
    plan: session.plan ?? [],
    messages: [...messages].sort((a, b) => a.createdAt - b.createdAt).map((m) => exportMessage(m, caps)),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastWriterMachine: options.machine,
  };
  return applySizeCap(doc, caps);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Content hash used in the manifest; ignores `lastWriterMachine` so the same content from two machines matches. */
export function chatContentHash(doc: ChatSyncDocument): string {
  const { lastWriterMachine: _ignored, ...rest } = doc;
  return crypto.createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/** Path of a chat's file inside the sync store. */
export function chatFilePath(chatId: string): string {
  return `chats/${chatId}.lcchat`;
}

/** JSON → gzip → AES-256-GCM. */
export function encodeChatDocument(doc: ChatSyncDocument, cipher: ChatSyncCipher): Buffer {
  return cipher.encrypt(JSON.stringify(doc));
}

/** Reverses `encodeChatDocument`. Throws `ChatSyncCryptoError` for a wrong passphrase, Error for a bad document. */
export function decodeChatDocument(file: Uint8Array, cipher: ChatSyncCipher): ChatSyncDocument {
  const json = cipher.decrypt(file).toString('utf8');
  let doc: unknown;
  try {
    doc = JSON.parse(json);
  } catch {
    throw new Error('Synced chat is not valid JSON.');
  }
  const d = doc as Partial<ChatSyncDocument>;
  if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !Array.isArray(d.messages) || typeof d.format !== 'number') {
    throw new Error('Synced chat document is missing required fields.');
  }
  if (d.format > CHAT_SYNC_DOC_FORMAT) {
    throw new Error(`Synced chat format ${d.format} is newer than this AgenticDeck supports; update AgenticDeck.`);
  }
  return d as ChatSyncDocument;
}

/** Copy of a remote document for keep-both: new id, "(from <machine>)" title suffix. */
export function conflictCopy(doc: ChatSyncDocument, newId: string): ChatSyncDocument {
  const suffix = ` (from ${doc.lastWriterMachine || 'another computer'})`;
  return { ...doc, id: newId, title: doc.title.endsWith(suffix) ? doc.title : `${doc.title}${suffix}` };
}
