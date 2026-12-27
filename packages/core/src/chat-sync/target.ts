/** One file in the sync storage, path relative to its root (e.g. `manifest.json`, `chats/<id>.lcchat`). */
export interface ChatSyncFile {
  path: string;
  /** File bytes; `null` in `write()` means delete the file. */
  data: Uint8Array | null;
}

/**
 * Where synced chats are stored for one repo. Implementations: the `localcode-chats` git orphan
 * branch (Job 2) and later a cloud folder. Paths always use `/`.
 */
export interface ChatSyncTarget {
  /** Short name for logs and UI, e.g. "git-branch" or "cloud-folder". */
  readonly kind: string;
  /** Every file currently stored (data never null). An empty store returns []. */
  read(): Promise<ChatSyncFile[]>;
  /** Writes / deletes the given files in one step; `message` describes the change (commit message). */
  write(files: ChatSyncFile[], message: string): Promise<void>;
}
