# Chat sync

Chats can be synced between computers through the GitHub repo of their workspace, as encrypted
files. This page describes the format and merge rules (`packages/core/src/chat-sync/`, Job 1),
the git storage, daemon sync and recap (Job 2) and the planned cloud-folder target.

## Which chats go where: the repo key

Chats are grouped per GitHub repo, not per local folder, because the folder path differs between
machines. `normalizeGitHubRemote(url)` turns any GitHub remote into a lowercase `owner/repo` key:
`git@github.com:u/r.git`, `ssh://git@github.com[:22]/u/r`, `https://[token@]github.com/u/r[.git][/]`,
`git://github.com/u/r` and `github.com/u/r` all give `u/r`. Anything else (GitLab, local paths,
URLs with extra path parts) gives `null`: that workspace can't sync.

## Files in the store

| Path | Content |
|---|---|
| `manifest.json` | Plain JSON (no chat content): ids, times, hashes, tombstones, key check. |
| `chats/<id>.lcchat` | One encrypted document per chat. |

### Chat document (`ChatSyncDocument`, format 1)

`{format, id, title, backend, models{modelId, claudeModel, antigravityModel}, thinkingMode,
approvalMode, systemPromptPresetId, systemPromptOverride, includeProjectInstructions,
enabledMcpServers, compactedSummary, plan, messages[], createdAt, updatedAt, lastWriterMachine,
truncated?}`

Each message: `{id, turnId, role, content, toolCalls?, toolCallId?, toolName?, isError?,
attachments?[{name, mimeType, text, truncated?}], createdAt}`.

Left out because they belong to one machine: workspace id and paths, `worktreePath` /
`worktreeBranch`, `claudeSessionId`, `antigravityConversationId`, attachment files (`savedPath`,
bytes), message `filePath` and `diff`, and thinking.

### Caps (applied on export, `exportChat`)

- Images and binary attachments → `[attachment <name> not synced]` (inline images are named `image-N`).
- Text attachments: first 4 KB. `@` mention attachments are skipped (rebuilt from the workspace).
- Tool output (tool message content) and each tool call's serialized arguments: 1 KB.
- Thinking: dropped.
- Hard cap 512 KB per chat after gzip. If over: drop the oldest tool outputs first; if still
  over, trim the oldest message bodies to 200 bytes; as a last resort leave out the oldest
  messages. The document's `truncated` field says how many were dropped/trimmed, with a note.

### Manifest (`ChatSyncManifest`, version 1)

`{version, chats: {id: {updatedAt, hash, lastWriterMachine}}, deleted: {id: deletedAt}, keyCheck?}`

- `hash` = SHA-256 of the canonical (sorted keys) JSON of the document without
  `lastWriterMachine`, so the same content written by two machines matches.
- `deleted` tombstones are kept forever (they are tiny): they stop a machine that still has an
  old copy from bringing a deleted chat back.
- `keyCheck` is a small encrypted known value so a wrong passphrase is found before reading chats.

## Encryption

`gzip` then AES-256-GCM. The key comes from the user's sync passphrase with scrypt
(N = 2^15, r = 8, p = 1). File layout:

`"LCS1" | format version (1 byte) | log2 N | r | p | salt (16) | nonce (12) | ciphertext | tag (16)`

The 36-byte header is GCM additional data, so it can't be changed unnoticed. `ChatSyncCipher`
derives the key once per salt and uses a fresh nonce for every file. Decryption throws
`ChatSyncCryptoError` with a `code`: `wrong-passphrase` (also a file changed by someone),
`not-a-sync-file`, `unsupported-version` or `corrupt` — never garbage output.

## Merge rules (`planChatSync`, pure)

Input: local chats `{id, updatedAt, hash}`, the remote manifest, this machine's last-synced
state per chat `{hash, updatedAt}`, optional local deletion times. Merging is per chat; a chat's
"changed" means its hash differs from the last-synced hash (no last-synced state = changed).

