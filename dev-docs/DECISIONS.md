# Decisions

Read only when a change touches one of these. Each entry: date, choice, reason, what would make us change it.

## 2026-12-27 — Steam Deck Gaming Mode: the app starts KDE's keychain itself
- **Choice:** In Gaming Mode only, and only if no keychain is running, the desktop app starts `ksecretd` and `kwalletd6` for as long as it runs. If the wallet doesn't open within 5 seconds (it has a password), it ends them and the logins show as "Locked in Gaming Mode".
- **Reason:** One change unlocks the app's tokens, `gh`, `git push` and `agy` with the protection they have in Desktop Mode. A login kept in memory or behind a PIN would not cover `agy`; token files would leave tokens readable on disk; a system service would change SteamOS outside the app.
- **Details found by testing:** The services abort without `QT_QPA_PLATFORM=offscreen`. Electron needs `password-store=kwallet6` before `ready`, since it doesn't recognise KDE under gamescope. `ksecretd` writes changes to disk seconds later; of the calls tried, only Secret Service `Lock` made it write at once (`sync`, `close` and `closeAllWallets` did not).
- **Change if:** SteamOS starts a keychain in Gaming Mode, or wallets with a password turn out to be common (then show the password prompt).

## 2026-12-27 — Saved tokens: system keychain by default, key file as a labelled fallback
- **Choice:** The desktop app wraps the key of `credentials.enc.json` with Electron safeStorage, also in the portable exe and AppImage. The key file `.key` stays for computers without a keychain and for users who turn on **Portable data folder**. A protected file is locked, not replaced, where the keychain is missing (terminal app, or a Steam Deck in Gaming Mode whose wallet has a password).
- **Reason:** Both released builds are portable, so leaving portable use on the key file would have protected nobody. The wrapped key is inside the encrypted file, so one rename switches both.
- **Change if:** Many users carry the folder between computers, or the terminal app needs the tokens (it would need its own keychain access).

## 2026-12-26 — MoE models larger than VRAM: llama.cpp's `--moe-cache-fit`, on by default for CUDA only
- **Choice:** For MoE models (`{arch}.expert_count` in the GGUF header) the built-in engine passes only `--moe-cache-fit` and lets llama.cpp pick the rest. Default on for CUDA, off elsewhere (the user can turn it on). It is passed only if the installed build lists it in `--help`, and never over a manual GPU layers value or extra arguments that control offloading. A failed load is retried once without it, then the usual context halving applies. GPU memory comes from `nvidia-smi`, the amdgpu sysfs files or the Windows driver registry key, not from `llama-server --list-devices`.
- **Reason:** llama.cpp knows the free memory and the size of each buffer better than we could guess, and it changes nothing when the model fits. The Vulkan fast path (ggml-org/llama.cpp PRs 34968 and 34984) was still open on this date. `--list-devices` needs an installed engine, reports reserved and shared memory as one number (9216 MiB on a Steam Deck with 1 GB + 8 GB) and doesn't say that a GPU is integrated.
- **Change if:** The Vulkan pull requests are merged and measured faster (turn `auto` on for Vulkan in `wantsMoeOffload`), llama.cpp makes this its default, or `--list-devices` starts reporting integrated GPUs.

## 2026-12-23 — Chat sync: per-chat merge, orphan branch, passphrase key, strict caps, recap by default
- **Choice:** Chats sync as one encrypted file per chat plus a plain manifest (see `dev-docs/CHAT_SYNC.md`). Merging is per chat with hashes and tombstones; when both sides changed, both are kept (the remote one as a "(from <machine>)" copy) instead of merging messages. Files live on a squashed orphan branch `localcode-chats` in the workspace's repo. The key comes from a user passphrase with scrypt (salt in each file header), not from the local `.key` file. Exports are capped (no images/binaries, 4 KB text attachments, 1 KB tool output, no thinking, 512 KB per chat compressed). A continued synced chat gets a short recap by default instead of the full history.
- **Reason:** Per-chat files keep conflicts small and never lose work; an orphan branch needs no new service and stays out of the code history; the local `.key` differs per machine, so only a passphrase works on every computer, and GitHub never sees plain text; caps keep the repo small; a recap saves context and quota.
- **Change if:** Users need message-level merging, the repo size grows despite the caps, or a cloud-folder target replaces git for most users.

## 2026-12-21 — Two push paths: LocalCode auto-push, otherwise the agent pushes
- **Choice:** In LocalCode chats with "Always push" on, the app commits and pushes after each turn (rule in the managed `AGENTS.md` block). Agents running on their own (Claude Code, Antigravity) commit and push to `work` themselves when a task is finished and tested.
- **Reason:** Keeps every computer in sync whichever tool did the work, without double commits inside LocalCode.
- **Change if:** LocalCode's auto-push is removed or becomes the only way the repo is used.

