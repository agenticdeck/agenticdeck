# Decisions

Read only when a change touches one of these. Each entry: date, choice, reason, what would make us change it.

## 2026-12-30 — Job chains and schedules start in Auto-Edit; Auto-All is a per-folder opt-in
- **Choice:** New job chains and schedules default to `approvalMode: 'auto-edit'`. They default to `'auto-all'` only in a trusted folder with **Allow autonomous Auto-All** on, and can't use it anywhere else. Replaces the 2026-12-29 decision to default chains to `'auto-all'`.
- **Reason:** Auto-All turns off the CLIs' own permission prompts, so running it unattended should be a deliberate choice for each folder. The cost is that an Auto-Edit chain can stop and wait for an approval; one switch per folder brings hands-off runs back.
- **Change if:** The sandbox is on by default and covers everything a chain runs (`docs/ROADMAP.md`, Phase 19), so that Auto-All is contained without the opt-in.

## 2026-12-30 — One developer on their own machine; no team or enterprise features
- **Choice:** AgenticDeck stays a local app for one developer running several agents. No shared accounts, RBAC, SSO, central secrets, multi-user server or hosted runtime. Teams are served through Pull Request delivery and the headless runner in their own CI. The effort goes to wider sandbox coverage and faster fixes when an agent CLI changes (`docs/ROADMAP.md`, Phase 19).
- **Reason:** An outside review rated it a good personal cockpit but not a team control plane. Team features would need a server, accounts and support that contradict local-first, and they compete with established platforms. Sandbox gaps and CLI changes affect every current user.
- **Change if:** Several real users ask for the same team feature and it can work without a server run by us.

## 2026-12-29 — Plans: a thin layer above job chains, continuing when the review is clean
- **Choice:** A Plan is a Markdown file in the repo (goals, phases, checks, finished phases) plus live state in the app database. Each phase runs as a normal job chain whose jobs are written when the phase starts. By default the next phase starts by itself only after a clean review; each phase can also be set to always continue or to wait. Built in three steps: started by hand, then automatic review, then hands-off.
- **Reason:** One huge chain would use job prompts that are out of date by the later phases, and testing only at the end lets later phases build on earlier bugs. A file travels between computers and any agent can read it.
- **Change if:** Reviews often call good phases unclean (then loosen the rule), or generated job lists need heavy editing by hand (then stay with manual start).

## 2026-12-29 — Helper model is a second `llama-server`, not router mode
- **Choice:** The optional small helper model runs in its own `llama-server` process next to the main one. `llama-server` router mode (`--models-dir`) is not used.
- **Reason:** The main model keeps its load plan, retries, slot cache and speculation exactly as before, and the helper can be refused or evicted on our own free-memory check. The router's memory limit is off by default, so it would not protect the Steam Deck or other shared-RAM machines from running out of memory.
- **Change if:** Router mode gets a memory limit that is on and reliable by default and keeps the per-model options the main model needs.

## 2026-12-29 — Codex chats use `app-server`, with `codex exec` kept as a fallback
- **Choice:** Codex turns run over `codex app-server` (approval cards, permission rules). `codex exec --json` still runs code reviews, scheduled prompts, side questions, turns where the installed Codex has no usable app-server, and everything when the user picks the `exec` setting.
- **Reason:** An older or changed Codex must not leave chats unable to run, unattended and read-only turns need no cards, and the app-server client was written from the openai/codex source and has not yet been tested with a real binary.
- **Change if:** The live test (`docs/CODEX_LIVE_TEST.md`) passes and `app-server` stays stable over several Codex releases (then consider dropping the fallback for chat turns).