| Local | Remote | Result |
|---|---|---|
| present | missing | `upload` |
| missing, never synced here | present | `import` |
| same hash | same hash | unchanged |
| changed | unchanged | `update-remote` |
| unchanged | changed | `update-local` |
| changed | changed (or no history and different) | `keep-both`: local stays and is written under its id; the remote one is imported as a copy with a new id and title `<title> (from <machine>)`, then uploaded |
| unchanged, or older than the deletion | tombstone | `delete-local` |
| changed after the deletion | tombstone | `upload` with `resurrect` (tombstone removed) |
| deleted here (missing locally but synced before) | unchanged, or edited before the deletion | `delete-remote` (file removed, tombstone added) |
| deleted here | edited after the deletion | `import` (the other machine's work comes back) |
| gone | tombstone | forget the last-synced state |

A remote entry newer than its tombstone counts as present. `applyPlanToManifest` builds the
next manifest from the plan and the entries of the documents written.

## Storage targets

`ChatSyncTarget { kind; read(): files; write(files, message) }` — a file with `data: null` in
`write` means delete. Implemented: the git branch target below.

### Git branch target (`GitBranchChatSyncTarget`, `core/src/chat-sync/git-target.ts`)

- Files live on an orphan branch `localcode-chats` in the workspace's own GitHub repo, so they
  never mix with the code history and never touch `work` or `main`.
- Written only with git plumbing: `ls-remote` for the tip, `fetch` into the private ref
  `refs/localcode/chats` (no local branch), a temporary `GIT_INDEX_FILE`, `hash-object`,
  `update-index`, `write-tree`, `commit-tree` (author "LocalCode"), then a push of that ref only.
  The working tree, real index, current branch and Always push commits are never touched.
- A normal write is a fast-forward push on the tip read; if another machine pushed first, the
  push is rejected (`ChatSyncPushRejectedError`) and the daemon reads again, re-plans and retries
  (at most 3 retries).
- Squash rule: when the branch would get more than 50 commits, the write is a single parentless
  commit pushed with `--force-with-lease=refs/heads/localcode-chats:<tip read>`, so old encrypted
  versions don't pile up. This is the one place where history is rewritten on purpose, only by
  the app, and never for `work` or `main`.

### Daemon sync (`daemon/src/runtime/chat-sync.ts`, `ChatSyncService`)

- **Groups by repo key:** the key comes from `remote.origin.url` as configured (not rewritten by
  `insteadOf`), cached per workspace in `chat_sync_repo_keys`. Every local group with the same key
  shares one set of synced chats; never matched by name or path. Imports go to the group that was
  synced. A chat whose id already lives in a group of another repo is skipped.
- **Steps (under the same per-folder git lock as Always push):** read the branch → check the
  passphrase against `keyCheck` → export local chats → `planChatSync` → write remote files and the
  manifest in one commit → only then change this machine (import / replace / delete chats, record
  the synced state). Running chats are skipped (counted in `skipped`) and left for the next sync.
- **Last-synced state** per chat: `sessions.sync_hash` (manifest hash), `sync_local_hash` (this
  machine's export hash at that moment, so a chat whose export differs a little from the synced
  file, e.g. caps applied twice, still counts as unchanged), `synced_at`. Deleting a synced chat
  adds a row to `chat_sync_deletions` (removing a whole group doesn't). `meta:chatSyncLast:<repoKey>`
  holds the last sync time.
- **Import:** a chat keeps its id, times and message ids; `origin_machine` = its last writer;
  `claudeSessionId` / `antigravityConversationId` are cleared. Keep-both copies get new message ids.
- **Machine name:** setting `chatSyncMachineName` ('' = the hostname).
- **Passphrase:** credential store field `chatSyncPassphrase` (separate from the store's own key, so
  the same passphrase works on every computer).
- **API:** `POST /api/workspaces/:id/chat-sync`, `POST /api/chat-sync/all` (each repo key once, in
  turn), `GET /api/workspaces/:id/chat-sync/status` (`in-sync` / `local-changes` / `never-synced`
  / `no-remote` / `no-passphrase`), `GET|PUT /api/chat-sync/passphrase`. A sync result has the
  counts `uploaded`, `imported`, `updated`, `keptBoth`, `deleted`, `skipped`, plus `squashed`,
  `attempts` and `changedChatIds`. Errors carry a `code` (`no-remote`, `no-passphrase`,
  `wrong-passphrase`, `not-found`, `failed`).

### Default short recap

A synced chat has no CLI session on the other machine (`claudeSessionId` etc. are cleared on
import). When a chat imported or updated from another machine continues here
(`meta:chatSyncRecap:<id>`, cleared on the first turn), the agent gets an app-built note before the
prompt, for the model only (the stored message stays as typed), with no model call:

- Default: `[Synced chat]` header, the goal (first user message, trimmed), the last 3 exchanges
  (trimmed), the plan checklist, and the git workspace state (as in the handover note). CLI agents
  replay no transcript, which keeps context and quota small; the full messages stay in the UI.
- Per-chat `chatSyncFullHistory` (`PATCH /api/sessions/:id`, per machine, doesn't change the chat):
  header and git state only, and the CLI replays the whole transcript (`withCliHistory`).
- Local models always get their full history, so they get only the header and git state.

## UI (Job 3)

- Sidebar: **Sync all** next to the Chats heading; a sync button and status dot next to each group
  name (no button for groups without a GitHub remote; the dot's tooltip says why). A toast shows
  the result ("3 uploaded, 2 imported, 1 kept both") or a clear error (no passphrase, wrong
  passphrase, GitHub unreachable, push rejected).
- Imported chats show `from <machine>` in the sidebar and the chat header.
- Settings → **Chat sync**: passphrase (a lost one can't be recovered; the same one is needed on
  every machine), machine name, and where chats are stored.
- Per-chat settings: "Send full history to the agent after sync" (`chatSyncFullHistory`).
- Not yet: sync on open/close, cloud-folder target.

### Cloud-folder target (planned)

A target that reads and writes the same files in a synced folder (Dropbox, OneDrive, Google
Drive, Syncthing...), for repos not on GitHub or users who don't want chats in the repo. Same
format, same manifest and merge rules; only `read`/`write` change.