## 2026-12-21 — Agent rules adopted from the new-project starter prompt
- **Choice:** `AGENTS.md` holds all shared rules (start-of-chat check, quota saving, testing, local tools); `CLAUDE.md` only imports it; `.claude/settings.json` caps output sizes, blanks attribution and denies reading secrets and build output.
- **Reason:** One source of truth for Claude Code, Antigravity and local models, at a low context cost per chat.
- **Change if:** `AGENTS.md` grows past about 150 lines (move details to `docs/`), or a tool stops reading `AGENTS.md`.

## 2026-12-21 — `.gitattributes` with `* text=auto`
- **Choice:** Normalise text files to LF in git; mark binaries.
- **Reason:** The repo is used from Windows and the Steam Deck; CRLF/LF differences broke auto-commit before.
- **Change if:** A tool needs CRLF files in the repo (add a per-file `eol=crlf` rule instead).

## 2026-12-21 — Voice input: no microphone over the phone remote's plain HTTP
- **Choice:** The phone remote stays plain HTTP. On a page that isn't a secure context (`window.isSecureContext` is false, e.g. `http://192.168.x.x:4112`) the composer shows a disabled mic button whose tooltip explains why. No self-signed HTTPS listener. Users who want voice on the phone can put LocalCode behind real HTTPS (e.g. Tailscale Serve), and the mic works there without changes.
- **Reason:** Browsers only allow `getUserMedia` on HTTPS or localhost. A self-signed certificate means a full-page warning on every phone, a per-device trust step on iOS, certificate files to create and renew, and a second listener to secure. That is a lot of work and risk for a feature that already works on the PC.
- **Change if:** Many people use voice from the phone, or the phone remote gets HTTPS for another reason (then the mic simply appears).

## 2026-12-21 — Voice input engine: whisper.cpp `whisper-server` prebuilt binaries
- **Choice:** Speech-to-text runs locally with `whisper-server` from `ggml-org/whisper.cpp` releases, installed like llama.cpp. Only `bNNNN` releases carry binaries (the `vX.Y.Z` releases have none). Windows x64: CPU (`whisper-bin-x64.zip`, ~9 MB) or CUDA (`whisper-bin-win-cuda-12.4.0-x64.zip`, ~735 MB, includes the CUDA runtime); Windows arm64: CPU. Linux x64/arm64: CPU only (`whisper-bin-ubuntu-*.tar.gz`, no Vulkan or CUDA build). macOS: no `whisper-server` binary is published (only an iOS/macOS xcframework), so voice input says it is unavailable there; we don't build from source. Only multilingual models (never `.en`) are offered.
- **Reason:** No paid service, no ffmpeg (the browser converts audio to 16 kHz mono WAV), and the same install/run pattern as the built-in engine. Building whisper.cpp ourselves would mean a toolchain in CI for each platform.
- **Change if:** ggml-org starts publishing Linux GPU or macOS server builds (add a variant to `whisperSupportedVariants`), or the Steam Deck CPU turns out too slow (consider building a Vulkan binary in CI).

## 2026-12-23 — Brand renamed from LocalCode to AgenticDeck
- **Choice:** The public brand is "AgenticDeck – local-first agentic coding studio" (UI text, window title, package descriptions, `productName`/`executableName`, release files `AgenticDeck-win-x64.exe` / `AgenticDeck-x86_64.AppImage`, docs and the built-in project ruleset). Internal names keep the old name: `local_code_data/`, `~/.local_code`, `LOCAL_CODE_HOME`, the `localcode-chats` branch, the LCS1 format, preset ids, database names, the `@local-code/*` packages, code identifiers, and the `%TEMP%\LocalCode-app` unpack folder. The Windows/Electron `appId` was later bumped to `dev.agenticdeck.desktop` (same day) so old `LocalCode-win-x64.exe` taskbar pins never group with or silently shadow `AgenticDeck-win-x64.exe`.
- **Reason:** Renaming internal data/sync/firewall names would orphan existing chats, settings, synced chat history and firewall decisions; keeping the old `appId` alongside the renamed `.exe`, however, caused old pins to launch the old binary and group visually with the new app.
- **Change if:** A migration that moves the data folder and sync branch safely is written; until then never rename them.

## 2026-12-27 — Built-in engine: fit the context to free memory before loading
- **Choice:** Before a load, the app estimates its memory from the GGUF header and compares it with the RAM free right now. On GPUs that share the RAM it lowers the context (default at most 32K under 32 GB) and refuses a model that doesn't fit at 8K, unless the user confirms. Elsewhere it only lowers the default.
- **Reason:** On a Steam Deck the 70% default gave Qwen3.5 4B and 9B a 183,296-token context. The Vulkan driver accepted it, so the out-of-memory retry never ran; RAM and swap filled up and the system killed llama-server, parts of Steam and then AgenticDeck. The estimate matches a measured load: Qwen3.5 4B at 16K needed about 4 GB.
- **Change if:** llama.cpp itself limits a load to the system's free RAM on shared-memory GPUs, or the estimate turns out far too high for sliding-window models (they count in full).
