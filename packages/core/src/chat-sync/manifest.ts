import { CHAT_SYNC_MANIFEST_VERSION, type ChatSyncManifest } from './types.js';

/** Path of the manifest inside the sync store (plain JSON: ids, times and hashes, no chat content). */
export const CHAT_SYNC_MANIFEST_PATH = 'manifest.json';

export function emptyManifest(): ChatSyncManifest {
  return { version: CHAT_SYNC_MANIFEST_VERSION, chats: {}, deleted: {} };
}

export function serializeManifest(manifest: ChatSyncManifest): string {
  const sortKeys = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  return `${JSON.stringify({ ...manifest, chats: sortKeys(manifest.chats), deleted: sortKeys(manifest.deleted) }, null, 2)}\n`;
}

/** Parses a manifest; missing or empty input gives an empty manifest. Throws for a newer version. */
export function parseManifest(text: string | Uint8Array | null | undefined): ChatSyncManifest {
  if (text == null) return emptyManifest();
  const raw = typeof text === 'string' ? text : Buffer.from(text).toString('utf8');
  if (!raw.trim()) return emptyManifest();
  let data: Partial<ChatSyncManifest>;
  try {
    data = JSON.parse(raw) as Partial<ChatSyncManifest>;
  } catch {
    throw new Error('Chat sync manifest is not valid JSON.');
  }
  const version = typeof data.version === 'number' ? data.version : CHAT_SYNC_MANIFEST_VERSION;
  if (version > CHAT_SYNC_MANIFEST_VERSION) {
    throw new Error(`Chat sync manifest version ${version} is newer than this AgenticDeck supports; update AgenticDeck.`);
  }
  const chats: ChatSyncManifest['chats'] = {};
  for (const [id, e] of Object.entries(data.chats ?? {})) {
    if (e && typeof e.hash === 'string' && typeof e.updatedAt === 'number') {
      chats[id] = { updatedAt: e.updatedAt, hash: e.hash, lastWriterMachine: String(e.lastWriterMachine ?? '') };
    }
  }
  const deleted: ChatSyncManifest['deleted'] = {};
  for (const [id, at] of Object.entries(data.deleted ?? {})) if (typeof at === 'number') deleted[id] = at;
  return { version: CHAT_SYNC_MANIFEST_VERSION, chats, deleted, ...(typeof data.keyCheck === 'string' ? { keyCheck: data.keyCheck } : {}) };
}
