/**
 * Per-chat composer drafts: each chat keeps its own unsent text and attachments.
 * Text drafts are mirrored to localStorage so they survive a reload; attachments
 * stay in memory only (they can be large data URLs).
 */

export const DRAFTS_STORAGE_KEY = 'local_code.composerDrafts';

/** Max characters kept per stored draft, so localStorage can't fill up. */
export const MAX_STORED_DRAFT_LENGTH = 100_000;

/** Key of the composer draft for a chat, or for the "new chat" view of a workspace. */
export function draftKey(sessionId: string | null, workspaceId: string | null): string {
  if (sessionId) return sessionId;
  return `new:${workspaceId ?? 'none'}`;
}

/** Returns a copy with `key` set to `value`; empty values remove the entry. */
export function setDraftEntry<T>(
  map: Record<string, T>,
  key: string,
  value: T,
  isEmpty: (v: T) => boolean
): Record<string, T> {
  if (isEmpty(value)) return removeDraftEntry(map, key);
  if (map[key] === value) return map;
  return { ...map, [key]: value };
}

export function removeDraftEntry<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

/** Reads stored text drafts; anything malformed is ignored. */
export function parseStoredDrafts(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.length > 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** Serializes text drafts for storage, dropping blank ones and capping their length. */
export function serializeDrafts(drafts: Record<string, string>): string {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(drafts)) {
    if (value.trim().length === 0) continue;
    out[key] = value.slice(0, MAX_STORED_DRAFT_LENGTH);
  }
  return JSON.stringify(out);
}

/** Set once this browser's old local-only drafts have been uploaded to the daemon. */
export const DRAFTS_SYNCED_STORAGE_KEY = 'local_code.composerDraftsSynced';

/**
 * Applies the daemon's drafts (shared by the PC and the phone) over the local ones.
 * Keys in `keepLocal` (edited here and not sent yet) keep their local text, or stay
 * cleared if they were cleared here.
 */
export function mergeServerDrafts(
  local: Record<string, string>,
  server: Record<string, { text: string }>,
  keepLocal: ReadonlySet<string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(server)) {
    if (value && typeof value.text === 'string' && value.text.length > 0) out[key] = value.text;
  }
  for (const key of keepLocal) {
    const value = local[key];
    if (value && value.length > 0) out[key] = value;
    else delete out[key];
  }
  return out;
}