## 2026-12-29 — Steam Deck real-hardware eval (Phase 12c, partial — PC GPU pass pending)
- **Choice:** Keep `q8_0` KV-cache quantization (`kvCacheQuant: 'auto'`), Phase 12b KV-cache disk slots (`--slot-save-path`, `--slots`, `--cache-reuse 256`), and observation masking (`OBSERVATION_MASK_THRESHOLD = 0.58`) enabled by default. Keep **Search by meaning** (`nomic-embed-text-v1.5`) as opt-in / off by default until desktop PC testing finishes.
- **Measured on Steam Deck (AMD APU shared RAM, Vulkan `llama-b13735`, `Qwen3.5-4B-Q4_K_M`, 16K ctx, thinking off):**
  - **`q8_0` vs `f16` KV cache (`scripts/eval/run.mjs`):** `q8_0` cut GPU memory (`VRAM+GTT`) from +5,724 MiB to +3,600 MiB (−2,124 MiB / −37%, leaving 5,728 MiB vs 1,504 MiB free RAM), sped up model load 24% (10.04 s vs 13.14 s), and cut total eval wall time 24% (114.07 s vs 150.26 s). Pass rate was 4/7 vs 5/7 (`dedupe-preserve-order` missed trailing-slash trimming on 4B); accuracy should be re-checked on larger PC GPU models, while on Steam Deck `q8_0` is required for OOM headroom.
  - **KV-cache disk slots:** On a 3,233-token chat (including 3 hybrid DeltaNet context checkpoints), cold prefill took 21.07 s (152 tok/s); `POST /slots/0?action=save` took 0.65 s (255.2 MiB on disk); after evicting slot 0 with another chat, `POST /slots/0?action=restore` took 0.19 s and warm follow-up prefill took 1.01 s (`f_keep = 0.989`) — **1.20 s vs 21.07 s (~17.5× faster chat switching)**. On hybrid DeltaNet+attention models (`Qwen3.5`), `llama-server` logs `cache_reuse is not supported by this context, it will be disabled` and continues loading cleanly without needing a fallback retry; pure-transformer models use `--cache-reuse 256`.
  - **Observation masking:** Masking a bulky 120-line tool output dropped follow-up prefill from 2.48 s (3,125 cached tokens) to 1.17 s on the very first turn after masking (even without `--cache-reuse`) and 0.60 s on subsequent turns (**4.1× faster**).
  - **Search by meaning:** ~750 LOC prod (+ 351 LOC tests), zero RAM/token overhead when disabled.
- **Pending (PC GPU next week):** Re-run `scripts/eval/run.mjs` (`f16` vs `q8_0`) on larger desktop GPU models, complete the Hashline vs `old_text` A/B pass (interrupted on Deck after 4/4 `old_text` passes when another app tightened free RAM), and finalize whether to keep or retire **Search by meaning**.
- **Change if:** Desktop GPU testing shows a meaningful `q8_0` accuracy drop on larger coding models, Hashline fails to beat `old_text` on real edits, or **Search by meaning** proves redundant and burdensome to maintain.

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

## 2026-12-29 — Brainstormed external tools rejected
- **Choice:** Do not bundle, require, or rewrite AgenticDeck around: `JuliusBrussee/caveman` CLI/proxy, `mksglu/context-mode`, `rtk-proxy`, `steveyegge/beads`, `oh-my-claudecode`, `Roo Code`, `pi-mono`/`opencode`, cloud phone relays, or heavy external binary/account setups.
- **Reason:** `caveman` CLI/proxy sends telemetry by default and duplicates app prompt rules (we adopt only the concise-reply rule in our built-in ruleset); `context-mode` uses ELv2 (non-OSI, incompatible with AGPL-3.0); `rtk-proxy` uses BUSL-1.1; `beads` adds a Go+Dolt dependency duplicating SQLite chains/plans; `oh-my-claudecode` burns multi-Claude quota duplicating cross-agent chains; `Roo Code` was archived in May 2026; a `pi-mono`/`opencode` core rewrite loses checkpoints, file tracking, and Steam Deck guards; cloud phone relays break the local-first policy; heavy external binaries/accounts hurt the beginner-friendly zero-config goal.
- **Change if:** A tool moves to a compatible OSI license, removes default telemetry/external runtimes, or solves a gap that AgenticDeck's own SQLite/worktree/engine layers cannot cover cleanly.
