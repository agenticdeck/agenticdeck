# AgenticDeck feature map

A map of every feature: what it does, where it lives, and what depends on it.
Read the parts you're about to touch **before** changing code, and update this file
in the same commit when you add, change, rename or remove a feature.

## How to use this file

1. Find the feature you're changing below. Check its **Depends on** and **Used by**.
   Anything listed there can break with your change; check it and its tests.
2. Check the **Compatibility rules** at the end. They protect existing users' data and setups.
3. After the change, update the entry (files, dependencies, tests) and keep links **two-way**: when feature A depends on feature B (or on a shared hub), add A to B's **Used by** too. Add an entry for a new feature.
   **Depends on** and **Used by** are nested lists: one entry per line, in alphabetical order (ignoring `*` and backticks), never joined back into one line. A remark about the whole list goes on the field's own line.
   On an `agenticdeck-chain/` branch, don't edit this file: write the changes to `docs/glossary-notes/<feature>.md` (see **Feature map** in `AGENTS.md`).
4. Run `typecheck` and `vitest`. The listed tests are the minimum that must still pass.

## Architecture in one minute

| Package | Role |
|---|---|
| `packages/core` | Agent loop, LLM client, CLI runners (Claude Code, Antigravity, Codex), git, GitHub, MCP, tools, native engine. No HTTP. |
| `packages/daemon` | Hono HTTP API + WebSocket `/ws` events, SQLite state (`state.db`), `SessionManager` runs turns. |
| `packages/web` | React/Vite UI. Talks only to the daemon (`api.ts` + WebSocket). |
| `packages/desktop` | Electron shell: starts the daemon in-process and opens the web UI. Builds `releases/AgenticDeck-win-x64.exe` / AppImage. |
| `packages/cli` | Headless `local_code run-chain` for CI/containers and a secondary terminal client (`Ink TUI`), using the same daemon. |

Data flow for a chat turn: UI → `POST /api/sessions/:id/turns` → `SessionManager.startTurn`
(`daemon/src/runtime/session-manager.ts`) → one of three backends → `AgentEvent`s over `/ws` → UI.
`SessionManager` tracks active turns across all backends (`activeRuns`, `runningTurns()`, `stopAllTurns()`)
and broadcasts `AgentEvent`s via `subscribe()` — **Close warning**, **Taskbar alert** and **Activity board** depend on this.
`/ws` sends each window only the events of the chat it has open, except `session_status` (also carries `waitingForApproval`), `git_sync` and `turn_file_conflict`, which go to every window (plus `draft_updated`, `turn_queue_updated` and `job_chain_updated`, sent through their own stores) (`broadcastToAll` in `start-server.ts`). On each `subscribe` the daemon sends that window alone a `turn_live_state` snapshot of the chat (see **Live activity restore**).
Messages are stored in SQLite and are the source of truth for the UI and for local-model history.

Data folder (`getLocalCodeHome()`, `core/src/config/paths.ts`): `LOCAL_CODE_HOME`, else
`local_code_data/` next to the portable exe/AppImage, else `~/.local_code`. Holds `state.db`, credentials,
attachments, worktrees, `default-workspace/`, `engines/`, `models/`.

<!-- glossary-index:start -->
## Quick index

| Feature | Section | Lines |
| --- | --- | --- |
| Local-model agent loop | Chat & agent backends | L139-L186 |
| Repo map (workspace outline for local models) | Chat & agent backends | L188-L204 |
| Import graph (`code_impact` tool for local models) | Chat & agent backends | L206-L223 |
| Local model runner: built-in engine, LM Studio or OpenAI-compatible endpoint | Chat & agent backends | L225-L247 |
| Built-in engine ("native models", lightweight LM Studio) | Chat & agent backends | L249-L282 |
| Helper model (built-in engine) | Chat & agent backends | L284-L300 |
| Claude Code CLI backend | Chat & agent backends | L302-L340 |
| Antigravity CLI backend (`agy`) | Chat & agent backends | L342-L378 |
| Codex CLI backend | Chat & agent backends | L380-L437 |
| Turn outcomes & failed turns | Chat & agent backends | L439-L469 |
| CLI history import | Chat & agent backends | L471-L479 |
| Continue in terminal (Claude Code, Antigravity, Codex chats) | Chat & agent backends | L481-L503 |
| Tools available to local models | Chat & agent backends | L505-L529 |
| Subagents (local) | Chat & agent backends | L531-L562 |
| Skills (local) | Chat & agent backends | L564-L580 |
| Hooks (local) | Chat & agent backends | L582-L603 |
| Code diagnostics (language servers for local models) | Chat & agent backends | L605-L623 |
| Search by meaning (embeddings index for local models) | Chat & agent backends | L625-L643 |
| Permission rules (per-folder allow / deny) | Chat & agent backends | L645-L671 |
| Chats, rename, delete, groups | Chat features | L677-L700 |
| Chat navigation & notifications (sidebar header Back / Forward & Bell) | Chat features | L702-L718 |
| Resizable sidebar | Chat features | L720-L731 |
| New Chat button & default folder | Chat features | L733-L737 |
| First-run onboarding card | Chat features | L739-L748 |
| Start screen (empty states) | Chat features | L750-L762 |
| Message actions (copy / edit / retry / delete) | Chat features | L764-L781 |
| Per-chat settings (⚙ next to the rename pencil) | Chat features | L783-L797 |
| Settings dialog | Chat features | L799-L819 |
| System prompt presets & project instructions | Chat features | L821-L830 |
| Project rulesets (Settings box + top-bar ⋯ menu Ruleset picker) | Chat features | L832-L847 |
| Thinking control | Chat features | L849-L855 |
| Model pickers | Chat features | L857-L868 |
| Agent handover (switching agents mid-chat) | Chat features | L870-L887 |
| Attachments | Chat features | L889-L894 |
| Usage meter (bottom right) | Chat features | L896-L907 |
| Per-turn tokens & cost | Chat features | L909-L925 |
| Audit log & audit bundles | Chat features | L927-L941 |
| Activity board | Chat features | L943-L978 |
| Live activity restore (coming back to a running chat) | Chat features | L980-L1000 |
| Top bar overflow menu | Chat features | L1002-L1015 |
| Agent menu (top bar) | Chat features | L1017-L1035 |
| Chat scrolling | Chat features | L1037-L1041 |
| Slash commands (`/btw`, `/mcp`, `/model`, `/effort`, `/compact`, `/clear`, `/undo`) | Chat features | L1043-L1074 |
| Saved prompts (reusable `/` prompts per folder) | Chat features | L1076-L1090 |
| `@` mentions (`@file`, `@folder/`, `@diff`, `@process`) | Chat features | L1092-L1110 |
| Live plan checklist (above the composer) | Chat features | L1112-L1129 |
| Plan first (per-chat switch in the composer) | Chat features | L1131-L1151 |
| In-app dialogs (confirm / prompt) | Chat features | L1153-L1168 |
| Composer | Chat features | L1170-L1198 |
| Voice input (local speech-to-text, whisper.cpp) | Chat features | L1200-L1221 |
| Job chains (job prompts run sequentially or in parallel worktrees, each in a new chat) | Chat features | L1225-L1280 |
| Plan file format (ProjectPlan, `docs/plans/<slug>.md`) | Chat features | L1282-L1290 |
| Plan service (ProjectPlan, daemon) | Chat features | L1292-L1319 |
| Phase review runners (auto checks & throwaway tester) | Chat features | L1321-L1333 |
| Plans tab | Chat features | L1335-L1351 |
| Headless chain runner (`local_code run-chain`) | Chat features | L1353-L1361 |
| Schedules (prompts or job chains that start by themselves) | Chat features | L1363-L1383 |
| Forecast (planned work & finish times) | Chat features | L1385-L1414 |
| Quota run-out prediction | Chat features | L1416-L1433 |
| Code review (read-only review of a branch, PR or turn) | Git & GitHub | L1437-L1463 |
| Checkpoints / Undo turn | Git & GitHub | L1465-L1474 |
| Change review (per-hunk Accept / Reject) | Git & GitHub | L1476-L1487 |
| Isolated worktree chats | Git & GitHub | L1489-L1506 |
| Always push (auto commit & push on a work branch) | Git & GitHub | L1508-L1533 |
| Turn file tracking (per-folder registry of running turns) | Git & GitHub | L1535-L1561 |
| Git panel (right drawer) | Git & GitHub | L1563-L1592 |
| Chat sync (format, encryption, merge planner, git branch, daemon API, recap, UI) | Git & GitHub | L1594-L1622 |
| GitHub sign-in & tools setup | Git & GitHub | L1624-L1643 |
| Agent CLI install | Git & GitHub | L1645-L1660 |
| Shell output compression (rtk-oss) | Git & GitHub | L1662-L1677 |
| Agent CLI updates | Git & GitHub | L1679-L1700 |
| MCP servers & Blender MCP | Integrations & tools | L1706-L1722 |
| Godot MCP | Integrations & tools | L1724-L1740 |
| Godot visual check ("Check game visually") | Integrations & tools | L1742-L1756 |
| Dev processes & preview | Integrations & tools | L1758-L1769 |
| Browser testing | Integrations & tools | L1771-L1786 |
| Phone remote (pairing) | Phone remote & security | L1792-L1814 |
| Origin protection (local API) | Phone remote & security | L1816-L1828 |
| Verified downloads | Phone remote & security | L1830-L1841 |
| Workspace Trust & security profile | Phone remote & security | L1843-L1864 |
| Baseline safety, env hygiene & OS sandbox (core) | Phone remote & security | L1866-L1887 |
| Local daemon auth | Phone remote & security | L1889-L1897 |
| App self-update | App shell & builds | L1916-L1927 |
| About & license files | App shell & builds | L1929-L1941 |
| Media rig (landing page screenshots and videos) | App shell & builds | L1943-L1968 |
| Public source export | App shell & builds | L1970-L1983 |
| Public release | App shell & builds | L1985-L2000 |
| VirusTotal scans | App shell & builds | L2002-L2014 |
| Public docs and third-party notices | App shell & builds | L2016-L2029 |
| Local eval harness | App shell & builds | L2031-L2038 |
<!-- glossary-index:end -->

---

## Chat & agent backends

### Local-model agent loop
- **What:** Runs a turn against an OpenAI-compatible server with tools, approvals, plan, context usage and compaction. Repeated calls: when the same tool call (name and normalized arguments) returns the same result a 3rd time in a turn, a note tells the model to change approach; a 4th ends the turn with `turn_error` (reason `incomplete`), and the calls left in that reply get "Not run". Counts start over when a result changes, a file edit changes something (non-empty diff) or a non-read call not seen before in the turn runs; results dropped by compaction are forgotten.
- **Where:** `core/src/agent/agent-loop.ts`, `core/src/llm/lmstudio-client.ts` (streaming, `reasoning_effort`, SSE errors, `ContextOverflowError`), `core/src/llm/think-parser.ts`, `core/src/llm/tool-parser.ts`, `core/src/context/context-manager.ts`, `core/src/context/path-rules.ts`, `core/src/agent/repeat-detector.ts`, `core/src/tools/mcp-search-tool.ts` (deferred MCP tool loading when > 8 tools). `AgentLoopOptions` forwards `sandbox`, `envHygiene`, and `assertSandboxReady` into `createHookRunner`.
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Code diagnostics**
  - **Hooks (local)**
  - MCP servers enabled for the chat
  - **Permission rules** (`pathMatches`, `toWorkspaceRelative` reused by `path-rules.ts`)
  - project instructions
  - **Repo map**
  - **Search by meaning** (`search_code`, preamble note)
  - **Skills (local)**
  - **Subagents (local)** (`runSubagent` behind the `task` tool)
  - system prompts
  - the local model runner (built-in engine, LM Studio or OpenAI-compatible endpoint)
  - tool registry
  - **Turn outcomes & failed turns**
  - **Workspace Trust & security profile** (safety settings)
- **Used by:**
  - **`@` mentions** (mention attachments in the history)
  - **Activity board** (approval events)
  - **Close warning** (via `SessionManager.runningTurns()`)
  - **Code diagnostics** (errors appended to edits)
  - **Code review** (`readOnly` turns)
  - commit message generation
  - **Forecast (planned work & finish times)**
  - **Hooks (local)**
  - **Job chains** (job turns, hidden `modelNote`)
  - **Live activity restore** (its events feed the live state)
  - **Live plan checklist** (`update_plan` → `plan_updated`)
  - **Per-turn tokens & cost** (`streamResult.usage` → `turn_usage`)
  - **Permission rules** (checked before the approval gate)
  - **Plan first**
  - PR draft generation
  - **Schedules**
  - **Search by meaning**
  - `SessionManager.startTurn` (backend `lmstudio`)
  - **Skills (local)**
  - **Slash commands** (`/compact` and `/btw` share `compactHistory` / the LLM client)
  - **Subagents (local)** (child calls go through the loop's `runToolCall`)
  - **Taskbar alert** (via `SessionManager.subscribe`)
  - **Turn file tracking** (`write_file` / `edit_file` → `tool_call_start`)
  - **Turn outcomes & failed turns**
- **Notes:** empty replies are not stored and raise `turn_error`. Context overflow gives an actionable message with a token breakdown. Deferred MCP tools: when enabled MCP servers expose more than 8 tools (`DEFERRED_MCP_TOOL_THRESHOLD`), step 1 puts a compact `[MCP Tools]` catalog in the preamble and registers `search_tools`; calling `search_tools` returns up to 5 matching schemas and registers them into the turn's `ToolRegistry` for subsequent steps (tool schemas are read from the registry each step).
- **Stream watchdog:** `LMStudioClient.streamChat` fails with `StreamTimeoutError` (a plain error, not an abort, so it becomes `turn_error`) when the server sends nothing for `firstTokenTimeoutMs` (default 15 min) or goes silent mid-stream for `idleTimeoutMs` (default 5 min). A user Stop stays an abort.
- **Compaction:** before hard compaction, `maskOldObservations` (`context-manager.ts`) replaces bulky (>600 chars) non-error tool outputs older than the most recent 6 tool messages with compact placeholders (preserving tool name, path/command, line/char count, overflow log path, and the latest `update_plan` result) once context crosses 58% (`OBSERVATION_MASK_THRESHOLD`), leaving the active turn's prefix untouched unless usage is still >= 72% (`COMPACT_THRESHOLD`). `compactHistory` stays as the safety net at 72% (and `/compact` on demand via `SessionManager.compactNow`), keeping the last 6 messages without splitting a tool call from its results.
- **Tests:** `core/test/llm-parsers.test.ts`, `core/test/stream-timeout.test.ts` (watchdog), `core/test/side-question.test.ts` (`compactHistory`), `daemon/test/thinking-usage-errors.test.ts`, `daemon/test/daemon-integration.test.ts`, `daemon/test/slash-commands.test.ts`, `daemon/test/activity-and-usage.test.ts`, `core/test/repeat-detector.test.ts`, `core/test/mcp-deferred-tools.test.ts`, `core/test/observation-masking.test.ts`, `core/test/path-rules.test.ts`.

### Repo map (workspace outline for local models)
- **What:** a compact outline of the chat's folder (file paths plus exported / top-level symbols: TS/JS, Python, Go, Rust, GDScript, C#/Java/Kotlin, found with line regexes; no embeddings) sent to local models as `[Repo Map]` in the preamble after the project instructions, so they search less. Budget: Settings → Local models → Advanced → **Repo map budget** (`repoMapTokens`, default 1500, 0 = off), capped at 10% of the context window; files with symbols are kept first (shallow, non-test and much-imported files before others), then bare paths, then a "+N more files" note.
- **Cache:** per folder, in memory (`workspace-scan.ts`, shared with the **Import graph**). Each turn re-lists (`listWorkspaceFiles`: git's list, else a walk) and stats the files, re-reads only files whose size or mtime changed, and re-renders only when something changed. Built once per turn so the preamble stays identical across steps (KV-cache reuse).
- **Where:** `core/src/context/symbols.ts` (`extractSymbols`, `findSymbols`), `workspace-scan.ts`, `repo-map.ts` (`renderRepoMap`, `getRepoMap`, `repoMapBudget`), `storedMessagesToLLM` (`repoMap` option) in `context-manager.ts`, `runAgentTurn` (`repoMapTokens` option, overflow breakdown), `SessionManager.startTurn` (passes the setting), field in `web/src/components/SettingsModal.tsx`.
- **Depends on:**
  - **`@` mentions**
  - **Import graph** (importer counts for the ranking)
  - `listWorkspaceFiles` from **`@` mentions** (`core/src/mentions/mentions.ts`)
  - the `repoMapTokens` setting (default in core `DEFAULT_SETTINGS` and `App.tsx`)
- **Used by:** Claude Code and Antigravity don't get it (they index the repo themselves).
  - **Git panel → Change folder** drops the old folder's cache (`dropRepoMapCache`)
  - **Import graph** (shared scan, symbols)
  - **Local-model agent loop**
  - **Search by meaning** chunks files at its symbols (`findSymbols`) and follows the same file list
  - **Settings dialog**
  - **Subagents (local)** (same project instructions and map)
- **Tests:** `core/test/repo-map.test.ts`, `daemon/test/permissions-and-mentions.test.ts` (map reaches the model, 0 turns it off).

### Import graph (`code_impact` tool for local models)
- **What:** file-to-file import edges of the chat's folder, built locally (no model, no dependency), and the read-only `code_impact` tool: `path` plus optional `symbol` → direct importers, importers at depth 2 and related tests. Import edges are labelled exact; tests matched by file name and files that only mention the symbol are labelled possible.
- **Languages:** TS/JS (`import`, `export … from`, `import()`, `require`; `.js` → `.ts`, folders, workspace packages by `package.json` name with build output mapped back to `src/`), Python (absolute, relative, submodules) and GDScript (`preload`, `load`, `extends` by path or `class_name`, per `project.godot`). Not followed: tsconfig `paths`, `uid://`, `.tscn` contents.
- **Cache:** in memory, one scan shared with the repo map, so each file is read once and only again when its size or mtime changes; edges are re-resolved as a whole after any change. Files over 256 KB aren't parsed.
- **Limits:** 30 direct, 20 indirect, 15 tests, 15 mentions, 6000 characters in all (`IMPACT_LIST_CAPS`, `IMPACT_MAX_CHARS`).
- **Where:** `core/src/context/imports.ts` (parsing), `workspace-scan.ts` (shared scan and cache), `code-graph.ts` (resolution, `getCodeGraph`), `code-impact.ts` (`getCodeImpact`, `formatCodeImpact`), `core/src/tools/code-impact-tool.ts`.
- **Depends on:**
  - **`@` mentions** (`listWorkspaceFiles`)
  - **Permission rules** (`toolTargets` reads the tool's `path`)
  - **Repo map** (shared scan, `symbols.ts`)
  - **Tools available to local models**
- **Used by:** Claude Code, Codex and Antigravity don't get it.
  - **Code review** (`getCodeGraph`, `isTestFile`)
  - **Git panel → Change folder** (`dropRepoMapCache` drops the shared scan too)
  - **Repo map** (files with many importers rank higher)
  - **Subagents (local)** (a default tool)
  - **Tools available to local models**
- **Tests:** `core/test/code-graph.test.ts`.

### Local model runner: built-in engine, LM Studio or OpenAI-compatible endpoint
- **What:** Setting `localProvider` (`'native' | 'lmstudio' | 'openai'`, default **`native`**) picks who serves local models. All three speak the OpenAI API, so the agent loop doesn't care. In Settings → Local models the switch lists Built-in engine, LM Studio, OpenAI-compatible and shows only the chosen runner's options.
- **OpenAI-compatible endpoint** (`'openai'`): any `/v1/models` + `/v1/chat/completions` server (Ollama, OpenRouter, vLLM, ...). URL in setting `openaiBaseUrl` (default `http://localhost:11434/v1`, quick-fill buttons for Ollama / OpenRouter / vLLM). The optional API key is **not** a setting: it lives encrypted in the credential store (`openaiCompatibleApiKey`, see **GitHub sign-in**) and is set through `GET/PUT/DELETE /api/providers/openai/key`, which only ever return `{ hasKey }`. The client runs with `openAICompatibleOnly` (skips LM Studio's `/api/v0` probe) and reads `context_length` (OpenRouter) / `max_model_len` (vLLM) from `/v1/models`, else uses `defaultContextLength`. The older plaintext `apiKey` setting still belongs to the LM Studio runner only.
- **Where:** `SessionManager.createLLMClient` (async: reads the key) / `resolveModelAndContext`, `GET /api/models` (switches on the setting), `/api/providers/openai/key` (`daemon/src/server/app.ts`), `core/src/llm/lmstudio-client.ts`, Settings → **Local models** section (`web/src/components/SettingsModal.tsx`), runner labels in `App.tsx` (`localLabel`, `isOpenAICompatible`).
- **Depends on:**
  - LM Studio at `lmStudioUrl`
  - or the endpoint at `openaiBaseUrl` plus **GitHub sign-in & tools setup** (`credential-store.ts`) for its key
  - the native engine (below)
- **Used by:**
  - commit message and PR draft generation (all through `createLLMClient`)
  - every local-model turn
  - **First-run onboarding card** (`starter-models.ts` uses `modelFit` / `MemoryBudget`)
  - **Forecast (planned work & finish times)**
  - **Godot visual check** (`vision`)
  - **Live activity restore** (`model_loading` / `model_ready` set the loading phase)
  - **Media rig** (stand-in OpenAI-compatible server)
  - **Search by meaning** (the built-in engine and its downloads, whatever the chat runner is)
  - **Settings dialog**
  - **Slash commands** (`/btw`, `/compact`)
  - the "Local Model" top-bar backend button (`App.tsx`)
  - the chat model picker
- **Turn order:** `startTurn` stores and shows the prompt (`turn_start`) **before** resolving the model; `runLocalTurn` then resolves or loads it. When the built-in engine must load, it emits `model_loading` (reason `not_loaded` / `switching`) and `model_ready`; the activity bar (`LiveActivityBar.tsx`, `loadingModel`) shows "Local model not loaded: loading … now", counting from the load's start. Load failures arrive as `turn_error`. Stop ends the turn at once even mid-load (`untilAbortOrTimeout`; the load itself carries on), a load that takes longer than `SessionManager.modelLoadTimeoutMs` (16 min; the engine gives up at 15) ends with `turn_error`, and a load that returns without a ready model (`status` not `loaded`) is a `turn_error` too.
- **Tests:** `daemon/test/native-models.test.ts` (turn order), `daemon/test/live-state.test.ts` (Stop mid-load, load timeout, no ready model), `daemon/test/openai-compatible.test.ts` (encrypted key, key endpoints, model list, key sent on requests), tests that use a mock LM Studio must set `localProvider: 'lmstudio'`.

### Built-in engine ("native models", lightweight LM Studio)
- **What:** Downloads llama.cpp `llama-server` (CUDA / Vulkan / CPU / Metal), scans GGUF models, downloads from Hugging Face, loads one model at a time, auto-loads the model a chat picks.
- **Where:** `core/src/native/` (`engine-installer.ts`, `gpu.ts`, `kv-cache.ts`, `model-library.ts`, `model-fit.ts`, `load-plan.ts`, `moe-offload.ts`, `slot-cache.ts`, `speculation.ts`, `systemd-scope.ts`, `gguf.ts`, `native-server.ts`, `hf-hub.ts`, `download.ts`), `daemon/src/runtime/native-service.ts`, routes `/api/native/*`, UI `web/src/components/NativeModelsPanel.tsx`, `SpeculationSetting.tsx`.
- **Key rules:** context default = 70% of the model's max (`nativeContextFor`), lowered to what fits in free memory (`planLoad`), per-model override in `nativeModelContext`. Out-of-memory loads retry with half the context (down to 8K). GPU layers `-1` = llama.cpp auto-fit. Thinking Off also sends `chat_template_kwargs.enable_thinking=false` (`templateThinkingToggle`). On Linux when `systemd-run --user --scope` is available (`spawnInIsolatedScope`), `llama-server` (and `whisper-server`) runs in its own transient systemd scope so a kernel OOM kill doesn't trigger `OOMPolicy=stop` against AgenticDeck's own desktop unit. The server is killed on daemon close and on process exit.
- **Free memory check:** `core/src/native/load-plan.ts` compares file size + about 1 GB + context (`contextBytesPerToken` from the GGUF header) with the memory free right now (`readAvailableRam`; none on macOS). Where the GPU shares the RAM (`FreeMemory.shared`, e.g. Steam Deck), the loaded model is unloaded first, chosen contexts are lowered too (with a note), the default is at most 32K under 32 GB of RAM, and a model that doesn't fit even at 8K is refused unless `allowLowMemory` (the panel asks first). Elsewhere only the default is lowered. `/api/native/models` sends `defaultContextLength` and `memoryShort`; the UI never works them out itself. Why: `dev-docs/DECISIONS.md`.
- **Model folders:** Add / Remove in My models save at once (`saveModelDirs`) and rescan; `~` is expanded. A missing engine is shown above the models with an Install button.
- **Automatic MoE offloading:** setting `nativeMoeOffload` (`auto` | `on` | `off`; `auto` = on for CUDA only, never on the CPU engine) passes `--moe-cache-fit` to models whose GGUF header has `{arch}.expert_count` above 0. Skipped when GPU layers is set by hand or the extra arguments already control offloading (`controlsOffloading`), and when the installed engine doesn't list the flag (`engineFlags`: `llama-server --help`, cached per engine build). A failed load is retried once without the flag, before any context halving; the load note says so.
- **Automatic KV-cache quantization:** setting `kvCacheQuant` (`auto` default | `f16` | `q8_0`; UI offers `Auto (q8_0)` and `Full precision (f16)`) passes `-ctk q8_0 -ctv q8_0` when the installed engine lists `--cache-type-k` and `--cache-type-v` (`engineFlags`), flash attention is not `off`, and `extraArgs` do not already set `-ctk`/`--cache-type-k`/`-ctv`/`--cache-type-v`. `model-fit.ts` and `load-plan.ts` scale KV bytes by `Q8_0_KV_RATIO` (`17/32`) under `q8_0`, letting shared-RAM devices fit more default context. A failed load retries once with `f16` before context halving, with a load note.
- **KV-cache disk slots & prefix reuse (core helpers):** `core/src/native/slot-cache.ts` provides flag checks (`--slot-save-path`, `--slots`, `--cache-reuse`, plus `controlsSlotSave`/`controlsCacheReuse`), deterministic safe slot filenames (`slotFilenameFor`), `getKvSlotsDir()` (`<data>/kv-slots`), RAM-scaled LRU disk caps (`slotCacheMaxBytes`: 2 GiB when RAM <= 16 GiB, else 4 GiB), `pruneSlotCache`/`removeSessionSlots`/`touchSlotFile`, and HTTP `saveSlot`/`restoreSlot` helpers for slot `0`. `NativeLoadOptions` accepts `slotSavePath`, `enableSlotsEndpoint`, and `cacheReuse`; `buildServerArgs` forwards them when not overridden by `extraArgs` (`buildEmbeddingArgs` is untouched), and `NativeModelServer.load` ensures `slotSavePath` exists before spawning.
- **KV-cache disk slots & prefix reuse (daemon wiring):** `NativeModelService.loadUnlocked` enables `--slot-save-path` (`getKvSlotsDir()`), `--slots`, and `--cache-reuse` (`DEFAULT_CACHE_REUSE_MIN`) when supported by `engineFlags` and not overridden in `extraArgs`; failed loads retry without `--cache-reuse`, then without `--slot-save-path` (before dropping MoE/`q8_0`/speculation or halving context), recording a `lastLoadNote`. `NativeModelService` serializes slot `0` saves/restores (`prepareSlotForSession`, `saveActiveSlot`, `markSlotDirty`, `deleteSessionSlots`), skips redundant restores for the active chat, disables `/slots/0` on 404/501, runs LRU pruning after saves, and best-effort saves the active slot before `unload`, `close`, and model switches. `SessionManager.runLocalTurn` prepares/saves slots for normal native turns and marks slot dirty for `readOnly` turns and `/btw`. `deleteSessionById` deletes the session's slot files.
- **Speculative decoding (no separate draft model):** setting `nativeModelSpeculation` (per model id: `off` default | `ngram` → `--spec-type ngram-mod`, shown as "Repeated text" | `mtp` → `--spec-type draft-mtp`, "Built-in MTP heads"), chosen under Load settings. MTP is offered only when `mtpHeads`: the GGUF has `{arch}.nextn_predict_layers` above 0 (and below `block_count`) **and** `blk.N.nextn.*` tensors (in any shard), and isn't an `mtp-*.gguf`. Skipped when the extra arguments include `--spec-*` (`controlsSpeculation`) or the engine lacks `--spec-type` (`engineFlags`; status `speculationSupported`). A failed load drops MoE offloading, then speculation (n-gram is kept on memory errors), then halves the context; the load note says so. `ensureLoaded` reloads on the next turn when the setting changed.
- **Compare speed:** `POST /api/native/compare-speed` starts a `compare` job (`NativeModelService.compareSpeed`): loads the model once per option, streams `SPEED_TEST_PROMPT` and reports tok/s from `timings` (`results`), then restores the previous load (or unloads). Uses the saved settings. Refused during a local-model turn; a chat turn, load or unload cancels it. The UI offers to apply the fastest (kept on Save).
- **GPU and memory hints:** `detectNvidia` alone is fast and is all voice input needs; the AMD lookup starts PowerShell on Windows and can take many seconds, so never wait for it where only NVIDIA matters. `detectGpu` reads NVIDIA (`nvidia-smi`), then AMD (Linux: amdgpu files in `/sys/class/drm`; Windows: PowerShell, display driver registry key) with `integrated` and `sharedMiB` for GPUs that share RAM. `memoryBudget` counts shared RAM once; `modelFit` (`gpu` / `moe-ram` / `dense-ram` / `disk`) is sent as `fit` by `/api/native/models` and shown in My models (`FIT_LABELS`). Hugging Face files use `downloadFitLabel` with `memory` from `/api/native/status`.
- **Scans:** `<data>/models`, LM Studio's `~/.lmstudio/models` and its `downloadsFolder` (from `~/.lmstudio/settings.json`), plus `nativeModelDirs`.
- **Depends on:**
  - GitHub releases of `ggml-org/llama.cpp` (tags `bNNNN`, asset names)
  - **Helper model (built-in engine)** (`NativeHelperHook`: evicted before every main-model load)
  - Hugging Face API
  - **In-app dialogs** (load despite short memory)
  - `llama-server --help` (flag names at the start of each line)
  - `nvidia-smi`, the amdgpu driver's sysfs files (Linux), PowerShell (Windows)
  - **Per-turn tokens & cost** (`timings` parsing in `LMStudioClient`, used by Compare speed)
  - `tar.exe` (Windows) / `tar` / `unzip`
  - **Verified downloads**
- **Used by:**
  - **First-run onboarding card** (`starter-models.ts` uses `modelFit` / `MemoryBudget`)
  - **Forecast (planned work & finish times)**
  - **Godot visual check** (`vision`)
  - **Helper model (built-in engine)** (a second `NativeModelServer`, `planLoad`, `freeMemory`, `activeEngine`, `listModels`)
  - Local model runner when `localProvider = 'native'`
  - **Search by meaning** (a second `NativeModelServer` with `buildEmbeddingArgs`, `downloadToFile`, the download jobs, `activeEngine`)
  - **Settings dialog**
  - **Voice input** (reuses `extractArchive`, `findFile`, `gatherLibraries`, `downloadToFile`, `freePort`, `trackChild`, `spawnInIsolatedScope`, GPU detection, and reads the loaded model's state to pick CPU or GPU for speech)
- **Tests:** `core/test/native-engine.test.ts`, `core/test/load-plan.test.ts`, `core/test/moe-offload.test.ts`, `core/test/kv-cache.test.ts`, `core/test/slot-cache.test.ts`, `core/test/systemd-scope.test.ts`, `daemon/test/kv-cache.test.ts`, `daemon/test/slot-cache.test.ts`, `daemon/test/native-memory.test.ts`, `web/test/native-models-panel.test.ts`, `daemon/test/native-models.test.ts`, `daemon/test/moe-offload.test.ts`, `daemon/test/speculation.test.ts`. Also `daemon/test/native-helper.test.ts`.

### Helper model (built-in engine)
- **What:** Optional small model in a second `llama-server` next to the main local model (setting `nativeHelperEnabled`, default off). It loads only if it fully fits in the memory left over; otherwise callers use the main model.
- **Settings:** `nativeHelperEnabled`, `nativeHelperModelId`. Every problem means "not available".
- **Rules:** fixed 8192-token context and one load attempt (given up after 2 minutes); unloaded after 10 idle minutes; a main-model load evicts it first, waiting up to 5 seconds for a running request; the main model itself and embedding/reranking models are refused; also refused where free memory can't be read (macOS).
- **Use:** `ensureLoaded()` never throws and returns a lease (`baseUrl`, `modelId`, `contextLength`, `release()`) or `{ available: false, reason }`. Always call `release()`. A main-model load can stop the server in mid-request, so a failed request must fall back to the main model. Creating the service registers it as `NativeModelService.helper`; `NativeModelService.close()` closes it.
- **Where:** `daemon/src/runtime/native-helper-service.ts` (`NativeHelperService`), hook `NativeHelperHook` / `withoutHelper` in `daemon/src/runtime/native-service.ts`, settings in `core/src/types/index.ts`.
- **Depends on:**
  - **Built-in engine** (`NativeModelServer`, `planLoad`, `freeMemory`, `loadBytes`, `activeEngine`, `listModels`, the main server's state)
- **Used by:**
  - **Built-in engine** (evicts it before main loads and speed comparisons, closes it on shutdown)
  - **Git panel** (commit messages and PR drafts)
  - **Settings dialog** (`HelperModelSetting`, inside `NativeModelsPanel`)
  - **Slash commands** (`/btw` in local-model chats)
  - **Subagents (local)** (only children whose tools are all read-only)
- **Routing:** `SmallJobModels` (`daemon/src/runtime/small-job-model.ts`, `sessions.smallJobs`) picks the model. `run()` repeats a job on the main model when the helper is off, unavailable, too small for the prompt plus its reply, or fails. An explicit `modelId` always means the main server; `mainModelId` is only the main model to fall back to (the Git drawer sends the chat's model this way). Commit messages and PR drafts turn the helper's thinking off, because their replies are short.
- **Settings and status:** `GET /api/native/helper` (`describe()`) checks the memory again without loading anything and lists the models to choose from. Saving a change to the helper settings or the provider unloads it. Like the other native routes, it isn't restricted on the phone remote.
- **Tests:** `daemon/test/native-helper.test.ts`, `daemon/test/native-helper-routing.test.ts`, `core/test/subagent.test.ts`, `web/test/settings-draft.test.ts`.

### Claude Code CLI backend
- **What:** Runs `claude` in stream-json mode with `--resume`, `--model`, `--effort`, interactive permission prompts, checkpoints and usage events. Sets `ENABLE_TOOL_SEARCH=auto` in the spawned `claude` environment via `applyClaudeToolSearchEnv` when the user has not already defined it, so MCP tool schemas are lazy-loaded on demand.
- **Where:** `core/src/providers/claude-code-runner.ts`, `cli-auth-manager.ts` (sign-in inside the app), `cli-models.ts` (model list), `usage.ts` (`rate_limit_event`).
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - `claude` on PATH
  - `claudeModel`
  - `Session.claudeSessionId`
  - `Session.plan` and `core/src/agent/plan-sources.ts` (`ClaudePlanTracker`)
  - `thinkingMode`
  - **Turn outcomes & failed turns** (`runCliProcess`, `cliTurnFailure`)
  - **Workspace Trust & security profile** (safety settings, `--strict-mcp-config` when untrusted)
- **Used by:**
  - **`@` mentions** (paths note in the prompt)
  - **Activity board** (approval events)
  - **Agent CLI install**
  - **Agent CLI updates** (version and install detection; updates replace the binary it runs)
  - **Agent menu (top bar)** (CLI status, account state, auth modal trigger)
  - **Browser testing** (Playwright MCP registered in `~/.claude.json`; screenshots from `tool_result` image blocks)
  - **Chat sync** (clears `claudeSessionId` on import; first turn gets the recap)
  - **Close warning** (via `SessionManager.runningTurns()`)
  - **Code review** (`readOnly` turns)
  - **Continue in terminal**
  - **Forecast (planned work & finish times)**
  - **Job chains** (job turns, hidden `modelNote`)
  - **Live plan checklist** (`TodoWrite` / `TaskCreate` / `TaskUpdate` → `plan_updated`)
  - **Media rig** (stand-in `claude` speaks its stream-json events)
  - message edit/retry (detaches the CLI session)
  - **Per-turn tokens & cost** (`result` event `usage` / `total_cost_usd` → `turn_usage`)
  - **Permission rules** (`--disallowedTools`, `can_use_tool` auto-answers)
  - **Plan first**
  - `SessionManager.startTurn`
  - **Shell output compression (rtk-oss)** (optional managed `PreToolUse` Bash hook in `~/.claude/settings.json`)
  - **Slash commands** (`/btw` forks `Session.claudeSessionId`; `/mcp` runs `claude mcp list`)
  - **Taskbar alert** (via `SessionManager.subscribe`)
  - **Turn file tracking** (`Edit` / `Write` / `MultiEdit` / `NotebookEdit` tool_use → `tool_call_start`)
  - **Turn outcomes & failed turns**
  - usage meter
- **Tests:** `daemon/test/mcp-and-claude.test.ts`, `daemon/test/models-and-rename.test.ts`, `daemon/test/slash-commands.test.ts`, `core/test/plan-sources.test.ts`, `core/test/turn-usage.test.ts`, `core/test/claude-tool-search.test.ts`.

### Antigravity CLI backend (`agy`)
- **What:** Runs `agy -p --output-format stream-json` with `--conversation`, `--add-dir` (for the chat's attachments folder, including on follow-up turns), `--model`, `--effort` (omitted when `--model` already embeds an effort suffix like `-high` / `-low` / `-xhigh`, since `agy` rejects conflicting `--model` + `--effort`, via `antigravityModelHasEmbeddedEffort`), `agy models`, `agy usage`. Headless `agy -p` cannot prompt interactively: `ask` appends `ANTIGRAVITY_READ_ONLY_NOTE` so it sticks to read-only tools, `auto-edit` passes `--mode accept-edits`, `auto-all` passes `--dangerously-skip-permissions`, and `readOnly` passes `--mode plan --sandbox`. Finalizes both `DONE` and `ERROR`/`FAILED`/`CANCELLED` tool steps, and converts `result.denied_actions` (also after partial text, unless it replied after every denied step) or empty exit-0 runs into a `turn_error` instead of a silent empty completion.
- **Where:** `core/src/providers/antigravity-runner.ts`, `cli-models.ts`, `usage.ts`.
- **Login:** `agy` keeps it in the system keychain. When it can't reach that, the status has `keychainUnavailable`, and Gaming Mode shows "Locked in Gaming Mode" instead of a sign-in (`antigravityLocked` in `web/src/utils/agent-menu.ts`). Tests: `core/test/antigravity-keychain.test.ts`, `web/test/keychain-lock.test.ts`.
- **Depends on:**
  - `agy` on PATH
  - `antigravityModel`
  - **App shell & builds** (keychain in Gaming Mode)
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - `core/src/agent/plan-sources.ts` (`planFromAgyUpdateSteps`)
  - `Session.antigravityConversationId`
  - **Turn outcomes & failed turns** (`runCliProcess`, `cliTurnFailure`)
  - **Workspace Trust & security profile** (`envHygiene`, `sandbox`)
- **Used by:**
  - **Agent CLI install**
  - **Agent CLI updates** (version and install detection, `agy update`)
  - **Agent menu (top bar)** (CLI status, account state, auth modal trigger)
  - **Browser testing** (Playwright MCP registered in `~/.gemini/config/mcp_config.json`)
  - **Chat sync** (clears `antigravityConversationId` on import; first turn gets the recap)
  - **Close warning** (via `SessionManager.runningTurns()`)
  - **Code review** (`readOnly` turns)
  - **Continue in terminal**
  - **Forecast (planned work & finish times)**
  - **Job chains** (job turns, hidden `modelNote`)
  - **Live plan checklist** (`update_steps` → `plan_updated`)
  - message edit/retry (detaches the CLI session)
  - **Per-turn tokens & cost** (output tokens only; `agy` reports no input)
  - **Plan first**
  - `SessionManager.startTurn`
  - **Shell output compression (rtk-oss)** (reports `supported: false` because headless `agy` has no `PreToolUse` hook file)
  - **Slash commands** (`/btw`: `agy` can't fork, so a fresh call gets the transcript)
  - **Taskbar alert** (via `SessionManager.subscribe`)
  - **Turn file tracking** (write-like tool steps with `TargetFile` / `AbsolutePath` / `Path` / `file_path` / `path`)
  - **Turn outcomes & failed turns**
  - usage meter
- **Test hooks:** `binaryOverride` / `argsOverride` / `skipAuthCheck`, like the Claude runner.
- **Tests:** `core/test/antigravity-runner.test.ts`, `daemon/test/models-and-rename.test.ts`, `daemon/test/thinking-usage-errors.test.ts`, `core/test/plan-sources.test.ts`, `core/test/turn-usage.test.ts`.

### Codex CLI backend
- **What:** Agent id `codex`: runs each turn with `codex app-server` (streamed text and approval cards), falling back to `codex exec --json` when the installed Codex has no usable app-server. Sign-in runs inside the app; install is only hinted.
- **Where:** `core/src/providers/codex-runner.ts` (turn, argument building, event mapping), `codex-files.ts` (binary lookup: on Windows the native exe inside the npm package, since `spawn` can't run `codex.cmd`; `CODEX_HOME`, session files, token and rate-limit parsing, `codex mcp add`), `cli-models.ts` (`codex debug models`), `cli-auth-manager.ts`, `side-question.ts`, `GET /api/providers/codex`, columns `codex_thread_id` / `codex_model`. App-server: `codex-app-server-client.ts` (process, framing, handshake, requests both ways, shutdown of the whole process group), `codex-app-server-approvals.ts` (`codexThreadPolicy`: approval policy + sandbox per mode, with what Codex may still run unasked; `CodexApprovals`: answers every server request), `codex-app-server-runner.ts` (`runCodexAppServerTurn`, `CodexThreadResumeError`), `codex-events.ts` (shared by both runners: items → tool calls, `CodexTurnEmitter`), `daemon/src/runtime/codex-turn.ts` (`runCodexChatTurn`: app-server, new thread with a recap, fallback to `codex exec`), `daemon/src/runtime/pending-approvals.ts` (`PendingApprovals.asker`: the one `requestApproval` of local models, Claude Code and Codex), `web/src/utils/codex-transport.ts` (texts per transport).
- **Shared by both transports:** app-server speaks JSON-RPC over stdio, one server per turn. Both transports share threads (`Session.codexThreadId`), the Windows sandbox override (`windows.sandbox="unelevated"` unless the user's config picks one) and the MCP approval settings. Sign-in: `codex login`, `--device-auth`, `login status`.
- **`codex exec` fallback:** `exec resume <thread id>` for later turns, prompt on stdin, `--model`, `--effort`, images with `-i`. It can't ask for approval, so modes are sandbox levels: `ask` = read-only (the prompt says so), `auto-edit` = `workspace-write` with `-a never` and the MCP servers in Codex's `config.toml` set to `default_tools_approval_mode="approve"` (otherwise every MCP call is cancelled), `auto-all` = `--dangerously-bypass-approvals-and-sandbox`.
- **Transport:** setting `codexTransport` (`auto` default, `exec`; ⚙ Codex sign-in window → Approval cards). Code reviews (`readOnly: true`), scheduled prompts (`codexExec: true`) and side questions always use `codex exec`; plan turns, review fixes and chain jobs follow the setting. A turn that fell back, or a scheduled prompt, is stored as a `CodexExecTurn` (meta `codexExecTurns:<session>`, event `codex_exec_turn`, `codexExecTurns` in `GET /api/sessions/:id/messages`) and shown under its prompt. Not for turns run with the `exec` setting.
- **App-server approvals:** `ask` and `auto-edit` = `untrusted` + `workspace-write`, `auto-all` = `untrusted` + `danger-full-access` answered automatically, read-only turns = `never` + `read-only`. Rules are checked first (deny declines, allow accepts); without a matching rule the mode decides. `auto-edit` accepts edits whose real path is inside the workspace, except in `.git`, `.agents`, `.codex` and `.aws`. Unknown requests are refused; `experimentalApi` stays off.
- **App-server results:** `{ status: 'unsupported', reason }` = nothing ran and no event was sent, so run the turn with `runCodexTurn`; never returned once `turn/start` was sent. `CodexThreadResumeError` = the saved thread can't be opened and nothing ran: clear `codexThreadId` and start a new thread with a recap.
- **Session files** (`~/.codex/sessions/**/rollout-*.jsonl`): the only source of usage windows, and of per-turn tokens (`turn.completed` counts the whole thread, so earlier turns are subtracted). No cost is reported. Fixtures recorded from codex-cli 0.180.0 are in `core/test/fixtures/codex/`.
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Checkpoints / Undo turn**
  - `codex` installed
  - `codexModel`
  - **Permission rules** (`evaluatePermission`, `suggestRuleForToolCall`)
  - `Session.codexThreadId`
  - `thinkingMode`
  - **Turn outcomes & failed turns** (`runCliProcess`, `cliTurnFailure`)
  - `TurnUsageTracker`
  - **Workspace Trust & security profile** (safety settings)
- **Used by:**
  - **`@` mentions** (paths note in the prompt)
  - **Activity board**
  - **Agent CLI install**
  - **Agent CLI updates** (`findCodexBinary`, `codex update`)
  - **Agent handover**
  - **Agent menu (top bar)** (CLI status, account state, auth modal trigger)
  - **Always push**
  - **Browser testing** (registration; `mcp_tool_call` images via `mcpResultImages`)
  - **Chat sync** (clears `codexThreadId` on import)
  - **CLI history import**
  - **Close warning**
  - **Code review** (`readOnly` turns)
  - **Composer** (effort select)
  - **Continue in terminal**
  - **Forecast (planned work & finish times)**
  - **Godot MCP**
  - **Job chains**
  - **Live activity restore**
  - **Live plan checklist** (`todo_list` items)
  - **MCP servers & Blender MCP**
  - **Media rig** (stand-in `codex` speaks its `exec --json` events)
  - message edit/retry (detaches the CLI session)
  - **Model pickers**
  - **Per-turn tokens & cost**
  - **Permission rules** (answers `codex app-server` approval requests)
  - **Plan first** (read-only turns; `planFirstGuarantee` text)
  - **Schedules** (`codexExec`)
  - `SessionManager.startTurn`
  - **Shell output compression (rtk-oss)** (optional fenced `rtk-oss` instruction block in `~/.codex/AGENTS.md`)
  - **Slash commands** (`/btw`: a fresh `--ephemeral` read-only call with the transcript)
  - **Taskbar alert**
  - **Turn file tracking** (`file_change` items become `Write` / `Edit` tool calls)
  - **Turn outcomes & failed turns**
  - **Usage meter**
- **Not covered:** `codex exec` turns get no permission rules and no approvals. With app-server, the text typed when declining a card doesn't reach Codex (the protocol has no field for it), and deny rules for commands don't hold in read-only turns.
- **Test hooks:** `binaryOverride` / `argsOverride` / `skipAuthCheck` / `codexHome`.
- **Tests:** `core/test/codex-runner.test.ts`. Also `daemon/test/codex-app-server-session.test.ts`, `web/test/codex-transport.test.ts`, `core/test/codex-app-server.test.ts` (stand-in server: `core/test/fixtures/codex/fake-app-server.cjs`; its protocol was written from the openai/codex `rust-v0.180.0` source, not recorded from a real run).

### Turn outcomes & failed turns
- **What:** Every turn of every agent ends with exactly one outcome: completed (with a reply), stopped by the user, or an error (`max_steps` of the local loop also counts as an end, and is explained in the chat). A failed turn shows a card under its prompt, or under the partial reply, with **Retry**, expandable details (exit code, signal, stderr tail) and, on the chat's last turn, **Continue with …** another agent. The card is still there after a reload, reconnect or app restart; a turn cut off by a crash gets one at the next start. After 3 minutes without output (10 while a tool runs; never while an approval is pending or a model loads) the live activity shows "No output for N min" with **Stop** and **Keep waiting**; nothing is ever stopped automatically. A local turn stopped for repeating itself is an error with that reason on the card.
- **Where:** daemon `SessionManager.superviseTurn` (runs every backend; reports whatever a runner leaves out: it threw, returned silently, or didn't come back within `abortGraceMs` after Stop) and `closeTurn` (called by `emit` for `turn_complete` / `turn_error`: drops a second one, turns a completion without a reply into an error, keeps streamed text, saves the outcome). Core `providers/cli-process.ts` (`runCliProcess`: the one place that spawns the three CLIs, reads their JSON lines and kills them on Stop; except `codex app-server`, which `CodexAppServerClient` spawns; it returns the same `CliProcessResult`, so `cliTurnFailure` decides for it too; `cliTurnFailure`: decides whether a finished CLI turn failed), `process/process-isolation.ts` (`spawnIsolatedProcess`, `cleanupScopesForPath`, `cleanupAllScopes`: isolates CLI turns, `run_command`, hooks, worktree setup, Godot checks and chain verify commands in transient Linux `systemd-run --user --scope` cgroups with POSIX process-group/descendant fallback and Windows `taskkill /T /F`, reaping detached/sandboxed orphans on completion, abort, worktree teardown and shutdown), `process/flatpak-shim.ts` (`withFlatpakShimEnv`, `ensureFlatpakShimDir`, `buildFlatpakShimScript`, `findRealFlatpak`: prepends a Linux `PATH` shim in `<LOCAL_CODE_HOME>/shims/flatpak` that injects `--die-with-parent` into `flatpak run` and keeps a non-`exec` parent shell inside the caller's scope so `timeout` and scope cleanup reliably stop Flatpak sandboxes), `agent/turn-failure.ts` (`TurnFailedError`, `redactSecrets`, `sanitizeTurnFailure`). Table `turn_failures` (`state` `running` / `failed`), `turnFailures` in `GET /api/sessions/:id/messages`, `details` on `turn_error`, `lastOutputAt` in `TurnLiveState`. Web: `TurnFailureCard.tsx`, `utils/turn-failure.ts`, `silentMinutes` in `utils/live-state.ts`, notice in `LiveActivityBar.tsx`.
- **Rules:** a CLI turn is fine when it replied and either reported its end or replied last; a successful end wins over a bad exit code. New backends must go through `superviseTurn`. Failures are stored on this computer only (not in **Chat sync**).
- **Depends on:**
  - **Agent handover** (`isQuotaError`, `handOverTo`)
  - **Antigravity CLI backend**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Continue in terminal**
  - **Live activity restore**
  - **Local-model agent loop**
  - **Message actions** (Retry = `rerunFrom`, which also forgets the old failure)
- **Used by:**
  - **Agent handover**
  - **Always push** (a failed turn isn't committed)
  - **Antigravity CLI backend**
  - **Audit log & audit bundles**
  - **Claude Code CLI backend**
  - **Code review**
  - **Codex CLI backend**
  - **Continue in terminal**
  - **Forecast (planned work & finish times)**
  - **Job chains**
  - **Live activity restore**
  - **Local-model agent loop**
  - **Message actions**
  - **Plan first**
  - **Schedules**
  - **Taskbar alert**
- **Tests:** `daemon/test/turn-failures.test.ts` (fake CLIs for the three agents, central guarantees, persistence), `core/test/process-isolation.test.ts` (detached/sandboxed orphan cleanup on completion, abort and worktree teardown), `core/test/flatpak-shim.test.ts` (Linux `flatpak run --die-with-parent` shim), `core/test/turn-failure.test.ts` (redaction), `web/test/turn-failure.test.ts`, `web/test/live-state.test.ts` (silence notice).

### CLI history import
- **What:** Finds local Claude Code / Antigravity / Codex sessions on disk and imports them as chats that can resume.
- **Where:** `core/src/providers/cli-history-importer.ts`, `/api/providers/history*`, `web/src/components/CliHistoryModal.tsx`; opened from the sidebar's ⋯ menu (`#btn-import-cli-history`, `SidebarMoreMenu.tsx`).
- **Depends on:**
  - **Activity board** (the sidebar row and ⋯ menu)
  - **Codex CLI backend** (the importer reads their session files)
- **Used by:**
  - **Activity board** (menu entry)
  - **Continue in terminal**

### Continue in terminal (Claude Code, Antigravity, Codex chats)
- **What:** Opens a real terminal in the chat's folder or worktree that resumes its saved conversation (`claude --resume <id>`, `agy --conversation <id>`, `codex resume <id>`). Without a saved id it starts a new one and says so. Offered in the top-bar ⋯ menu (`TopbarMoreMenu.tsx`) and on a failed turn's card; the turn must be stopped first. While handed off the chat shows **Continued in terminal** with **Return to chat**, and the app starts no turn, edit, retry or delete in it (nor in another chat sharing the conversation); queued messages wait. On return, new terminal prompts and replies are imported (text only); when the history can't be read it says they weren't.
- **Where:** `core/src/providers/cli-terminal.ts` (`terminalCliCommand`, `openCliTerminal`; ids are validated and quoted), `cli-transcript.ts` (history marker and reader), daemon `runtime/terminal-handoff.ts` (`TerminalHandoffs`), table `terminal_handoffs`, `POST /api/sessions/:id/cli-terminal` with `{ continue: true }` and `.../cli-terminal/return`, `terminalHandoff` in `GET /api/sessions/:id/messages`, event `terminal_handoff`; web `TerminalHandoffBar.tsx`, `utils/terminal-handoff.ts`, `TurnFailureCard.tsx`.
- **Import rules:** Claude Code and Codex: bytes added to the conversation's JSONL file; Antigravity: steps added to `brain/<id>/.system_generated/logs/transcript*.jsonl`. A new conversation can be imported only for Claude Code (`--session-id`); its id is saved on the chat only if the chat was empty, otherwise the next turn starts a fresh conversation with the whole transcript. The app can't tell whether the terminal is still open: the user closes the CLI before returning.
- **Depends on:**
  - **Agent handover** (`lastTurnBackend`)
  - **Antigravity CLI backend**
  - **Claude Code CLI backend**
  - **CLI history import** (`parseCodexSessionFile`)
  - **Codex CLI backend** (saved ids, binary lookup, session files)
  - **Isolated worktree chats** (folder)
  - **Message actions** (edit / retry / delete are held back)
  - **Top bar overflow menu**
  - **Turn outcomes & failed turns** (the card)
- **Used by:**
  - **Code review**
  - **Forecast (planned work & finish times)**
  - **Job chains**
  - **MCP servers & Blender MCP** (shares `cli-terminal.ts` and its endpoint)
  - **Schedules** and **Code review** (their turns in a handed-off chat are refused)
  - **Turn outcomes & failed turns** (card button)
- **Test hooks:** `sideQuestionTestHooks.terminalLauncher` / `findAgentBinary` / `historyHomes`.
- **Tests:** `core/test/cli-terminal.test.ts`, `core/test/cli-transcript.test.ts`, `daemon/test/terminal-handoff.test.ts`, `web/test/terminal-handoff.test.ts`.

### Tools available to local models
- `read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `glob`, `code_impact`, `run_command`, `manage_process`, `update_plan`, `diagnostics`, `lsp_symbols`, `lsp_definition`, `lsp_references` (only when an LSP server is available for the folder), `task`, `search_code` (only when the index is ready), `load_skill` (only when the folder has skills), `search_tools` (only when enabled MCP servers expose more than 8 tools), `git_status_diff`, `git_branch_commit`, `github_pr`, plus enabled MCP tools.
- **Where:** `core/src/tools/*.ts` (including `shell-output-filter.ts`), `registry.ts`. Approval modes `ask | auto-edit | auto-all` gate them (`tool_approval_required` event); **Permission rules** are checked first (deny blocks, allow skips the card).
- **Notes:** `resolveWorkspacePath` follows links and refuses those that leave the workspace (including `..`-prefixed names like `..notes.txt` staying allowed when inside it) and returns `realPath`. File reads/writes/skills/mentions/index/LSP reads use `openWorkspaceFileRead` / `readWorkspaceFile` / `writeWorkspaceFile` / `ensureWorkspaceDir` (`O_NOFOLLOW`, segment-by-segment directory creation, and Linux `/proc/self/fd/<fd>` verification before reading or truncating/writing) so a symlink swapped between check and I/O cannot escape. `grep` passes `--no-config --no-follow` to `rg` and uses `realPath`; `glob` and `list_dir` skip symlinks leaving the workspace; `search_code` filters hits through `isPathInsideWorkspace` and baseline safety; `lsp_definition` / `lsp_references` filter out URIs outside the workspace when `isSandboxActive(ctx.sandbox)` is true; `diagnostics` filters `openFiles`; `git_status_diff` / `git_branch_commit` validate `file_path`/`files` through `resolveWorkspacePath` and `plan-git-tools.ts` passes `disableHooks: isSandboxActive(ctx.sandbox)` (`-c core.hooksPath=/dev/null` or `NUL`) so repository git hooks do not run on the host under a sandbox.
  - `read_file` prefixes every line with a deterministic 2-char hex content hash (`line:hash| <line>`, from trimmed line content). `edit_file` accepts line-hash anchors (`start_anchor` / `end_anchor`, or an `edits` array verified atomically and applied bottom-to-top) and returns nearby current anchors on stale-anchor drift; `old_text` / `new_text` (plus trimmed-line fuzzy fallback) remains supported.
  - `run_command` runs `filterShellOutput` (`core/src/tools/shell-output-filter.ts`) before `truncateToolOutput`: strips ANSI codes and `\r` progress spam, collapses repetitive passing-test/boilerplate lines (`vitest`, `jest`, `pytest`, `cargo test`, `go test`, `git status`, `pnpm`/`npm` install logs) while preserving errors, diffs, stack traces, file:line refs, and exit status. When significant noise is removed, saves full raw output to `overflowDir` and appends a one-line pointer.
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Code diagnostics** (`diagnostics`, `lsp_symbols`, `lsp_definition`, `lsp_references`)
  - **Hooks**
  - **Import graph** (`code_impact`)
  - **MCP servers & Blender MCP** (direct tools when ≤ 8, or `search_tools` when > 8)
  - **Search by meaning** (`search_code`)
  - **Skills (local)** (`load_skill`)
  - **Subagents (local)** (the `task` tool)
- **Used by:**
  - **Code diagnostics**
  - **Hooks (local)**
  - **Import graph**
  - **MCP servers & Blender MCP** (`search_tools` and wrapped MCP tools)
  - **Permission rules** (`toolTargets` reads their `command` / `path` args, including `lsp_symbols`, `lsp_definition`, and `lsp_references` via `path`: rename an arg there too)
  - **Search by meaning**
  - **Skills (local)**
  - **Subagents (local)**
- **Tests:** `core/test/hashline-edit.test.ts`, `core/test/shell-output-filter.test.ts`, `core/test/tools-and-checkpoints.test.ts`, `core/test/workspace-links.test.ts`, `core/test/mcp-deferred-tools.test.ts`, `core/test/lsp-symbol-tools.test.ts`, `core/test/sandbox-file-tools.test.ts`.

### Subagents (local)
- **What:** the `task` tool (`description`, `prompt`, optional `tools`) runs a child agent loop with its own context on the same local model and returns only its final summary to the parent (at most 8000 characters). Default tools are read-only (`read_file`, `list_dir`, `grep`, `glob`, `code_impact`, `search_code`, `diagnostics`, as far as the parent has them); other tools of the parent can be named, never `task` or `update_plan` (depth 1). At most 3 per turn (`MAX_SUBAGENTS_PER_TURN`), one after another, 10 model calls each (`SUBAGENT_MAX_STEPS`; the last one gets no tools and must summarize). Each child has its own repeat detector (see **Local-model agent loop**); a repeating child ends with status `error` and the reason (on its card), and the parent goes on. A change made by a child also resets the parent's counts.
- **Same rules as the parent:** child calls run through the loop's own `runToolCall`: permission rules, approval cards (description starts with `[Subagent]`), "Always allow", mode upgrades, the turn's checkpoint and edit diagnostics. Their tokens are part of the turn's usage.
- **Chat:** a collapsible card (tool calls, status, tokens, summary) while running and after. Child messages are not stored; the card is saved as `StoredMessage.subagent` (column `messages.subagent_json`, not synced by chat sync).
- **Events:** `subagent_progress` carries the card's state; child `tool_call_start` events have `parentToolCallId` (used by turn file tracking, ignored by the live bar) and no `tool_result`.
- **Where:** `core/src/agent/subagent.ts`, `core/src/tools/task-tool.ts`, `runToolCall` in `agent/agent-loop.ts`, `SessionManager.trackLive`, `daemon/src/db/database.ts`, `web/src/components/SubagentCard.tsx`, `web/src/utils/subagent.ts`, `LiveActivityBar.tsx`, type `SubagentRun` (duplicated in core and web).
- **Rules:** A child whose tools are all read-only runs on the helper model when it is available (`acquireSubagentHelper`, asked once per child). When the helper fails, answers nothing, or the history outgrows its context, the main model goes on from the same history. Children that can write or run commands always use the main model.
- **Depends on:**
  - **Activity board**
  - **Code diagnostics**
  - **Helper model (built-in engine)** (`SmallJobModels.acquireHelper`)
  - **Hooks (local)** (child calls run them)
  - **Import graph** (`code_impact`)
  - **Live activity restore**
  - **Local-model agent loop**
  - **Per-turn tokens & cost**
  - **Permission rules**
  - **Repo map**
  - **Search by meaning**
  - **Skills**
  - **Tools available to local models**
  - **Turn file tracking**
- **Used by:** Claude Code and Antigravity don't use it (they have their own).
  - **Activity board**
  - **Hooks (local)**
  - **Live activity restore**
  - **Local-model agent loop**
  - **Per-turn tokens & cost**
  - **Permission rules**
  - **Skills (local)** (`load_skill` if the parent names it)
  - **Tools available to local models**
- **Tests:** `core/test/subagent.test.ts`. `core/test/repeat-detector.test.ts`.

### Skills (local)
- **What:** skills from `.localcode/skills/*/SKILL.md` and `.claude/skills/*/SKILL.md` (front matter `name`, `description`, including `>` / `|` block scalars; the folder name is the fallback; an AgenticDeck skill wins a name clash). Names and descriptions go into the preamble as `[Skills]` (at most 50 skills, ~4000 chars); the `load_skill` tool returns a body (file up to 64 KB). The tool exists only when the folder has skills. Read once per turn; workspace skills follow links only when they stay inside the workspace and are read through `openWorkspaceFileRead` (`O_NOFOLLOW`). List in ⚙ Chat settings (`SkillsHooksPanel.tsx`), with a collapsible **Starter skills (`obra/superpowers`, MIT)** helper to install curated skills one-click via `api.installStarterSkill(...)`.
- **Where:** `core/src/skills/skills.ts`, `core/src/tools/load-skill-tool.ts`, `agent/agent-loop.ts`, `context/context-manager.ts`, route `GET /api/workspaces/:id/skills` (`?sessionId=` reads a worktree chat's files), `web/src/components/SkillsHooksPanel.tsx`, type `SkillSummary` (web).
- **Depends on:**
  - **Local-model agent loop**
  - **Per-chat settings**
  - **Saved prompts** (front matter style)
  - **Subagents**
  - **System prompt presets & project instructions** (preamble)
  - **Tools available to local models**
- **Used by:** Claude Code and Antigravity load their own skills.
  - **Local-model agent loop**
  - **Slash commands** (`parseSkillFile` for the CLI agents' skills)
  - **Subagents (local)**
  - **System prompt presets & project instructions**
  - **Tools available to local models**
- **Tests:** `core/test/skills-and-hooks.test.ts`.

### Hooks (local)
- **What:** `.localcode/hooks.json`, a subset of Claude Code's hook format (`PreToolUse`, `PostToolUse`, `Stop`; `type: "command"`, `matcher` regex, `timeout` in seconds, default 60). The event is JSON on stdin; cwd and `CLAUDE_PROJECT_DIR` are the chat's folder. Matchers accept our tool names or Claude's (`Bash`, `Edit`, `Write`, `Read`...), and `tool_name` / `tool_input` use Claude's names (`file_path`, `old_string`), so the same scripts work.
- **Behaviour:** `PreToolUse` blocks with exit code 2 (stderr is the reason) or a JSON `decision: "block"` / `permissionDecision: "deny"`; it can never skip an approval. It runs after deny rules and before the approval card; a check command is seen as `run_command`. `PostToolUse` runs after a successful call and its feedback is appended to the result. `Stop` runs when a turn finishes (not on Stop button or errors) and can't make the model continue. A hook that fails or times out doesn't block; a note is added to the tool result. When the workspace has an OS sandbox, hooks run through `wrapShellCommandForSandbox` with child env sanitization (`sanitizeChildEnv`) and `assertSandboxReady` (fail-closed): a `PreToolUse` hook that cannot start because of the sandbox blocks the tool call instead of letting it through. In Windows containers, `CLAUDE_PROJECT_DIR` and stdin JSON project paths (`cwd`, `tool_input.file_path`) are translated to `/workspace` (`translateHookProjectPath`).
- **Trust:** hooks run only while the file's SHA-256 equals the one trusted for that folder (`workspaces.trusted_hooks_hash`), so any change asks again. The file is read once per turn. Scripts it calls are not hashed. Banner above the composer (local chats) with Review → Trust; list and revoke in ⚙ Chat settings.
- **Where:** `core/src/hooks/hooks.ts`, `runToolCall` in `agent/agent-loop.ts`, `SessionManager.startTurn`, `db/database.ts`, routes `GET /api/workspaces/:id/hooks`, `PUT .../hooks/trust`, `web/src/components/SkillsHooksPanel.tsx` (`HooksTrustBanner`, `SkillsHooksPanel`), type `HooksStatus` (web).
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Composer**
  - **Local-model agent loop**
  - **Per-chat settings**
  - **Permission rules**
  - **Subagents**
  - **Tools available to local models** (tool and argument names)
  - **Workspace Trust & security profile** (no repository hooks while untrusted)
- **Used by:** Claude Code and Antigravity handle their own hooks.
  - **Git panel**
  - **Git panel → Change folder** (the trust is per workspace id and follows a moved folder)
  - **Local-model agent loop**
  - **Permission rules**
  - **Subagents (local)**
  - **Tools available to local models**
- **Tests:** `core/test/skills-and-hooks.test.ts`, `core/test/sandbox-hooks-side-questions.test.ts`, `daemon/test/permissions-and-mentions.test.ts`.

### Code diagnostics (language servers for local models)
- **What:** after `write_file` / `edit_file` in the local loop, the edited file's errors (not warnings, at most 20 lines) are added to the tool result; the `diagnostics` tool reports one file or every open one. Servers: `typescript-language-server`, `pyright-langserver`, `gopls`, `rust-analyzer`, `csharp-ls`, and Godot's own LSP on TCP 6005 while the editor is open; missing ones are skipped and one server per language per folder runs on demand (5 min idle timeout). Also provides read-only symbol navigation (`textDocument/documentSymbol`, `textDocument/definition`, `textDocument/references`, tight 5 s timeout, capped at 40 results) via `lsp_symbols`, `lsp_definition`, and `lsp_references`, registered in local turns only when `LspManager.hasAvailableServer` finds a server for the folder.
- **Check command (fallback):** optional per folder (⚙ Chat settings, e.g. `pnpm typecheck`), run only by the tool (`check: true`, or when no server fits), never after an edit. It is gated like `run_command`: `shell` risk, command permission rules, "Always allow", checkpoint (`AgentTool.resolveShellCommand` → `ToolContext.approvedCommand`).
- **Safety:** if the model writes inside `node_modules`, that folder's `node_modules/.bin` servers are no longer run (until restart); relative PATH entries are ignored. A server already in the folder, and what a server runs itself (e.g. rust-analyzer build scripts), is trusted as in any editor. Language servers run outside the OS sandbox (known limit); `LspManager` reads files through `openWorkspaceFileRead`, `diagnostics` filters `openFiles` through `isPathInsideWorkspace`, and `lsp_definition` / `lsp_references` hide URIs outside the workspace when a sandbox is on.
- **Where:** `core/src/lsp/` (`jsonrpc.ts`, `client.ts`, `manager.ts`, `servers.ts`, `format.ts`), `core/src/tools/diagnostics-tool.ts`, `core/src/tools/lsp-symbol-tools.ts`, `appendDiagnostics` in `agent/agent-loop.ts`, `SessionManager.lsp`, routes `GET /api/language-servers` and `GET/PUT /api/workspaces/:id/check-command`, DB column `workspaces.check_command`, `web/src/components/DiagnosticsPanels.tsx` (found servers in Settings → Local models → Advanced, check command in `ChatSettingsModal`).
- **Depends on:**
  - `getAugmentedEnv`
  - **Local-model agent loop**
  - **Per-chat settings**
  - **Permission rules**
  - **Tools available to local models** (`run_command` runs the check command)
- **Used by:** Claude Code and Antigravity don't use it (they have their own).
  - **Isolated worktree chats** (stops a worktree's servers before removing it)
  - **Job chains** (workspace check command pre-fills the opt-in verification gate in **Run as chain**)
  - **Local-model agent loop**
  - **Settings dialog**
  - **Subagents (local)**
  - **Tools available to local models**
- **Tests:** `core/test/code-diagnostics.test.ts` (with `core/test/fake-lsp-server.mjs`; no real server needed), `core/test/lsp-symbol-tools.test.ts`.

### Search by meaning (embeddings index for local models)
- **What:** off by default, per folder (⚙ Chat settings, with index status and **Rebuild index**). Adds the `search_code` tool (query → top 8 chunks as `path:start-end` plus a snippet) and a preamble note, only once the folder's index is ready. Embeddings come from a second `llama-server --embedding` on the CPU running `nomic-embed-text-v1.5` (downloaded from Settings → Local models → Advanced into `<data>/embeddings/`), separate from the chat model, stopped after 10 min idle. Needs the built-in engine installed even when another runner serves the chat.
- **Index:** chunks start at the repo map's symbols (comments above them included), longer pieces and files without symbols become 60-line windows. Same file list as the repo map; only text / code files up to 256 KB, no lock files or `.env*`. Updated at each local turn and before each search: unchanged size + mtime is skipped, unchanged content (hash) is not re-embedded, and another worktree's vectors for the same file are reused.
- **Where:** `core/src/search/` (`chunker.ts`, `embeddings.ts`, `code-index.ts`), `core/src/tools/search-code-tool.ts`, `buildEmbeddingArgs` in `native/native-server.ts`, `daemon/src/runtime/code-search-service.ts`, tables `code_index_roots` / `code_index_files` / `code_index_chunks` and column `workspaces.code_search` (`database.ts`), routes `/api/workspaces/:id/code-search` (GET / PUT, `POST …/rebuild`) and `POST /api/code-search/model`, `web/src/components/CodeSearchPanel.tsx`, type `CodeSearchStatus`.
- **Depends on:**
  - **Built-in engine** (llama.cpp binaries, downloads)
  - **Local model runner**
  - **Local-model agent loop**
  - **Per-chat settings**
  - **Repo map** (symbols, file list)
  - **Tools available to local models**
  - **Verified downloads**
- **Used by:** Claude Code and Antigravity don't use it.
  - **Isolated worktree chats** and **Git panel** → Change folder (drop a folder's index before it is removed or moved)
  - **Local-model agent loop**
  - **Settings dialog**
  - **Subagents (local)**
  - **Tools available to local models**
- **Tests:** `core/test/code-search.test.ts`, `daemon/test/code-search.test.ts`.

### Permission rules (per-folder allow / deny)
- **What:** allow / deny lists for commands and paths, per workspace, on top of the three approval modes. Deny wins and blocks in every mode; allow skips the approval card when every command / path of the call matches. Commands: `*` = any text. Paths: workspace-relative, `*` in one folder, `**` across folders, a plain folder covers its contents. "Always allow this <command|path>" on an approval card writes an allow rule with the exact command or path (`suggestedRule` on `ApprovalRequest`); the Auto-All button changes the mode and writes no rule. Edited in ⚙ Chat settings → Permission rules (saved right away).
- **Per backend:** local loop checks before the approval gate (`getPermissionRules`, read before each call, so a new rule applies mid-turn). Claude Code: deny rules also go to `--disallowedTools` (`Bash(prefix:*)`, `Read/Edit/Write(./path)`), so they hold in Auto-All; at `can_use_tool` prompts deny auto-denies and allow auto-approves; Claude's own "always allow" suggestions are still sent too. Antigravity doesn't ask AgenticDeck, so rules don't apply there. Codex (`codex app-server`): it asks before every command and edit, and `CodexApprovals` applies the rules before the mode, in `auto-all` too. An allowed command that fails in the sandbox is also allowed to run again without it. `codex exec` turns get no rules.
- **Where:** `core/src/permissions/permission-rules.ts` (`evaluatePermission`, `toolTargets`, `suggestRuleForToolCall`, `sanitizePermissionRules`, `claudeDisallowedTools`), `agent/agent-loop.ts`, `providers/claude-code-runner.ts`, `SessionManager.resolveApproval` / `addPermissionRule`, DB column `workspaces.permission_rules_json` (`getPermissionRules` / `setPermissionRules`), routes `GET/PUT /api/workspaces/:id/permission-rules`, `web/src/components/PermissionRulesPanel.tsx` (inside `ChatSettingsModal`), approval card in `App.tsx`, `core/src/permissions/baseline-safety.ts` (built-in baseline deny rules, on by default in `evaluatePermission`, opt-in via `{ baselineSafety: true }` in `claudeDisallowedTools`).
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Hooks**
  - **Local-model agent loop**
  - **Per-chat settings**
  - `PermissionRule` / `ApprovalRequest.suggestedRule` (duplicated in core and web types)
  - **Subagents**
  - **Tools available to local models** (arg names)
- **Used by:**
  - **Audit log & audit bundles**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Code diagnostics** (tool path and check command)
  - **Code review** (a review denies writes whatever the rules allow)
  - **Codex CLI backend** (`CodexApprovals`)
  - **Git panel → Change folder** (rules are stored per workspace id, so they follow a moved folder)
  - **Hooks (local)** (deny rules run first)
  - **Import graph** (`code_impact` path)
  - **Local-model agent loop** (`pathMatches`, `toWorkspaceRelative` reused by `path-rules.ts`)
  - **Phase review runners (auto checks & throwaway tester)** (`evaluatePermission` before every `auto` check)
  - **Subagents (local)** (rules and approvals apply to child calls)
- **Tests:** `core/test/permission-rules.test.ts`, `daemon/test/permissions-and-mentions.test.ts`.

---

## Chat features

### Chats, rename, delete, groups
- Sessions belong to a workspace (sidebar group). `PATCH /api/sessions/:id` (title, models, prompts, thinking), `DELETE /api/sessions/:id`, `DELETE /api/workspaces/:id` (removes the group and its chats, never the folder; 409 while a chat runs).
- Chats are renamed with the pencil icon. Groups too: `PATCH /api/workspaces/:id` (`displayName`; empty = back to the repo/folder name).
- Groups stay where they are when chats get messages; dragging a group header moves it (`PUT /api/workspaces/order`, stored in `workspaces.sort_order`). New groups go on top. `GET /api/workspaces` itself stays sorted by last opened (startup picks the first one); the sidebar sorts by `sortOrder`.
- Chats inside a group stay fixed too when they get messages or updates; dragging a chat (or a main chat with its attached job chain) moves it within its workspace (`PUT /api/sessions/order`, stored in `sessions.sort_order`). New chats go on top of their group. `GET /api/sessions` itself stays sorted by `updated_at DESC` (startup opens the most recently active chat); the sidebar sorts by `sortOrder` (`sortSessionsForSidebar`, `reorderSidebarSessionIds` in `web/src/utils/job-chains.ts`).
- **Copy folder path:** clicking a group's name copies its folder path and shows a short "Path copied" toast (`copyGroupPath`, `.copy-toast`); the chevron / icon still fold the group, the pencil still renames, and a click that ends a pointer move (drag to reorder) doesn't copy (`isPointerMove`, `copyTextToClipboard` in `web/src/utils/clipboard.ts`, with a textarea fallback for the plain-HTTP phone remote).
- **Change folder:** a group can be moved or relinked to another folder from the Git panel, keeping its id, chats, display name and sort order (see **Git panel → Change folder**).
- **Running spinner & Action required badge** (spinning, pulsing arc next to a working chat, CSS `.session-running-spinner`; replaced by an amber **Action required** badge `.session-action-required-badge` whenever `waitingForApproval` is true, via `sidebarSessionStatus` in `web/src/utils/turn-usage.ts`): `SessionManager.startRun/endRun` and `tool_approval_required/resolved` emit `session_status` (`running`, `waitingForApproval`, and `outcome` when a turn stops: `completed` / `aborted` / `max_steps` / `error`) after `activeRuns`/`waitingApprovals` change, sent to every window; the sidebar updates `sessions[].running` and `sessions[].waitingForApproval` from it, and refetches the chat list on `turn_error`, on WebSocket reconnect and on window focus.
- **Job chain groups:** inside a sidebar group, each job chain is tied directly under its source (main) chat (`sourceSessionId`) inside a single `.chain-group` block with a continuous left vertical bar covering the main chat, the chain title and its child job chats (in job order), so updating a child job never detaches the chain from its main chat. The progress pill (`2/5` while running, `waiting`, `paused`, `done`, `cancelled`, via `primaryAttachedChain`) displays on the right of the main chat (and opens the chain panel on click); clicking the chain title hides or shows its child chats (chevron; a collapsed chain shows how many chats it hides; kept in localStorage `local_code.collapsedChains`, `toggleCollapsedChain` / `parseCollapsedChains`). If a chain's source chat was deleted, it falls back to a standalone `.chain-group` with the pill on its header (an active standalone chain with no chats yet goes on top of its own group only; chains are filtered by `workspaceId`). Hovering a chain title reveals a trash button (`.chain-delete-btn`) that opens `DeleteJobChainDialog` to delete the chain together with its child chats, delete only the chain (leaving child chats as independent chats), or cancel (`groupSidebarSessions`, `primaryAttachedChain` in `web/src/utils/job-chains.ts`, `renderSessionItems` in `App.tsx`, `.chain-group` in `index.css`).
- **Undo chat actions (`#btn-chat-undo`, `Ctrl+Z` / `Cmd+Z`):** Undo button beside **Sync all chats** (and `Ctrl+Z` / `Cmd+Z` outside text inputs) undoes up to 30 recent sidebar actions: chat rename, chat delete (soft-deleted via `DELETE /api/sessions/:id?soft=1` for non-worktree chats and restored via `POST /api/sessions/:id/restore`, clearing pending `chat_sync_deletions`), group rename, and chat/group drag-reorder (`web/src/utils/chat-undo.ts`, `Database.softDeleteSession` / `restoreSession` / `purgeExpiredDeletedSessions`).
- **Where:** `daemon/src/server/app.ts`, `daemon/src/db/database.ts`, `daemon/src/runtime/session-manager.ts` (`startRun`/`endRun`), `daemon/src/server/start-server.ts` (`broadcastToAll`), `web/src/utils/chat-undo.ts`, sidebar and `refreshSessionList` in `App.tsx`.
- **Depends on:**
  - `AgentEvent` type (duplicated in `core/src/types/index.ts` and `web/src/types.ts`)
  - **In-app dialogs** (remove a group)
  - **Job chains** (chain list for the sidebar groups)
- **Used by:**
  - **Agent menu (top bar)** (`checkNow` from the unified Refresh action)
  - **Chat navigation & notifications** (sidebar header controls, `session_status` outcome and waiting state)
  - **Chat sync** (exports chats; deleting a synced chat records a pending deletion in `chat_sync_deletions`, later a tombstone; sync imports, replaces and deletes chats; adds the Sync all / per-group sync buttons, status dot and `from <machine>` badge to the sidebar)
  - **Git panel → Change folder** (relinks the group, same 409 rule as deleting a workspace)
  - **Job chains** (creates a chat per job, stores `system` summary notes in the source chat)
  - **Live activity restore** (same `activeRuns` list, `startRun` / `endRun`)
  - **Resizable sidebar** (layout)
- **Tests:** `daemon/test/models-and-rename.test.ts`, `daemon/test/session-status.test.ts`, `daemon/test/session-undo.test.ts`, `daemon/test/stop-turns.test.ts`, `web/test/chat-undo.test.ts`, `web/test/job-chains.test.ts` (sidebar grouping), `web/test/clipboard.test.ts` (click vs drag).

### Chat navigation & notifications (sidebar header Back / Forward & Bell)
- **What:** Top-right of the left sidebar header (`.sidebar-brand`): **Back** (`#btn-chat-nav-back`) and **Forward** (`#btn-chat-nav-forward`) buttons (also `Alt+←` / `Alt+→` outside text inputs) step through visited chats across workspaces (pruning deleted chats and consecutive duplicates). Beside them, a **Notifications bell** (`#btn-chat-notifications`) shows a count badge (amber when any chat requires manual action, green when chats have ended) and opens a popover listing chats that need manual action first (pending tool approval — live until resolved — plus paused job chains, failed turns, step-limit stops, file conflicts, and failed auto-pushes) followed by chats whose turns or job chains ended (user-stopped turns and intermediate running-chain jobs are ignored). Clicking an item navigates to that chat (or scrolls to the bottom if already open); non-persistent items clear on visit, window focus, next turn start, or dismiss.
- **Where:** `web/src/utils/chat-nav.ts` (pure history stack and alert helpers), `web/src/components/SidebarNavControls.tsx`, `.sidebar-brand-controls` / `.sidebar-bell-*` in `web/src/styles/index.css`, wired into `App.tsx`; daemon `SessionManager.endRun` / `emit` attaches `outcome` on `session_status` (`running: false`).
- **Depends on:**
  - **Agent CLI updates** (update notices in the bell and its badge)
  - `AgentEvent` type (duplicated in `core/src/types/index.ts` and `web/src/types.ts`)
  - **Always push** (`git_sync` error)
  - **App self-update** (desktop update notice in the bell and its badge)
  - **Chats, rename, delete, groups** (`session_status` broadcast with `waitingForApproval` and `outcome`, `handleSelectSession`)
  - **Job chains** (status transitions, `chainJobOfSession`)
  - **Resizable sidebar** (narrow-sidebar header layout)
  - **Turn file tracking** (`turn_file_conflict`)
- **Used by:**
  - **Agent CLI updates**
  - **App self-update**
  - **Phone remote (pairing)** (push alert event semantics)
- **Tests:** `web/test/chat-nav.test.ts`, `daemon/test/session-status.test.ts`.

### Resizable sidebar
- **What:** Drag the sidebar's right edge to resize it (200–520 px, at most half the window). Double-click the edge to go back to 268 px. Arrow keys, Home and End also work when the edge is focused. The width is saved per device in `localStorage` (`localcode.sidebarWidth`), not in the server settings, because a good width depends on the screen. Below 760 px the handle is hidden and the phone slide-in menu keeps its own width.
- **Where:** `web/src/utils/sidebar-width.ts` (`useResizableSidebar`, `clampSidebarWidth`), `App.tsx` (`--sidebar-width` on `.app-shell`, `.sidebar-resize-handle`), `.sidebar-resize-handle` and `body.sidebar-resizing` in `index.css`.
- **Depends on:**
  - **Chats, rename, delete, groups**
  - the phone layout media query (see **Remote access**)
  - the sidebar layout in `App.tsx`/`index.css` (see **Chats, rename, delete, groups**)
- **Used by:**
  - **Activity board** (the button row wraps and its ⋯ menu spans the row)
  - **Chat navigation & notifications** (brand header buttons and bell popover must fit narrow widths)
  - **Chat sync** (sync buttons in the Chats heading and group headers must fit the width)
- **Tests:** `web/test/sidebar-width.test.ts` (clamping and stored-value parsing). The drag itself is checked by hand.

### New Chat button & default folder
- Main button opens a chat in `<data>/default-workspace` (`POST /api/workspaces/default`). The side part opens a local folder (`AddWorkspaceModal`). `/clear` (**Slash commands**) opens a new chat in the current folder with the same settings.
- **Used by:**
  - **First-run onboarding card**
  - **Slash commands**

### First-run onboarding card
- **What:** Dismissible empty-state welcome card for new users that pairs folder selection (`Open a folder` / `Start in default workspace`) with cloud CLI detection/sign-in and one-click built-in engine install plus hardware-sized starter GGUF download (`STARTER_GGUF_CATALOG`, `recommendStarterModel`).
- **Where:** `core/src/native/starter-models.ts`, route `GET /api/onboarding/status` (`daemon/src/server/app.ts`), `web/src/utils/onboarding.ts`, `web/src/components/OnboardingCard.tsx`, wired in `web/src/App.tsx` (CSS `.onboarding-*`).
- **Depends on:**
  - **Agent menu (top bar)** (`ProviderAuthModal` sign-in flow and backend switching)
  - **Built-in engine** (`native.status`, `POST /api/native/engine/install`, `POST /api/native/hf/download`, `modelFit`, `MemoryBudget`, `recommendStarterModel`)
  - **New Chat button & default folder** (`POST /api/workspaces/default`, `AddWorkspaceModal`)
- **Used by:**
  - **Start screen (empty states)** (rendered in place of the start screen while shown)
- **Tests:** `core/test/starter-models.test.ts`, `daemon/test/onboarding.test.ts`, `web/test/onboarding.test.ts`.

### Start screen (empty states)
- **What:** Outcome-first empty states for no open folder and empty chats ("What do you want done?") with three primary actions: **Chat** (focuses composer), **Plan and run** (turns on **Plan first** and prefills a request for a numbered job chain in `AGENTS.md` format), and **Schedule** (opens the **Schedules** tab). Lists running, paused, and recently finished job chains for the active folder from `jobChains`, keeps sign-in, not-installed and locked-login notices, renders the active agent name and version as a small secondary line, and yields to **First-run onboarding card** while shown.
- **Where:** `web/src/components/StartScreen.tsx`, `web/src/utils/start-screen.ts` (`folderChains`, `planAndRunPrompt`, `agentState`, `PLAN_AND_RUN_REQUEST`), `web/src/styles/start-screen.css`, wired in `web/src/App.tsx` (`handlePlanAndRun`, empty-chat top-scroll guard).
- **Depends on:**
  - **Activity board** (`openActivityWindow('schedules')`)
  - **Agent menu (top bar)** (`ProviderAuthModal`, `antigravityLocked`, `lockedLoginText`)
  - **Composer** (composer focus, per-chat drafts, starter prompts)
  - **First-run onboarding card** (`onboardingCard` replaces the start screen while shown)
  - **Job chains** (`jobChains`, `ChainPill`, `JobChainPanel`, plan badge)
  - **Plan first** (`handlePlanAndRun` enables `planFirst` and prefills a chain-format prompt)
  - **Schedules** (Schedule action opens the Schedules tab)
- **Used by:** none
- **Tests:** `web/test/start-screen.test.ts`.

### Message actions (copy / edit / retry / delete)
- **What:** Under prompts: copy, edit (resend from there), retry (resend unchanged from there, after an "Are you sure?" confirm), delete (whole turn). Under replies: copy (all text of the turn), retry, delete (reply only). Each code block in a reply has its own copy button (`CodeBlock`), which copies only that block, and a **New chat** button beside it: it opens a chat in the same folder with the same agent, local model, Claude/Antigravity model, effort, approval mode and MCP servers, and puts the block's text in that chat's composer draft (not sent). The button only shows inside the chat view (`CodeBlockActionsContext`, provided in `App.tsx`; `handleNewChatWithText`, settings from `web/src/utils/new-chat-from.ts`). **Run as chain** shows under a reply whose turn text holds two or more numbered job blocks (bold title + code block, `parseJobBlocks` in `web/src/utils/job-blocks.ts`); it opens the Run as chain dialog (see **Job chains**). In a plan's drafting chat the reply with the plan also has **Save as plan** (then **Update plan**, which shows the difference first, or **Saved as plan**, which opens the plan). In a job-list chat **Run as chain** reads **Review jobs** and shows for a single job too.
- **Where:** `web/src/components/ChatMessage.tsx` (`MessageActions`), `App.tsx` (`handleDeleteMessage`, `handleRerunMessage`), `SessionManager.deleteMessage` / `rerunFrom`, routes `DELETE /api/sessions/:id/messages/:mid`, `POST .../rerun`. Plan chats: `web/src/components/PlanChatActions.tsx` (`usePlanChat`, `SavePlanButton`); `ChatMessage` props `planJobList`, `extraActions`.
- **Depends on:** The New chat button also depends on `POST /api/sessions`, `PATCH /api/sessions/:id` (see **Chats, rename, delete, groups**) and the per-chat drafts of **Composer**.
  - CLI session ids: edits **detach** the native CLI session, and the next turn replays the transcript (`withCliHistory`)
  - **In-app dialogs** (delete, retry)
  - **Job chains**
  - **Plan service (ProjectPlan, daemon)**
  - **Plans tab**
  - stored attachments (images re-read from `savedPath`)
  - **Turn outcomes & failed turns**
- **Used by:**
  - **Continue in terminal**
  - **Job chains** (same settings rules in `jobSettingsFrom` and the web `jobDefaultsFrom`, except `approvalMode` defaults to `auto-edit`, or `auto-all` in a trusted folder that allows autonomous Auto-All; keep in sync; the Run as chain button lives here)
  - **Plans tab**
  - **Project rulesets** (sync-all chats copy the open chat's settings)
  - **Turn outcomes & failed turns**
- **Tests:** `daemon/test/message-actions.test.ts`, `web/test/new-chat-from.test.ts`, `web/test/job-blocks.test.ts`.

### Per-chat settings (⚙ next to the rename pencil)
- System prompt preset or custom prompt, project-instructions toggle, `AGENTS.md`/`CLAUDE.md` editor, thinking mode, "Send full history to the agent after sync" (`chatSyncFullHistory`, default off = short recap; saved in a separate `PATCH` so it doesn't bump `updated_at`), and `.localcode/memory.md` editor (`ProjectMemoryPanel.tsx`: view/edit/save/clear with 8,000-char / 200-line cap counters and pre-compaction auto-capture toggle `memoryAutoCapture`).
- **Where:** `web/src/components/ChatSettingsModal.tsx`, `PATCH /api/sessions/:id`, `/api/workspaces/:id/instructions`.
- **Permission rules:** the folder's allow / deny rules (`PermissionRulesPanel.tsx`); see **Permission rules**.
- **Depends on:**
  - **Chat sync** (`chatSyncFullHistory` and the recap it switches)
  - **Workspace Trust & security profile** (**Security & Sandbox** panel)
- **Used by:**
  - **Chat sync** (full-history toggle lives here)
  - **Code diagnostics** (check command panel)
  - **Hooks (local)**
  - **Isolated worktree chats** (mounts `WorktreeSetupPanel`)
  - **Permission rules** (panel lives here)
  - **Search by meaning**
  - **Skills (local)**

### Settings dialog
- **What:** Left-hand section navigation on desktop (compact `<select>` on phones): **Agents** (CLI versions/updates + cloud CLI accounts/sign-in), **Local models** (runner, models, load settings, plus collapsed **Advanced** with repo map budget, language servers and search by meaning), **Prompts & rulesets** (system prompt presets and project rulesets), **Voice**, **Chat sync**, **Phone & remote** (PC localhost only) and **About** (running build info, license and source link). One short help line per setting with longer details behind a **Learn more** toggle (`LearnMore.tsx`). Tracks unsaved changes per section, keeps edits across section switches, shows a Save / Discard bar only when dirty, and asks before closing with unsaved changes.
- **Where:** `web/src/components/SettingsModal.tsx`, `web/src/components/LearnMore.tsx`, `web/src/utils/settings-draft.ts` (`SETTINGS_SECTIONS`, `draftFromSettings`, `dirtySections`, `hasUnsavedChanges`, `draftToSettingsPatch`).
- **Depends on:**
  - **About & license files** (`AboutPanel`)
  - **Agent CLI updates** (`CliUpdatesPanel`)
  - **Agent menu (top bar)** (`buildAgentMenuRows` for account rows)
  - **App self-update** (`AppUpdatePanel`, `appUpdateChecks`)
  - **Built-in engine** (`NativeModelsPanel`)
  - **Chat sync** (`ChatSyncPanel`)
  - **Code diagnostics** (`LanguageServersPanel`)
  - **Helper model (built-in engine)** (`HelperModelSetting`, draft fields `nativeHelperEnabled` and `nativeHelperModelId`)
  - **Local model runner**
  - **Phone remote (pairing)** (`RemotePanel`)
  - **Project rulesets** (`RulesetPresetsPanel`)
  - **Repo map** (`repoMapTokens`)
  - **Search by meaning** (`EmbeddingModelPanel`)
  - **Shell output compression (rtk-oss)** (`RtkSetupPanel`)
  - **System prompt presets & project instructions**
  - **Voice input** (`VoicePanel`)
- **Tests:** `web/test/settings-draft.test.ts`.

### System prompt presets & project instructions
- **What:** Presets in Settings → Prompts & rulesets resolve from chat custom prompt → chat preset → global preset → built-in, appending deduped `LOCAL_CODE.md`, `AGENTS.md`, `CLAUDE.md`, and `.claude/CLAUDE.md` within an adaptive budget (15% of context × 3.8 chars/token, clamped 4k–48k, 18k default) cut at section boundaries with `instructions_truncated` warnings. Path-scoped rules (`.localcode/rules/*.md` and `.claude/rules/*.md` with YAML frontmatter `paths:` globs) are discovered by `core/src/context/path-rules.ts` and appended lazily once per turn to matching `read_file`/`write_file`/`edit_file` tool results (capped per rule and per turn) instead of bloating the global preamble.
- **Where:** `core/src/context/system-prompts.ts` (`normalizePromptSettings`, `projectInstructionsMaxChars`, `buildProjectInstructions`, `loadProjectInstructionsDetailed`), `core/src/context/path-rules.ts`, `context-manager.ts`, `agent-loop.ts`, `daemon/src/server/app.ts` (`/api/workspaces/:id/instructions` also returns `truncation`), `web/src/components/ChatSettingsModal.tsx`, `web/src/App.tsx`.
- **Depends on:**
  - **Skills (local)** (preamble list)
- **Used by:**
  - **First-run onboarding card**
  - **Settings dialog**
  - **Skills (local)**
- **Tests:** `core/test/project-instructions.test.ts`, `core/test/path-rules.test.ts`, `daemon/test/system-prompts.test.ts`.

### Project rulesets (Settings box + top-bar ⋯ menu Ruleset picker)
- **What:** Named rulesets in Settings → Prompts & rulesets wired to the deterministic managed ruleset engine in `core` for the unedited built-in **AgenticDeck** ruleset (`NEW_PROJECT_STARTER_PROMPT`, generated from `BUILTIN_RULESET_SECTIONS`), whose `saving-quota-and-context` section includes concise-reply guidance (brief prose, no filler/restating, verbatim code/paths/errors/safety warnings; new hash appended to `SHIPPED_BUILTIN_HASHES` in `web/src/utils/rulesets.ts`). Optional sections (`local-builds`, `releases`, `visual-style`) are switched per repo in `.localcode/ruleset.json` (`enabledSections`) or the setup dialog's checkboxes. Daemon endpoints `POST /api/workspaces/:id/ruleset/plan` and `/apply` compute diffs, run `ruleset-health.ts` checks, detect empty repos and duplicated legacy rules, block applies while a turn runs, and support per-block `keep`/`replace` choices; custom rulesets keep the two-phase prompt sync and `<!-- localcode-ruleset: <id>@<hash> -->` header marker.
- **Where:** `core/src/context/ruleset-sections.ts` (`BUILTIN_RULESET_SECTIONS`, `normalizeRepoRulesetConfig`, `renderStarterPromptRules`, `renderBranchWorkflowBody`), `core/src/context/ruleset-blocks.ts` (`parseManagedBlocks`, `renderManagedBlock`, `planAgentsMd`, `planClaudeMd`, `planClaudeSettings`, `planGlossaryMd`, `detectLegacyDuplicateRules`, `parseLegacyRulesetMarker`), `core/src/context/ruleset-engine.ts` (`planRulesetSync`, `applyRulesetSync`, `readRepoRulesetConfig`, `isManagedBuiltinRuleset`), `core/src/context/ruleset-health.ts` (`evaluateRepoRulesetHealth`, `computeRepoRulesetHealth`, `countProjectInstructionChars`, including `glossary-hygiene` and `glossary-notes` checks), `core/src/context/glossary-hygiene.ts` (`extractGlossaryEntries`, `renderGlossaryIndex`, `applyGlossaryIndex`, `validateGlossaryHygiene`, `findLeftoverGlossaryNotes`), `scripts/check-hygiene.mjs` (`pnpm run check:hygiene`, supports `--write-index`), `core/src/context/rulesets.ts` (`normalizeRulesetSettings`, called in `database.ts` `getSettings`), `daemon/src/runtime/ruleset-sync.ts` (`buildRulesetPlanResponse`, `applyRulesetForWorkspace`, `buildSimpleUnifiedDiff`, `isEmptyRepoForRuleset`), `daemon/src/server/app.ts` (`POST /api/workspaces/:id/ruleset/plan`, `/apply`), `web/src/utils/rulesets.ts` (`listRulesets`, `rulesetsToStore`, `rulesetForWorkspace`, `isManagedRuleset`, `rulesetSyncStatus`, `buildRulesetSyncPrompt`, `buildLegacyRulesCleanupPrompt`), `web/src/utils/ruleset-setup.ts` (`rulesetStatusFromHealth`, `summarizeManagedPlanStatus`), `web/src/components/RulesetSetupModal.tsx`, `web/src/components/RulesetPresetsPanel.tsx` (used in `SettingsModal.tsx`), `web/src/utils/ruleset-sync-all.ts` and `web/src/components/RulesetSyncAllModal.tsx` (sync all repos), `web/src/components/RulesetPicker.tsx` (`RulesetMenuSection`, rendered inside `TopbarMoreMenu.tsx` in `App.tsx`; `handlePickRuleset`, `insertIntoComposer`), `web/src/starter-prompts.ts` (`NEW_PROJECT_STARTER_PROMPT`, `ARCHITECTURE_PLANNING_PROMPT`), CSS `.ruleset-*`, `.more-menu-*`. Settings keys `rulesetPresets`, `defaultRulesetPresetId`, `workspaceRulesetIds` (workspace id → ruleset id).
- **Depends on:**
  - `GET /api/workspaces/:id/instructions` (reads `AGENTS.md` for custom rulesets)
  - `GET/PUT /api/settings`
  - **Message actions** (`newChatSettingsFrom` for custom-ruleset sync-all chats)
  - the starter prompt (**Composer**)
  - **Top bar overflow menu**
  - **Turn file tracking** (turn queue for custom-ruleset sync-all chats; `SessionManager.isFolderBusy` blocks ruleset apply while a turn runs in that folder)
- **Used by:**
  - **Always push** (`writeBranchWorkflowRules` reuses `renderManagedBlock` and `renderBranchWorkflowBody`)
  - **Composer** (empty-chat setup card; `NEW_PROJECT_STARTER_PROMPT` renders its rules from `BUILTIN_RULESET_SECTIONS`)
  - **Git panel → Change folder** (`workspaceRulesetIds` is keyed by workspace id, so it follows a moved folder)
  - **Settings dialog**
- **Tests:** `core/test/glossary-hygiene.test.ts`, `core/test/ruleset-duplicates.test.ts`, `core/test/ruleset-engine.test.ts`, `core/test/ruleset-health.test.ts`, `daemon/test/ruleset-sync.test.ts`, `daemon/test/rulesets.test.ts`, `web/test/ruleset-setup.test.ts`, `web/test/ruleset-sync-all.test.ts`, `web/test/rulesets.test.ts`.

### Thinking control
- `Session.thinkingMode`: `default | none | low | medium | high | xhigh | max`. LM Studio: `reasoning_effort` (`none` disables). Built-in engine: also `enable_thinking=false`. Claude: `--effort` (Off → low; `xhigh`/`max` passed through). Antigravity and local models: `xhigh`/`max` are capped to `high` (`cappedEffort` in `session-manager.ts`); Antigravity models also carry the effort in their id (e.g. `-high`).
- **Where:** per-chat settings, plus the **Effort** select next to the model picker for Claude Code chats (`App.tsx`, `#claude-effort-select`), and the `/effort` command (**Slash commands**).
- **Tests:** `daemon/test/thinking-usage-errors.test.ts`.
- **Used by:**
  - **First-run onboarding card**
  - **Slash commands**

### Model pickers
- Local: chat model select (`App.tsx`, `#model-select`); with the built-in engine, picking a model starts loading it; with the OpenAI-compatible runner it lists the endpoint's `/v1/models`. CLI: `CliModelPicker.tsx` (`#cli-model-select`) with `/api/providers/:provider/models` (exposes `refreshRef` for **Agent menu (top bar)**'s unified Refresh action to force `?refresh=1`; the picker also re-asks hourly). Every cloud backend's list comes from `MODEL_SOURCES` + `listProviderModels` (`core/src/providers/cli-models.ts`): checked at most once a day, cached in memory and `<data>/cache/models-<backend>.json`, last good or built-in list on failure, dropped after sign-in/out in the app (`cli-auth-manager.ts`). Claude Code has no list command, so it reads the pinned IDs from Anthropic's public models page (`CLAUDE_MODELS_URL`) and merges them with `CLAUDE_CODE_MODELS`. The family aliases (`fable`, `opus`, `sonnet`, `haiku`) are stored as such, but `resolveClaudeModel` turns them into the newest listed ID when a turn or side question starts, because the CLI resolves them to what was newest at its own release; the picker shows the version ("Opus (latest: 5.6)", `describeClaudeModels`). The alias goes through unchanged when an `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_USE_*` provider setting (environment or Claude Code settings files) redirects it; Antigravity runs `agy models` and enriches each entry with live capability `tier` (`high` / `medium` / `low`) and `preferred` default flags parsed from `ANTIGRAVITY_MODELS_URL` (`https://antigravity.google/docs/models.md`, `parseAntigravityModelTiers` / `applyAntigravityModelTiers`, falling back gracefully offline so `core/src/chains/model-matching.ts` stays accurate across new releases); Codex runs `codex debug models` (see **Codex CLI backend**). Tests: `core/test/cli-models.test.ts`, `core/test/model-matching.test.ts`, `daemon/test/models-and-rename.test.ts`, `web/test/model-matching.test.ts`. "Default model" passes no `--model`, so the CLI uses its own default (for Claude Code: the account's default from `/model`). The `/model` command (**Slash commands**) switches or focuses these pickers (`#model-select`, `#cli-model-select`).
- **Depends on:**
  - **Codex CLI backend**
- **Used by:**
  - **Agent CLI install**
  - **Agent CLI updates** (drops and re-reads a backend's list after an update)
  - **Agent menu (top bar)** (triggers `?refresh=1` on `CliModelPicker` and reloads local models)
  - **Code review** (agent and model of a review)
  - **Job chains** (`JobChainUi.tsx` model mapping)
  - **Plan service (ProjectPlan, daemon)** (`SessionManager.listModelsForBackend` for hands-off runner model matching)
  - **Slash commands**

### Agent handover (switching agents mid-chat)
- **What:** Switching the agent in a chat that has messages opens a dialog: **Just switch** (default), **Handover prompt** (switch and fill the composer with `HANDOFF_PROMPT` so the user can pick a model and effort, edit it, and send manually), or Cancel. After a turn fails (e.g. a usage limit), its failure card offers **Continue with …** for the other agents (switches and fills the composer with `HANDOFF_PROMPT`). On the first turn after any switch, the daemon prepends a handover note (previous agent, branch, `git status --short`, `git diff --stat HEAD`, recent commits) for the model only; the stored message stays as typed. CLI agents then start a fresh native session from the full transcript, because their old session misses the other agents' turns.
- **Where:** `web/src/components/Handover.tsx` (`HandoverModal`, `HANDOFF_PROMPT`, `withHandoffPrompt`, `isQuotaError`), `App.tsx` (`handleBackendChange`, `switchBackend`, `handOverTo`), `SessionManager.startTurn` + `buildHandoffNote` / `withCliHistory(…, handoffNote)`. The last agent is stored in meta `lastTurnBackend:<sessionId>`.
- **Depends on:**
  - CLI session ids
  - **Codex CLI backend**
  - git
  - Message actions (`withCliHistory`)
  - **Turn outcomes & failed turns**
- **Used by:**
  - **Agent menu**
  - **Chat sync** (recap reuses `buildWorkspaceState` from `daemon/src/runtime/git-state.ts` and `withCliHistory`; the recap note and handover note are combined in `startTurn`)
  - **Continue in terminal**
  - **Job chains** (copy of `isQuotaError` decides the `usage_limit` pause; keep in sync)
  - **Media rig** (`handover` scene and the hero video)
  - **Plan first** (optional agent/model/effort handoff on **Approve plan**)
  - **Turn outcomes & failed turns**
- **Tests:** `daemon/test/handover.test.ts`, `web/test/handover.test.ts`, `daemon/test/chat-sync.test.ts`.

### Attachments
- Drag-drop / paste images and files; saved under `<data>/attachments/<session>`; text files inlined. `web/src/utils/attachments.ts`, `SessionManager.prepareTurnAttachments`.
- **Used by:**
  - **`@` mentions** (adds `mention: true` text attachments for local models; `rehydrateAttachments` skips them on retry)
  - **Chat sync** (exports attachments with caps, skips mention ones)
  - **Godot visual check** (frames and log)

### Usage meter (bottom right)
- Claude 5h / weekly from `rate_limit_event` (stored via `setMeta('claudeUsage')`) and Antigravity from `agy usage`. `UsageMeter.tsx`, `GET /api/usage`. On local-model chats the pill shows "Quotas" so plan limits remain one click away without duplicating the context pill.
- **Reset:** once a window's `resetsAt` has passed it shows as 0% with `reset: true` ("reset, waiting for new data") until fresh data arrives; the old `resetsAt` is kept (the next one is never guessed) and the stored meta is not changed. `GET /api/usage` applies this with `expireUsageWindows` (`daemon/src/runtime/usage-windows.ts`); the meter applies the same rule on its own clock (`web/src/utils/usage-windows.ts`: `expireUsageWindows`, `sortUsageWindows` — 5-hour limit before weekly limit per group across all agents, `nextResetAt`, `formatReset`) and sets a timer for the next reset that re-renders and re-fetches `/api/usage` once. Field `reset` of `UsageWindow` is duplicated in core and web.
- **Used by:**
  - **Activity board** (quota cards)
  - **Forecast (planned work & finish times)**
  - **Job chains** (usage-limit reset time from the same windows, through `expireUsageWindows`, so a past window never yields a reset time)
  - **Quota run-out prediction**
  - **Schedules**
- **Tests:** `daemon/test/usage-windows.test.ts`, `web/test/usage-windows.test.ts`, `daemon/test/job-chains.test.ts` (`usageResetAt`).
- **Depends on:**
  - **Codex CLI backend** (`getCodexUsage` reads the newest session file; `GET /api/usage` returns `codex`)

### Per-turn tokens & cost
- **What:** each turn's tokens (input, cached input, output) and cost where the agent reports it, plus measured speed for local models on llama-server ("read 512 tok/s · write 42.5 tok/s · 63% draft accepted"; absent when the server sends no `timings`), shown under the turn's last reply ("12.3k in (10k cached) · 850 out · $0.04"; "≈" when estimated) and summarized in a dedicated context & tokens pill (`ChatContextMeter.tsx`) next to the usage quota pill in the composer footer. The pill shows a tiny green/yellow/red context bar (ok `< 65%`, warn `65–84%`, danger `>= 85%`) plus compact token text when local context is available, or compact chat token total (`2.5M tok` / `850 out`) otherwise; clicking it opens a popover with the full context bar, compaction count, input/cached/output/total/cost breakdown, and last-turn summary. Totals include turns whose messages were deleted or retried (the tokens were spent).
- **Where:** `core/src/agent/turn-usage.ts` (`TurnUsageTracker` wraps each backend's `onEvent` and sends one `turn_usage` event just before `turn_complete` / `turn_error`; `usageFromClaudeResult`), table `turn_usage` + `saveTurnUsage` / `listTurnUsage` in `daemon/src/db/database.ts`, saved in `SessionManager.emit`, returned as `turnUsage` by `GET /api/sessions/:id/messages`; UI `web/src/utils/turn-usage.ts` (`contextLevel`, `formatCompactTokensPill`), `web/src/components/ChatContextMeter.tsx`, `ChatMessage.tsx` (`turnUsage` prop), `App.tsx`.
- **Sources:** Local model: server `usage` per call (prompt + completion), else estimates (`estimated`). Speed and draft acceptance come from llama-server's per-call `timings` (parsed in `core/src/llm/lmstudio-client.ts`), summed over the turn's calls including subagents (time-weighted), stored in `turn_usage.prompt_tps` / `output_tps` / `draft_acceptance`; chat totals don't show speed. Claude: `result` event `usage` (input + cache read + cache creation) and `total_cost_usd`, summed over results in a turn. Antigravity: output + thinking tokens only. Stopped turns fall back to the live `stream_progress` count. Codex: the session file's token totals for the turn (input includes cached, output includes reasoning; no cost).
- **Depends on:** Types `TurnUsage` / `TurnUsageRecord` / `ContextUsage` are duplicated in core and web.
  - **Antigravity CLI backend**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Local-model agent loop** (`context_usage` + `turn_usage`)
  - `SessionManager.emit`
  - **Subagents (local)** (child calls are added to the turn)
- **Used by:**
  - **Audit log & audit bundles**
  - **Built-in engine** (Compare speed reads `timings`)
  - **Composer** (`ChatContextMeter` pill in `.composer-footer-right`)
  - **Subagents (local)**
- **Tests:** `core/test/local-speed.test.ts`, `core/test/turn-usage.test.ts`, `daemon/test/activity-and-usage.test.ts`, `web/test/turn-usage.test.ts`.

### Audit log & audit bundles
- **What:** Append-only local record of agent turns, tool calls, approval decisions, chain verify gates and pauses, and AgenticDeck's commits, with secrets redacted. **Export audit bundle** downloads JSON with a SHA-256 manifest; **Copy audit summary** gives PR-ready Markdown.
- **Where:** `daemon/src/runtime/audit-log.ts` (redaction, Markdown, `buildAuditBundle`, `verifyAuditBundleSha256`), `daemon/src/runtime/audit-recorder.ts` (`AuditRecorder`, fed by `SessionManager.emit`), `JobChainRunner` (`verify_gate`, merge `git_commit`, `chain_pause` / `chain_done`), table `audit_events` in `daemon/src/db/database.ts` (triggers refuse UPDATE / DELETE; rows outlive deleted chats), `daemon/src/server/audit-routes.ts` (`GET /api/audit/events`, `GET /api/audit/export`), `web/src/utils/audit-export.ts`. Types duplicated in `web/src/types.ts`.
- **Contract:** `manifest.sha256` = SHA-256 of `JSON.stringify({ version, scope, events, summaryMarkdown })`, `scope` being `manifest.scope`. `ruleOutcome` is what the workspace's rules say about a call, not proof the agent's CLI enforced it.
- **Depends on:**
  - **Always push (auto commit & push on a work branch)** (turn-end commits, merged files)
  - **Job chains** (`chainIdForSession`, verify gates, merges)
  - **Per-turn tokens & cost** (`turn_usage`)
  - **Permission rules (per-folder allow / deny)** (`evaluatePermission`, `toolTargets`)
  - **Turn outcomes & failed turns** (`redactSecrets`, final turn events)
- **Used by:**
  - **Headless chain runner (`local_code run-chain`)**
  - **Job chains** (records; panel export; Pull Request body)
  - **Top bar overflow menu** (export actions)
- **Tests:** `daemon/test/audit-log.test.ts`.

### Activity board
- **What:** the sidebar row next to New Chat has **Activity** (`#btn-activity-board`, pulse icon), **Dashboard** (`#btn-dashboard`) and a ⋯ menu (`#btn-sidebar-more`, holds **Import & resume CLI chats**, see **CLI history import**); the icon buttons wrap under New Chat on a narrow sidebar. Activity and Dashboard open the same window on their own tab, and switching tabs keeps it open. The Activity button shows a badge with the number of running chats (amber when one waits for approval).
  - **Activity tab** (summary, actionable): four cards (active now; planned work still to start and blocked; estimated finish as time from now and clock time, with confidence; quota outlook = highest 5-hour and weekly plan windows per agent (or per quota group when an agent has multiple groups, such as Antigravity's Gemini vs Claude/GPT pools) with compact reset countdowns like `95% / 3d`, current values only); **Needs attention** (chats waiting for approval, then paused or pausing job chains, then plan attention cards for unapproved `auto` commands and unresolved "Needs you" items with blocking items prioritized, then other blocked work; work blocked behind a listed chain or chat is counted on its card) with **Open chat**, **Open plan** (jumps to the `plans` tab at that plan & phase), quick **Pass** / **Later** buttons for waiting Needs You items, **Pause chain** / **Resume chain**, **Auto-resume** and **Agent fallback**; **Running chats** across workspaces: title, workspace, agent, branch, plan progress (`3/5 steps`, when the chat has a plan), chain title and `job 2/4`, state ("Running" / "Waiting for approval: <tool>") and elapsed time. Waiting chats come first; clicking a row opens that chat.
  - **Dashboard tab** (full report): planned work grouped **By workspace** (and chain / queued messages / schedules / chats) or **By agent**, including queued turns and schedules due in 24 h, each with its time left, start / end and basis ("based on 24 past runs" / "rough estimate"), blocked work with its reason; a timeline with one lane per workspace (parallel work stacks in sub-rows), a "now" line, running (solid) and planned (dashed) blocks, replaced by a list on phones; quota per agent (current % per window, headroom, reset countdown, planned and blocked jobs; local models show "No quota"). Loading, empty and error states. Both tabs also show the predicted quota use (see **Quota run-out prediction**).
  - **Schedules tab**: hosts `SchedulesPanel` (create, edit, enable, run now, delete schedules).
  - **Plans tab** (beside Activity, Dashboard and Schedules; `ACTIVITY_TABS` in `web/src/utils/sidebar-menu.ts`): see **Plans tab**.
  - Both Activity and Dashboard tabs refresh on `session_status` and job chain updates, with a 30 s safety poll, only while the window is open. Antigravity quotas are asked for only when the window opens and on the Dashboard's Refresh button, never with `refresh=1`, so the daemon's 60 s cache decides whether `agy usage` runs.
- **Where:** `SessionManager.activity()` (adds `planProgress` from the session's plan) / `isWaitingForApproval()` (tracks `tool_approval_required` / `_resolved` events per running chat in `waitingApprovals`, cleared in `startRun` / `endRun`) and `session_status { waitingForApproval }` sent to every window; `GET /api/activity`; `GET /api/sessions` adds `waitingForApproval`; UI `web/src/components/ActivityModal.tsx` (tabs: Activity, Dashboard, Schedules; shares one `useActivityData.ts` hook: activity, forecast, usage, plus `projectPlanApi.attention()` refreshed on `project_plan_changed`), `ActivityBoard.tsx` (Activity tab, renders `PlanAttentionCard.tsx`), `DashboardPanel.tsx` (Dashboard tab), `SchedulesPanel.tsx` (Schedules tab), `ChainQuickActions.tsx`, pure helpers `web/src/utils/dashboard.ts` (formatting, attention cards, grouping, timeline layout, quota, chain actions; `fallbackPatch` is also used by the chain panel), `SidebarMoreMenu.tsx`, `web/src/utils/sidebar-menu.ts` (tab ids, arrow-key moves), buttons in `App.tsx`.
- **Depends on:** Type `ActivityEntry` duplicated in core and web.
  - approval events from **Local-model agent loop** and **Claude Code CLI backend** (Antigravity runs without in-app approvals)
  - **Claude Code CLI backend**
  - **CLI history import** (its menu entry)
  - **Codex CLI backend**
  - **Forecast (planned work & finish times)** (planned and blocked work, estimates)
  - **Job chains** (chain labels, pause / resume / toggles through its API, `job_chain_updated`, plan badge)
  - **Live plan checklist (above the composer)** (plan progress)
  - **Local-model agent loop**
  - **Plan service (ProjectPlan, daemon)** (`listPlanAttention` for unresolved "Needs you" items and reviews awaiting `auto` command approval)
  - **Plans tab** (attention summaries, `PlanAttentionCard`)
  - **Quota run-out prediction**
  - **Resizable sidebar** (button row layout)
  - **Schedules** (Schedules tab)
  - `SessionManager` run list (`activeRuns`, the same one behind `runningTurns()`)
  - **Subagents (local)** (their approval requests show as waiting)
  - `subscribe`/`emit`
  - **Usage meter** (`GET /api/usage`, reset rules, `formatReset`)
- **Used by:**
  - **CLI history import**
  - **Forecast (planned work & finish times)**
  - **Job chains** (`fallbackPatch` in the chain panel)
  - **Media rig** (`activity` and `job-chain` scenes)
  - **Plans tab**
  - **Quota run-out prediction**
  - **Start screen (empty states)** (Schedule action opens the Schedules tab)
  - **Subagents (local)**
- **Tests:** `web/test/dashboard.test.ts` (formatting, attention cards, grouping, timeline, quota, chain actions), `daemon/test/activity-and-usage.test.ts` (entries and plan progress), `web/test/job-chains.test.ts` (`chainJobOfSession`), `web/test/turn-usage.test.ts` (labels), `web/test/sidebar-menu.test.ts` (menu and tab keys), `daemon/test/session-status.test.ts` (shared `session_status`).

### Live activity restore (coming back to a running chat)
- **What:** Switching away from a running chat and back (or opening it in another window or on the phone) shows its true live state: phase (loading model / thinking / responding / tool), the real start time of the turn, the model load and each running tool (counters keep counting, they don't restart at zero), and the text and reasoning streamed so far. A chat that no longer runs shows no stale "Loading model". Stop clears the live state even when the daemon has no turn left for that chat.
- **Where:** daemon `SessionManager.trackLive` (updates `ActiveRun.live` from each event in `emit`) and `liveState(sessionId)`; `start-server.ts` sends `turn_live_state` to the window that subscribes; `GET /api/sessions/:id/messages` adds `live`. Web: `web/src/utils/live-state.ts` (`liveViewFromState`, shifts times by `serverNow` for clients with another clock; `activityStartedAt`), `applyLiveState` / `liveRestoredForRef` / `handleAbort` in `App.tsx` (the WebSocket snapshot wins over the HTTP one, which is applied only when no snapshot came yet or the chat is idle), `startedAt` of `LiveActivityBar.tsx`.
- **Depends on:**
  - `/ws` per-chat routing
  - **Chat scrolling**
  - **Chats, rename, delete, groups**
  - Claude Code and Antigravity backends
  - **Codex CLI backend**
  - events of **Local-model agent loop**
  - `loadSessionDetail` shared with **Chat scrolling**
  - **Local model runner** (`model_loading` / `model_ready`)
  - **Local-model agent loop**
  - `SessionManager` run list (`activeRuns`, `startRun` / `endRun`, see **Chats, rename, delete, groups**)
  - **Subagents (local)** (`subagent_progress` is kept on the running `task` call)
  - **Turn outcomes & failed turns**
  - types `TurnLiveState` and `AgentEvent` (duplicated in `core/src/types/index.ts` and `web/src/types.ts`)
- **Used by:**
  - **Subagents (local)**
  - **Turn outcomes & failed turns**
- **Tests:** `daemon/test/live-state.test.ts` (snapshot on resubscribe keeps the start times, phase and streamed text, idle after Stop, the messages endpoint), `web/test/live-state.test.ts` (helper), plus `daemon/test/session-status.test.ts` and `daemon/test/stop-turns.test.ts`.

### Top bar overflow menu
- **What:** Single ⋯ menu always at the right end of the top bar (`#btn-topbar-more`), holding uniform icon + label rows for **Ruleset** (inline picker and sync actions), **MCP servers** (connected/total count), **Dev server** (toggles the preview drawer) and **Continue in terminal**. Shows the amber ruleset warning dot on the closed ⋯ button when the repo needs sync. Top-bar controls that don't fit on narrow windows (right-most first) move into the top of this same menu (no horizontal scrollbar, never a second "more" button) and move back when there is room. On phones the toolbar gets its own line.
- **Where:** `web/src/components/OverflowToolbar.tsx` (each child has its own DOM node, moved between row and menu so it keeps its state), `web/src/components/TopbarMoreMenu.tsx`, `web/src/utils/topbar-more.ts` (`countFitting`, `rulesetNeedsSync`, `formatMcpConnectionCount`, `mcpStatusTone`, `moreMenuButtonLabel`), `web/src/components/RulesetPicker.tsx` (`RulesetMenuSection`), used in the `App.tsx` header. Buttons with `data-closes-menu` close the menu. CSS `.toolbar-*`, `.more-menu-*`, `.topbar-controls`.
- **Depends on:**
  - **Audit log & audit bundles**
  - children having the same natural width in the row and the menu (`.toolbar-item`)
- **Used by:**
  - **Agent menu (top bar)** (first item in the toolbar)
  - **Continue in terminal** (row in `TopbarMoreMenu`)
  - **Dev processes & preview** (Dev server row in `TopbarMoreMenu`)
  - **Godot visual check** ("Check game visually" row)
  - **MCP servers & Blender MCP** (MCP servers row in `TopbarMoreMenu`)
  - **Project rulesets** (Ruleset section in `TopbarMoreMenu` and warning dot on `#btn-topbar-more`)
- **Tests:** `web/test/topbar-more.test.ts`.

### Agent menu (top bar)
- **What:** Compact top-bar button (`#btn-agent-menu`: status dot, active agent name, inline problem badge when offline / not found / not signed in, and chevron) replacing the four-button backend switcher, CLI status pills, and per-picker refresh icons. Its popover lists Local Model, Claude Code, Antigravity and Codex (keeping `#btn-backend-*` and `#btn-*-signin` ids) with status dot, short version / local engine name, account state, and Setup / Sign in / Account action (opens the CLI auth modal). Switching is disabled while a turn runs. One **Refresh** action (`#btn-agent-refresh`) at the bottom re-detects CLIs and logins, reloads local and active CLI models, and runs `checkNow` for CLI updates via `Promise.allSettled`, reporting errors per part without stopping the others. Supports keyboard navigation (arrows, Home/End, Escape with focus return, Tab).
- **Where:** `web/src/components/AgentMenu.tsx`, `web/src/utils/agent-menu.ts` (`buildAgentMenuRows`, `activeAgentRow`, `shortCliVersion`, `runAgentRefresh`), wired in `App.tsx` (`handleAgentRefresh`, `cliModelRefreshRef`), CSS `.agent-menu*`.
- **Depends on:**
  - **Agent CLI install** (the sign-in dialog it opens installs a missing CLI)
  - **Agent CLI updates** (`useCliUpdates().checkNow`)
  - **Agent handover** (`handleBackendChange`)
  - **Antigravity CLI backend**
  - **Chats, rename, delete, groups**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Model pickers** (`CliModelPicker` `refreshRef`, `api.listModels`)
  - `moveIndex` (`web/src/utils/sidebar-menu.ts`)
  - **Top bar overflow menu**
- **Tests:** `web/test/agent-menu.test.ts`.
- **Used by:**
  - **First-run onboarding card**
  - **Settings dialog**
  - **Start screen (empty states)** (sign-in modal and locked-login notices)

### Chat scrolling
- **What:** The chat follows new output only while you're at the bottom (within 80px). Scrolling up to read stops it, and sending a message jumps to the bottom again. Each chat's scroll position is remembered while the app is open: switching back to a chat returns to where you left it (or to the bottom if you were there, or the chat is opened for the first time). Floating ⇈/⇊ buttons jump to the top and bottom (under 760 px they are smaller and sit in a right gutter of the chat; see **Phone remote**). The scrollbar is wider and more visible.
- **Where:** `App.tsx` (`chatStreamRef`, `stickToBottomRef`, `updateScrollEdges`, `scrollChatTo`, `handleChatScroll`, `scrollMemoryRef`, `loadedSessionId`), CSS `.chat-stream-wrap`, `.chat-jump-btn`.
- **Used by:**
  - **Live activity restore** shares `loadSessionDetail` (which also sets `loadedSessionId`)

### Slash commands (`/btw`, `/mcp`, `/model`, `/effort`, `/compact`, `/clear`, `/undo`)
- **What:** Typing `/` in the composer opens a menu (↑/↓, Tab or Enter to pick, Esc to hide) of the commands AgenticDeck runs itself; they never reach the agent. Below them come the saved prompts and, tagged with the agent's name, the selected CLI agent's own skills and custom commands (`listAgentCommands`: Claude Code reads `.claude/skills` and `.claude/commands` in the project and home folder plus account-synced skills; Antigravity reads `.agents/skills` and its variants, `~/.gemini/config/skills` and its built-in skills; nothing for Codex and local models; plugins and the CLIs' interactive built-ins are not listed). On a name clash AgenticDeck wins, then saved prompts. Any other `/command` is sent as text. The CLIs only expand a command at the very start of a prompt and take everything after it as arguments, so when history or a handover note comes first, `agentCommandNote` adds a line right before the command telling the agent to run it. `/compact` is handled only for local-model chats; Claude Code and Antigravity get it as text (their own command). Only `/btw` and `/mcp` run while a turn is in progress.
- **Commands:** `/btw <question>` side answer card (closable, collapsible, scrollable stack above the composer so multiple answers never hide the input box, not stored, not sent to the CLI session); `/mcp` opens the MCP panel; `/model [name]` switches the chat's model (local: exact or unique partial id; CLI: passed as `--model`, `default` = CLI default) or opens the picker; `/effort [default|off|low|medium|high|xhigh|max]` sets `thinkingMode`; `/compact` summarizes older local messages now; `/clear` opens a new chat in the same folder with the same settings (`handleNewChatWithText`); `/undo` restores the newest checkpoint after a confirm.
- **`/btw` per backend:** Claude Code runs `claude -p --resume <id> --fork-session --no-session-persistence --tools "" --strict-mcp-config --disable-slash-commands --output-format json` (no session yet: transcript instead). Antigravity (`agy` has no fork flag) gets the recent transcript in a fresh `agy -p` call, which `agy` does save as its own conversation. Local models: one completion with the transcript, no tools; on the built-in engine it refuses while a local turn runs (one request at a time). CLI side questions (`askCliSideQuestion`, `runCliOnce`) and `claude mcp list` (`listClaudeCliMcpServers`, `GET /api/sessions/:id/cli-mcp`) sanitize child environments (matching the main CLI turns) and run through the workspace's sandbox (`wrapCommandForSandbox` + `assertSandboxReady`), failing closed if the sandbox is unavailable and explaining when the CLI isn't visible or signed in inside the sandbox (`explainSandboxedCliError`).
- **Where:** `core/src/prompts/agent-commands.ts` (`listAgentCommands`, `agentCommandNote`, used by `withCliHistory`), route `GET /api/workspaces/:id/agent-commands?backend=`; `web/src/utils/slash-commands.ts` (registry, `agentCommandEntries`, `parseSlashCommand`, `slashSuggestions`, `parseEffortArg`), `web/src/components/SlashCommandUi.tsx` (`SlashMenu`, `BtwStack`, `BtwCard`, `syncBtwCollapsed`), `runSlashCommand` / `askBtw` in `App.tsx`; `core/src/providers/side-question.ts`; `SessionManager.askSideQuestion` / `compactNow`; routes `POST /api/sessions/:id/btw`, `POST /api/sessions/:id/compact`, `GET /api/sessions/:id/cli-mcp`, `POST /api/sessions/:id/cli-terminal`.
- **Depends on:**
  - `AgentCommand` (duplicated in core and web types)
  - **Antigravity CLI backend**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Checkpoints / Undo turn**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - `collectPromptFiles` (**Saved prompts**)
  - **Composer**
  - **Helper model (built-in engine)** (`/btw` in a local-model chat works during a turn with it, and leaves the main model's KV slot alone)
  - **In-app dialogs** (`/undo`)
  - **Local model runner: built-in engine, LM Studio or OpenAI-compatible endpoint**
  - **Local-model agent loop** (`compactHistory`, LLM client)
  - **MCP servers & Blender MCP**
  - **Model pickers**
  - **New Chat button & default folder**
  - `parseSkillFile` (**Skills (local)**)
  - **Saved prompts**
  - **Skills**
  - **Thinking control**
  - `withCliHistory` (transcript)
- **Used by:**
  - **`@` mentions** (same `ComposerMenu` in `SlashCommandUi.tsx`)
  - **Composer**
  - **Forecast (planned work & finish times)**
  - **Saved prompts** (listed in the same `/` menu; `/save` and `/unsave` are AgenticDeck commands)
- **Tests:** `web/test/slash-commands.test.ts`, `core/test/agent-commands.test.ts`, `core/test/side-question.test.ts`, `core/test/sandbox-hooks-side-questions.test.ts`, `daemon/test/slash-commands.test.ts`, `daemon/test/handover.test.ts` (`withCliHistory`).

### Saved prompts (reusable `/` prompts per folder)
- **What:** reusable prompts listed in the composer's `/` menu after AgenticDeck's commands. Sources: `.localcode/prompts/*.md` (AgenticDeck's own, committed with the repo) and Claude Code's `.claude/commands/*.md` (sub-folders become `folder:name`); a AgenticDeck prompt wins a name clash, and names taken by built-in commands are hidden. Optional front matter `description:` / `argument-hint:`; the body may use `$ARGUMENTS` and `$1`..`$9` (args without placeholders are appended). `/save <name> [text]` saves one (no text = your last message); `/unsave <name>` deletes a AgenticDeck one.
- **Per backend:** Claude Code gets `/name args` for `.claude/commands` prompts (it runs its own commands); everything else gets the filled-in text, which is what's stored in the chat. `@` mentions in a prompt body work as usual.
- **Where:** `core/src/prompts/saved-prompts.ts` (`listSavedPrompts`, `saveSavedPrompt`, `deleteSavedPrompt`, `parsePromptFile`), routes `GET /api/workspaces/:id/prompts`, `PUT|DELETE /api/workspaces/:id/prompts/:name`, `web/src/utils/slash-commands.ts` (`savedPromptCommands`, `expandSavedPrompt`, `savedPromptText`, `SlashCommandDef.prompt`), `savedPrompts` state / `handleSendPrompt` / `runSlashCommand` (`save`, `unsave`) in `App.tsx`. Reloaded when the folder changes and each time a `/` command starts being typed.
- **Depends on:**
  - **Composer**
  - `SavedPrompt` (duplicated in core and web types)
  - **Slash commands** (registry, `SlashMenu`)
- **Used by:**
  - **Composer**
  - **Git panel → Change folder** (prompt files live in the folder and move with it)
  - **Schedules**
  - **Skills (local)** (front matter style)
  - **Slash commands** (`collectPromptFiles`, the `/` menu)
- **Tests:** `core/test/saved-prompts.test.ts`, `web/test/slash-commands.test.ts`, `daemon/test/permissions-and-mentions.test.ts`.

### `@` mentions (`@file`, `@folder/`, `@diff`, `@process`)
- **What:** typing `@` in the composer opens a picker (↑/↓, Tab or Enter, Esc) of `@diff` (staged + unstaged git diff), `@process` / `@process:<name>` (dev process logs, last 200 lines) and workspace files / folders (`git ls-files` incl. untracked, else a folder walk skipping `node_modules`, `dist`, ...). The prompt is stored as typed; unknown `@words` stay plain text.
- **Per backend:** local loop: each mention becomes a text attachment (`mention: true`; files up to 64 KB, folders as a file list, diff up to 60k chars) that stays in the chat history and shows as a chip; on retry they're rebuilt, not resent. Claude Code / Antigravity: the prompt they get adds "Mentioned paths (read them yourself)" with absolute paths, plus `@diff` / `@process` inlined (they aren't files).
- **Where:** `core/src/mentions/mentions.ts` (`parseMentionTokens`, `mentionSuggestions`, `resolveMentions`, `mentionAttachments`, `mentionCliNote`), `SessionManager.startTurn` / `mentionContext` / `rehydrateAttachments`, route `GET /api/workspaces/:id/mentions?q=&sessionId=`, `web/src/utils/mentions.ts` (`activeMentionQuery`, `applyMention`), `MentionMenu` in `SlashCommandUi.tsx`, picker state in `App.tsx`.
- **Depends on:**
  - **Attachments** (`formatUserAttachmentNotes` inlines them for the local model)
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Composer**
  - **Dev processes & preview** (`ProcessManager.list` / `getLogs`)
  - `GitService.getDiff`
  - **Isolated worktree chats** (uses the chat's worktree folder)
  - **Local-model agent loop**
  - `MessageAttachment.mention` (duplicated in core and web types)
  - **Slash commands** (`ComposerMenu`)
- **Used by:**
  - **Import graph** (`listWorkspaceFiles`)
  - **Repo map** (`listWorkspaceFiles`)
- **Tests:** `core/test/mentions.test.ts`, `web/test/mentions.test.ts`, `daemon/test/permissions-and-mentions.test.ts`.

### Live plan checklist (above the composer)
- **What:** read-only, collapsible checklist (pending / in progress / done / blocked) pinned above the composer, updated live during a turn and saved with the chat.
- **Where:** `core/src/agent/plan-sources.ts` (turns each backend's plan calls into `PlanItem[]`), `formatCurrentPlanBlock` in `core/src/context/context-manager.ts` (shared with `tools/plan-git-tools.ts` so `update_plan` returns the formatted `[Current Plan]` checklist in its own tool result, keeping step 1's user-message reminder in `storedMessagesToLLM` untouched for mid-turn KV-cache reuse), the two CLI runners, `SessionManager.startTurn` (`onPlanPersist` → `db.updateSession({ plan })`, column `plan_json`), `web/src/components/PlanPanel.tsx`; collapsed state in `localStorage` (`local_code.planCollapsed`).
- **Event:** one shared daemon event, `plan_updated` (`{ sessionId, turnId, plan }`), from every backend; the chat's saved `Session.plan` is loaded on open.
- **Sources:** local loop `update_plan`; Claude Code `TodoWrite` (whole list) or `TaskCreate` / `TaskUpdate` (per item, id from the "Task #N" result); Antigravity `update_steps` (whole list, `done` → completed). Claude Code 2.1.x print mode didn't expose any to-do tool when checked, so Claude chats only show a plan when the CLI offers one.
- **Depends on:**
  - **Antigravity CLI backend**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Local-model agent loop**
  - `PlanItem` (duplicated in core and web types)
  - the `plan_json` session column
- **Used by:**
  - **Activity board** (plan progress)
  - **Composer** (rendered above the box)
  - **Media rig** (`chat` and `phone` scenes)
  - the CLI TUI (`cli/src/tui.tsx` also reads `plan_updated`)
- **Tests:** `core/test/plan-sources.test.ts`, `core/test/observation-masking.test.ts`.

### Plan first (per-chat switch in the composer)
- **What:** While the switch is on, every turn runs read-only (`startTurn` `readOnly`, shared with **Code review**) with a model-only note to clarify, propose a plan, and write no code. **Approve plan** (above the composer) turns the switch off and starts the implementation turn, with an optional **Run with…** chooser to switch agent, model, or effort (reusing **Agent handover** when switching agents; unchanged keeps single-click approval identical).
- **Guarantees per agent:** all: no checkpoint (no Undo), no git pull, commit or push, no part in **Turn file tracking**; `@` mentions still resolve. Local: only `read` tools, no MCP, no hooks. Claude Code: write and shell tools disallowed, `--strict-mcp-config`, prompts denied, but the user's own Claude Code hooks and allow rules still apply. Codex: `-s read-only`, MCP servers named in `CODEX_HOME/config.toml` off; servers defined elsewhere are not, and Windows may use the `unelevated` sandbox. Antigravity (weakest): `agy --mode plan --sandbox`, its MCP servers stay on. The bar states the weaker ones.
- **Where:** `daemon/src/runtime/plan-first.ts` (note, approval message), `SessionManager` (`launchTurn`, `setPlanFirst`, `approvePlan` accepting optional `{ backend, modelId, effort }`), columns `plan_first` / `plan_proposed` (per computer: not synced, don't change `updated_at`), `PATCH /api/sessions/:id` (`planFirst`), `POST /api/sessions/:id/plan/approve` (passes optional overrides and returns the updated `session`), event `plan_first_changed` (sent to every window), `web/src/components/PlanFirstControls.tsx` (`PlanFirstBar` with `PlanApproveOverride`), `web/src/utils/plan-first.ts` (guarantee texts). Types duplicated in `web/src/types.ts`.
- **Depends on:**
  - **Agent handover** (cross-agent implementation handoff on **Approve plan**)
  - **Always push** (plan turns skip pull, commit and push)
  - **Antigravity CLI backend**
  - **Checkpoints / Undo turn**
  - **Claude Code CLI backend**
  - **Code review** (shares the `readOnly` turn mechanism)
  - **Codex CLI backend**
  - **Local-model agent loop**
  - **Turn file tracking**
  - **Turn outcomes & failed turns**
- **Used by:**
  - **Composer**
  - **Forecast**
  - **Plan service (ProjectPlan, daemon)** (drafting and job-list chats use the same read-only turns)
  - **Start screen (empty states)** (Plan and run enables Plan first)
- **Tests:** `daemon/test/plan-first.test.ts`, `daemon/test/plan-approve-handover.test.ts`, `web/test/plan-first.test.ts`.

### In-app dialogs (confirm / prompt)
- **What:** `confirmDialog` / `promptDialog` replace `window.confirm` / `window.prompt`, one at a time and above every other window. Never use the native ones: on Windows, Electron can leave every text box (the composer too) without keyboard input after a native dialog closes, and it has no `window.prompt`. On close, focus returns to where it was, else to the composer. As a safety net, `desktop/src/main.ts` also gives the page keyboard focus whenever the window gets focus.
- **Where:** `web/src/utils/app-dialog.ts` (queue), `web/src/components/AppDialogHost.tsx` (mounted in `main.tsx`).
- **Depends on:**
  - **Composer** (`#chat-composer` gets the focus back)
- **Used by:**
  - **Built-in engine** (load despite short memory)
  - **Chat sync** (remove passphrase)
  - **Chats, rename, delete, groups** (remove a group)
  - **Godot MCP** (path to the Godot executable)
  - **Job chains** (cancel chain)
  - **Message actions** (delete, retry)
  - **Plans tab** (Undo phase)
  - **Schedules** (delete schedule)
  - **Slash commands** (`/undo`)
- **Tests:** `web/test/app-dialog.test.ts` (also fails if a native dialog is used anywhere in `web/src`).

### Composer
- Auto-growing input (`composerRef` + `useLayoutEffect` in `App.tsx`), empty-chat starter button (`web/src/starter-prompts.ts` — injects the repo's project ruleset, by default the built-in new-project setup & quota-saving rules prompt, into the composer; see **Project rulesets**; keep in sync when new productivity/efficiency guidelines are added to `AGENTS.md`), live activity bar (`LiveActivityBar.tsx`), plan checklist above the box (`PlanPanel.tsx`; see **Live plan checklist**).
- **Slash commands:** the `/` menu and AgenticDeck's own commands run from the composer; see **Slash commands**.
- **`@` mentions:** the `@` picker; see **`@` mentions**.
- **Saved prompts:** reusable prompts in the `/` menu; see **Saved prompts**.
- **Voice input:** the mic button in the footer; see **Voice input**.
- **Approval mode dropdown:** compact dropdown (`ApprovalModePicker.tsx`, `#btn-approval-mode`, `web/src/utils/approval-mode.ts`) in the composer footer beside attach and mic, always visible including on phones, listing Ask / Auto-Edit / Auto-All with backend-accurate one-line descriptions (local & Claude interactive prompts, Antigravity read-only / accept-edits, Codex sandbox levels). Drop/paste and Enter/Shift+Enter hints live in tooltips (`title` on the textarea and attach button) rather than visible footer text. **Tests:** `web/test/approval-mode.test.ts`.
- **Sending…:** the Send button says so from the click until the daemon accepts the message (`sendingIds` in `App.tsx`), since the folder is first updated from GitHub.
- **Depends on:**
  - **Codex CLI backend**
  - **Live plan checklist** (`PlanPanel` above the box)
  - **Per-turn tokens & cost**
  - **Phone remote**
  - **Plan first** (switch in the footer, bar with "Approve plan" above the box)
  - **Project rulesets**
  - **Saved prompts** and **`@` mentions** (menus above the box)
  - **Slash commands**
  - **Turn file tracking** (busy-repo card, queued messages and warnings above / under the chat)
  - **Voice input** (`MicButton`, `insertDictatedText` in `App.tsx`)
- **Used by:**
  - **`@` mentions**
  - **Agent CLI updates** (queued messages wait while their agent updates)
  - **Hooks (local)** (trust banner)
  - **In-app dialogs** (focus returns to the box)
  - **Saved prompts**
  - **Slash commands**
  - **Start screen (empty states)** (Chat focus, Plan and run prefill, starter cards)
  - **Voice input**
- **Per-chat drafts:** each chat (and the "new chat" view of each workspace) keeps its own unsent text and attachments (`draftsByKey` / `attachmentsByKey` in `App.tsx`, helpers in `web/src/utils/composer-drafts.ts`). Text drafts are shared through the daemon, so the PC and the **Phone remote** see the same text: `DraftStore` (`daemon/src/runtime/draft-store.ts`, `SessionManager.drafts`, stored in `meta:composerDrafts`, max 500 drafts / 100k chars), `GET /api/drafts`, `PUT /api/drafts/:key` (`{ text, clientId }`, empty text clears), and a `draft_updated` WebSocket event sent to every client (`start-server.ts`). The web UI sends edited keys after 300 ms (`dirtyDraftKeysRef`), ignores its own echoes (`clientId`) and remote changes to keys it hasn't sent yet, and reloads drafts on (re)connect and focus (`syncDraftsFromServer`, `mergeServerDrafts`); on its first sync a browser uploads its old local-only drafts (`local_code.composerDraftsSynced`). `localStorage` (`local_code.composerDrafts`) stays as a local cache. Attachments are kept in memory only, per window. Deleting a chat drops its draft (also on the daemon). **Tests:** `web/test/composer-drafts.test.ts`, `daemon/test/drafts.test.ts`.

### Voice input (local speech-to-text, whisper.cpp)
- **What:** Mic button in the composer footer: click to start/stop, hold to talk, or Ctrl+Shift+M (⌘⇧M; also hold or toggle). Shows the recording time and a level meter. The recording (`MediaRecorder`) is decoded and converted in the browser to 16 kHz mono 16-bit WAV (Web Audio, no ffmpeg), sent to `POST /api/voice/transcribe`, and the text is inserted at the cursor (`insertDictation`), never sent by itself. Recordings under 0.3 s are dropped; 10 min safety stop. Settings → **Voice**: install the engine, download a model (size and speed shown), language (auto-detect by default, or fixed), "Translate speech to English", and where it runs (`voiceDevice`: auto / GPU / CPU).
- **Engine:** whisper.cpp `whisper-server` from `ggml-org/whisper.cpp` `bNNNN` releases (`vX.Y.Z` ones have no files) into `<data>/engines/whisper.cpp/<variant>`. Windows x64: `cuda` (~735 MB) or `cpu`; Windows arm64 and Linux: `cpu` only; macOS: none published, so the panel says it's unavailable. Started on the first transcription (model loads before it listens), restarted when the model or device changes, killed on daemon close and on process exit. `LOCAL_CODE_WHISPER_URL` points at an external whisper-server instead (used by tests).
- **Models:** multilingual GGML files from Hugging Face `ggerganov/whisper.cpp` (`WHISPER_MODEL_CATALOG`: tiny/base/small/medium quantized, large-v3-turbo q5/q8/full) in `<data>/models/whisper`. English-only `.en` files are never offered or listed.
- **GPU sharing:** `voiceDevice = 'auto'` runs whisper on CPU (`-ng`) while a built-in chat model is loaded on a GPU with under 12 GB; the chat model is never unloaded.
- **Phone remote:** plain HTTP is not a secure context, so browsers block the mic; the button is shown disabled with the reason (`micUnavailableReason`). Decision in `dev-docs/DECISIONS.md`.
- **Where:** `core/src/native/whisper.ts` (variants, asset picking, install, model catalog, `WHISPER_LANGUAGES`, `normalizeVoiceLanguage`, `parseWavHeader`, `WhisperServer`, `transcribeWithServer`), `daemon/src/runtime/voice-service.ts` (`VoiceService`, on `SessionManager.voice`), routes `/api/voice/*` in `app.ts` (`status`, `engine/install`, `engine/:variant`, `models/download`, `models/:id`, `jobs/:id/cancel`, `transcribe`), `voiceLanguage`/`voiceDevice` normalized in `database.ts getSettings`, UI `web/src/components/MicButton.tsx`, `VoicePanel.tsx` (Settings section in `SettingsModal.tsx`), `web/src/utils/wav.ts`, CSS `.mic-*` / `.voice-*`. Electron mic permission: **App shell** (`media-permissions.ts`).
- **Settings:** `voiceEngineVariant`, `voiceModel`, `voiceLanguage`, `voiceTranslate`, `voiceDevice`.
- **Depends on:**
  - **App shell** (microphone permission)
  - **Built-in engine** (shared installer helpers, GPU detection, loaded-model state)
  - **Composer**
  - GitHub releases of `ggml-org/whisper.cpp` and their asset names
  - Hugging Face
  - **Origin protection** (route is covered by it)
  - **Phone remote**
  - **Verified downloads**
- **Used by:**
  - **Composer**
  - **Phone remote** (mic disabled there)
  - **Settings dialog**
- **Tests:** `core/test/whisper.test.ts`, `web/test/wav.test.ts`, `daemon/test/voice.test.ts` (mock whisper-server), `daemon/test/voice-gpu.test.ts`, `desktop/test/media-permissions.test.ts`.

---

### Job chains (job prompts run sequentially or in parallel worktrees, each in a new chat)
- **What:** A chain is a workspace plus ordered jobs (title, prompt, `dependsOn` job IDs, agent, local / Claude / Antigravity model, effort, approval mode, MCP servers); defaults are copied from the source chat (`jobSettingsFrom`, same rules as the **New chat** button in `new-chat-from.ts`, except `approvalMode` defaults to `auto-edit`, or `auto-all` in a trusted folder that allows autonomous Auto-All). The daemon starts each job in a new chat named after its title and sends the prompt with a footer for the model only (`jobFooter`, through `startTurn(…, { modelNote })`; the stored message stays as typed): finish, commit/push per `AGENTS.md` (or commit on the temporary worktree branch without switching/pushing when running in parallel), skip the local build unless it's the last job, end with `JOB DONE` or `JOB BLOCKED: <reason>`. The next job starts only when the turn completed, the turn-end push didn't report `error`, and the reply's last line is `JOB DONE` (`parseJobMarker`). Otherwise the chain pauses with a reason: `blocked`, `error`, `stopped`, `step_limit`, `push_conflict`, `merge_conflict`, `verify_failed`, `usage_limit`, `missing_marker`, `ci_failed` (or `user` from the API). **Verification gate (`verifyCommand`, `maxVerifyRetries` 0..2, default off):** optional shell command run in the job's working directory (worktree or main checkout) after `JOB DONE` and before merging/advancing; pre-filled as an opt-in checkbox in **Run as chain** when the workspace has a configured check command (**Code diagnostics**). On failure, sends a bounded follow-up turn with output filtered via `filterShellOutput` (`verifyRetryPrompt`), capped at 2 retries (`MAX_VERIFY_RETRIES`); when exhausted, pauses with `verify_failed` (surfaced in `JobChainPanel`) without merging the worktree. `runVerifyCommand` runs through the workspace's sandbox (also when running in a worktree) and fails closed: if the sandbox is unavailable, the chain pauses with `error` and that reason without counting as `verify_failed` or triggering a retry turn. **Parallel execution (`allowParallel`, `maxParallel` 1..6, default 3):** when enabled, ready jobs whose `dependsOn` prerequisites are all `done`/`skipped` run concurrently (up to `maxParallel`) in temporary **Isolated worktree chats** (`agenticdeck-chain/<chain>-<job>` via `ChainHost.createJobWorktree`); when each finishes, `ChainHost.mergeJobWorktree` commits any dirty files in the worktree, merges the branch back into the main checkout (cleaning up the worktree and branch, and pushing if **Always push** is on). **Merge conflicts:** the merge is aborted (the main checkout stays clean, the git lock is released) and the worktree kept; the job goes back to `pending` and its own chat gets a new turn in the worktree with `conflictPrompt` (conflicting files, the main checkout's local branch: merge it in, keep both sides' intent, rerun affected tests, commit, don't push / switch branches / discard a side, end with the markers). After `JOB DONE` the merge is retried; `mergeJobWorktree(…, { conflictFiles })` first refuses an unfinished merge, unmerged files or conflict markers left in those files (`job-worktree-merge.ts`). At most `MAX_MERGE_ATTEMPTS` (2) automatic tries per job (`mergeAttempts`, stored with the job; the current conflict in `mergeConflict`), then the chain pauses with `merge_conflict`; `JOB BLOCKED` during a resolution also pauses with `merge_conflict`. Other running jobs continue, dependents wait until the merge succeeds. Pause, cancel, usage limits, agent fallback and restarts work as for any job turn: a continued resolution gets `conflictPrompt` again without using a try. Resume of a `merge_conflict` job resolves again with fresh tries (also for chains stored without `mergeConflict`); if the branch is already in the main checkout (`ChainHost.isJobBranchMerged`: merged by hand, or the branch is gone) the job becomes `done` without a turn, even when its worktree is gone. The chain UI shows "resolving merge conflict" meanwhile (`isResolvingConflict`, `jobStatusLabel`, pill title). Push conflicts are not resolved this way (if the merge already succeeded and removed the worktree before the push failed, `worktreePath` is cleared and `commitSha` kept so resuming never targets the deleted folder). When resuming a job whose worktree folder disappeared on disk, `startJob` recreates it from its branch (pruning stale git worktree records first) if unmerged commits remain or isolation is needed, or clears `worktreePath` (detaching folder-bound CLI session IDs) and continues in the main checkout. Worktrees are used only when the workspace has **Always push** on (otherwise nothing commits a job's changes): without it ready jobs run one at a time in the main checkout in dependency order, and a paused job pauses the chain. Dependencies come from the title notes (`parseJobBlocks`): ranges are expanded, "the previous job" is the one before, and a note that can't be read, or a missing note in a list that has notes, waits for all earlier jobs. If only one job is ready and the main checkout is free (or the folder is not a git repo), it runs directly in the main checkout. If one parallel job pauses while siblings are still running, the chain lets running siblings finish before pausing; clicking **Pause** (`POST /api/job-chains/:id/pause`) immediately aborts any running job turns (keeping their chats and worktrees intact) and pauses the chain with reason `user` so `resume` continues them in their own chats while keeping already-`done` siblings intact. Cyclic `dependsOn` graphs are rejected. Usage limit: a turn error matching `isQuotaError`, or a completed turn whose reply is only a limit notice (`isLimitReply`: the Claude CLI ends the turn normally with "You've hit your 5-hour limit · resets 1am (America/Sao_Paulo)" when the limit hits mid-turn). `resumeAt` from the text (`resetFromError`: `|<unix s>`, ISO date, or wall-clock "resets 1am (zone)"), else the usage windows (`usageResetAt`: Claude `meta:claudeUsage`, `agy usage`, windows past their reset seen as reset via `expireUsageWindows`), else in one hour (`USAGE_RETRY_MS`); with `autoResume` a timer resumes then. With `allowAgentFallback`, a usage limit records the exhausted backend until its reset time and automatically hands the paused job (in the same chat, clearing CLI session IDs so **Agent handover** replays context) and subsequent pending jobs to the next available non-exhausted agent. The user picks who may take over (`fallbackAgents`: up to 3, in priority order, each with an optional model; `parseFallbackAgents`; `FallbackAgentsPicker` under the toggle in the Run as chain dialog and the chain panel; default from `defaultFallbackAgents`: two other cloud CLIs, then the local model). Chains with no list use `fallbackOrder` (cloud CLIs before local model). Availability: `ChainHost.isBackendAvailable`, skipping agents whose usage windows are already full; the chain pauses with the earliest reset time only when no available agent remains. On start, chains stored as `missing_marker` whose reply was a limit notice become `usage_limit` (`reclassifyLimitPause`). A pending approval sets the chain to `waiting`. In sequential mode (`allowParallel: false`), one chain job runs at a time per workspace, and only once no other chat has a tracked turn in the folder. While a chain can't start its next job for that reason, `waitingForChat` is set (`setWaitingForChat`, not kept across restarts, cleared on pause/resume/cancel/done): `chainProgress` renders the chain pill as amber `waiting` (no spinning icon), `JobChainPanel` shows "Waiting for independent job in another chat to finish." (and labels the held back job, `heldBackJob`, `waiting for another chat` instead of a stale pre-resume error), the sidebar group shows **Starts when another chat finishes** in place of a job chat that doesn't exist yet, and a resumed child chat waiting for the folder shows a **Waiting** badge in the sidebar and a waiting banner above its composer (`waitingChainJobForSession`). Resume continues a paused job in its own chat (`continuePrompt`, syncing any agent/model changes the user made in that chat) unless `fresh` or `fromJobId` picks another job (earlier unfinished jobs become `skipped`; in parallel mode, `fromJobId` resets that job and its transitive dependents while keeping independent `done` jobs); starting a normal turn manually inside a paused or resumed-but-waiting (`pending` + `continueInChat`) job's chat also resumes that job and chain (`resumeJobForManualTurn`, attaching `jobFooter`) so the sidebar and chain state update while running and settle when the turn ends. On a restart, jobs that were running continue in their chats (or count as done/blocked if their stored replies say so, merging finished worktrees); shutting down never pauses a chain. When a chain ends or pauses, a summary note (each job, its chat, commit, status) is stored in the source chat as a `system` message: no turn, no model call (models skip `system` messages: `storedMessagesToLLM`, `withCliHistory`). The chat shows it as a static snapshot (`ChainNoteCard`: "snapshot at <time>", no live pill); when the live chain has moved on (`chainMovedOnSinceNote`: running/waiting again, or updated after the note) a muted line under it gives the current state. Deleting a chat notifies `JobChainRunner.onSessionDeleted`: if a `paused` chain has neither its source chat nor any child job chat left, it is automatically deleted (the same orphan cleanup also runs on daemon start). Chains can also be deleted directly via `DELETE /api/job-chains/:id` (`deleteChats: true` also deletes child job chats; `false` leaves them as independent chats). A sensitive-path circuit breaker pauses the chain (`sensitive_changes`) before merging or going on when a job changed CI workflows, hooks or `package.json` scripts (`runtime/chain-sensitive-paths.ts`; per-chain opt-out `allowSensitiveEdits`; tests `daemon/test/job-chain-safety.test.ts`). Chains need a trusted folder; jobs default to `auto-edit` unless the folder opted into autonomous Auto-All. A chain can carry a plan link (`planLink: { slug, phaseId, planTitle }`, set on create), shown as a `<plan> · P1` badge wherever the chain is listed. **Edit jobs** (`JobChainEdit.tsx`, `POST`/`PUT /api/job-chains/:id/job-edit`) changes the agent, model or effort of unstarted jobs; no new job starts (`editingJobs`) until Save, Cancel, closing the panel or a daemon restart.
- **Queued chains:** **Run as chain** offers **Start after other chains finish** (unfinished chains of the repo group, all ticked except those paused for good). Such a chain is `queued` with `startAfter` (chain ids; `POST /api/job-chains`, `PATCH` while queued, `[]` = **Start now**, circular waits rejected). `tick` releases it (`releaseQueued`) once those are done, cancelled or deleted (a paused one keeps it waiting) and `SessionManager.repoBusy` is false (no turn but chain jobs in the group, no waiting message ready to go). Deleting its source chat removes it; cancelling or deleting a chain it waits for warns that it will start.
- **Delivery (`deliveryMode`, default `branch`):** a finished `pr` chain pushes its commits and creates or updates a Pull Request into `prBaseBranch` (default: the repo's default branch) with the chain and audit summary; with `waitForCiChecks` (15 s polls, 30 min limit, 5 min for a first check) it is `done` only once checks pass, else paused `ci_failed` (Resume pushes and checks again). It never forces or pushes to the base, `main`, `master` or the default branch: from one of those it pushes `agenticdeck-pr/<chainId>`.
- **Where:** `core/src/index.ts` (exports `filterShellOutput`), `daemon/src/runtime/job-chains.ts` (`JobChainRunner`, `delete`, `onSessionDeleted`, `runVerifyCommand`, `verifyRetryPrompt`, `MAX_VERIFY_RETRIES`, `sanitizeVerifyCommand`, `clampVerifyRetries`, helpers), `daemon/src/runtime/job-worktree-merge.ts` (git steps of the worktree merge, shared with the tests), `SessionManager.chains`, `onTurnSettled` (fires after `finishAutoSync` or a local early exit, with the push result), `startTurn` `modelNote`, `runningTurns()` (adds chains), `stopAllTurns` (`chains.dispose()`), `endTracking` (`chains.schedule()`); table `job_chains` in `database.ts` (`saveJobChain`, `listJobChainRows`, `deleteJobChain`); routes `GET/POST /api/job-chains`, `GET/PATCH/DELETE /api/job-chains/:id`, `POST …/pause`, `POST …/resume` (`fromJobId`, `fresh`), `POST …/cancel`, `PUT …/pending-jobs`; WebSocket `job_chain_updated` and `job_chain_deleted` to every window (`start-server.ts`, with `note` when a summary was added); types copied in `web/src/types.ts`, `verify_failed` in `web/src/utils/job-chains.ts` and `web/src/utils/chat-nav.ts`, opt-in checkbox and panel status in `web/src/components/JobChainUi.tsx`, `daemon/src/runtime/job-chain-delivery.ts` (push, PR body, CI watch), `SessionManager.openChainPullRequest` / `getPrChecksStatus`, `web/src/components/ChainDelivery.tsx`. Pre-start forecast: `JobChainRunner.preview`, `SessionManager.previewChain`, route `POST /api/job-chains/preview`, `api.previewJobChain`, `web/src/components/ChainPreflightForecast.tsx`, `web/src/utils/chain-preflight.ts`. Plan link: `daemon/src/runtime/chain-plan-link.ts` (`ChainPlanLink`, `sanitizeChainPlanLink`, `planBadgeText`, `isPlanSlug`, the one slug rule, which refuses names Windows can't use; stored inside `chain_json`), `web/src/components/PlanBadge.tsx` (optional `onClick`; opens the plan when given the chain's `workspaceId`; not inside another `<button>`, so not clickable in the "Start after other chains" label), `web/src/utils/plan-badge.ts`. The job-list parser lives in `core/src/chains/job-blocks.ts` (no runtime imports, so the daemon can read job lists; also exports `MAX_GENERATED_PLAN_JOBS` (12), `JobListValidationError`, `JobListValidationErrorCode`, `JobListValidationResult`, and `validateGeneratedJobList` for strict hands-off plan validation); `web/src/utils/job-blocks.ts` re-exports it. Model matching lives in `core/src/chains/model-matching.ts` (re-exported by `web/src/utils/model-matching.ts` and `@local-code/core`), adding shared `AvailableChainModels` and `resolveJobProposalSettings`. `RunAsChainDialog` says which plan phase the chain will be linked to (chats that wrote a job list); `JobSettingsEditor` has `hideApproval` for the plan start forms.
- **UI:** `web/src/components/JobChainUi.tsx`. **Run as chain** (under a reply, see **Message actions**) parses the reply's job blocks (`parseJobBlocks` in `web/src/utils/job-blocks.ts`: a bold or heading title line with a number — `Job 2`, `2.`, `#2` — followed by a fenced code block; the title's `after Job N` / `after N` note becomes `after`, and optional `Model:` / `Effort:` notes or CLI flag lines like `` `claude --model … --effort …` `` — in the title or on a metadata line right before the fence — become `proposedModel` / `proposedEffort`) and opens `RunAsChainDialog`: tick/untick, reorder, edit title and prompt, per-job agent, model, effort and approval mode (defaults from the current chat via `jobDefaultsFrom`, then overridden by each job's proposed effort and model mapped to the running agent's equivalent tier via `resolveModelForBackend` in `web/src/utils/model-matching.ts` — e.g. a proposed Claude `Opus`/`Sonnet`/`Haiku` maps to the matching Google/Gemini tier and effort variant when running on Antigravity, and re-maps if the user switches a job's agent), auto-resume, allow-other-agents-on-quota (`allowAgentFallback`), warnings for the `ask` approval mode and for jobs placed before (or waiting for an unticked) job they wait for (`orderWarnings`). `RunAsChainDialog` also shows a live, debounced, read-only forecast (`ChainPreflightForecast`): the finish range, which job is likely to hit which plan limit and when, and what happens then (switch agent, wait for reset, or stop), or that there is too little data; it never blocks Start. `JobChainPanel` (from the sidebar pill or the note card) lists jobs with agent, status, reason, commit, jump-to-chat, Pause / Resume / Resume from here / restart in a new chat (`fresh`) / Cancel, the usage-limit reset time, and the auto-resume and agent-fallback toggles (`PATCH`). `DeleteJobChainDialog` (from the sidebar `.chain-delete-btn` trash icon) warns before deleting a chain, offering **Delete chain & chats**, **Delete chain only** (leaving child chats independent), or **Cancel**. Summary notes (`system` messages with turn id `note_<chainId>_…`, `noteChainId`) render as `ChainNoteCard` in the source chat. `App.tsx` keeps `jobChains` (loaded with the turn queue on (re)connect and focus, updated from `job_chain_updated` / `job_chain_deleted`, appending `note` to the open chat). Pure helpers in `web/src/utils/job-chains.ts` and `web/src/utils/model-matching.ts`. Editing pending jobs of a running chain (`PUT …/pending-jobs`) has no UI yet.
- **Depends on:**
  - **Activity board** (`fallbackPatch`)
  - **Agent handover** (`isQuotaError` copy)
  - **Always push** (turn-end `git_sync` result)
  - **Antigravity CLI backend** (turn events, `modelNote`)
  - **Audit log & audit bundles**
  - **Baseline safety, env hygiene & OS sandbox (core)** (`runVerifyCommand` via `wrapShellCommandForSandbox` and `cleanupSandboxCommand`)
  - **Chats, rename, delete, groups** (creates chats, stores the note)
  - **Claude Code CLI backend**
  - **Code diagnostics** (workspace `check_command` pre-fills the opt-in verification gate in **Run as chain**)
  - **Codex CLI backend** (jobs can run on it; `codexModel`; fallback order includes it)
  - **Continue in terminal**
  - **Forecast (planned work & finish times)** (pre-start chain forecast preview)
  - **GitHub sign-in & tools setup** (Pull Request delivery and CI checks)
  - **In-app dialogs** (cancel chain)
  - **Isolated worktree chats** (`createJobWorktree` / `mergeJobWorktree` / `isJobBranchMerged` / `removeJobWorktree` for parallel jobs)
  - **Local-model agent loop**
  - **Message actions** (`new-chat-from.ts` rules)
  - **Model pickers**
  - **Plan service (ProjectPlan, daemon)** (link from a job-list chat)
  - **Plans tab** (badge click)
  - **Quota run-out prediction** (pre-start chain limit preview)
  - **Turn file tracking** (waits for a free folder; queued chains wait for the repo group)
  - **Turn outcomes & failed turns**
  - **Usage meter** (reset times)
  - **Workspace Trust & security profile** (trust gate, default approval mode, workspace sandbox for verification commands via `getReadyWorkspaceSandbox`)
- **Used by:**
  - **Activity board** (needs attention, chain labels, rows, attention cards, Dashboard groups: plan badge)
  - **Agent CLI updates** (a running chain counts as busy)
  - **Audit log & audit bundles**
  - **Chat navigation & notifications** (chain done/paused alerts, `chainJobOfSession`)
  - **Chats, rename, delete, groups** (chain groups in the sidebar)
  - **Close warning** (running chains are listed)
  - **Code review** (auto-review when a chain finishes, with the job prompts as requirements; usage-limit helpers)
  - **Forecast (planned work & finish times)**
  - **Git panel → Change folder** (no job starts while the group's folder moves: `ChainHost.isRelocating`)
  - **Headless chain runner (`local_code run-chain`)**
  - **Media rig** (`git-check`, `job-chain` and `job-chain-wide` scenes)
  - **Message actions** (Run as chain)
  - **Phase review runners (auto checks & throwaway tester)** (`runVerifyCommand`, `VERIFY_TIMEOUT_MS`)
  - **Phone remote (pairing)** (push alert triggers on pause, `merge_conflict`, `verify_failed`)
  - **Plan service (ProjectPlan, daemon)** (`ProjectPlanReviewRunner` subscribes to linked chains reaching `done` / `paused` / `cancelled`, creates linked fix chains for review fix rounds and failed "Needs you" items, and cancels active fix chains on review cancellation)
  - **Plans tab**
  - **Quota run-out prediction** (warning cards: plan badge)
  - **Schedules** (chain runs, job validation, usage windows, agent picker, copy-a-chain list: plan badge)
  - **Start screen (empty states)** (lists running, paused and recently finished chains for the folder, chain lists: plan badge)
  - **Taskbar alert** (chain updates and `isRunningJobChat`)
  - **Turn file tracking** (waiting messages are held by `blockingChains`)
- **Tests:** `daemon/test/queued-chains.test.ts` (queued chains and repo-wide messages), `daemon/test/job-chains.test.ts` (merge-conflict resolution scenarios too), `daemon/test/job-chain-verify-gate.test.ts`, `daemon/test/sandbox-app-commands.test.ts`, `daemon/test/phase4-worktrees-processes.test.ts` (real `mergeJobWorktree` / `isJobBranchMerged`), `core/test/job-blocks-validation.test.ts`, `core/test/model-matching.test.ts`, `web/test/job-blocks.test.ts` (parser, model/effort notes), `web/test/model-matching.test.ts` (cross-provider tier & effort mapping), `web/test/job-chains.test.ts` (drafts, proposal resolution, warnings, progress pill, notes, sidebar grouping), `daemon/test/job-chain-pr-delivery.test.ts`, `web/test/chain-delivery.test.ts`. Also `daemon/test/chain-preflight.test.ts`, `web/test/chain-preflight.test.ts`. Also `daemon/test/chain-plan-link.test.ts`.
- **Contract:** the job block shape (including optional `Model:` / `Effort:` proposals) is also written in the "Several big jobs" rule (`AGENTS.md`, `web/src/starter-prompts.ts`): change the parser and both rule texts together.

### Plan file format (ProjectPlan, `docs/plans/<slug>.md`)
- **What:** Parser, validator and one-line status writer for plan files (title, phases, checks); see `docs/PLANS.md`. Named `ProjectPlan` in code, unrelated to the **Live plan checklist** (`Session.plan`).
- **Where:** `core/src/plans/` (`types.ts`; `parse.ts`: `parseProjectPlan`; `file.ts`: `readProjectPlanFile`, `applyProjectPlanPhaseStatus`, `setProjectPlanPhaseStatus`, `projectPlanDiff`, `ProjectPlanWriteError`; `review-types.ts`: browser-safe Phase 17 review, command approval, plan settings, Needs You, and next-phase gate types, re-exported from `views.ts` and `plans/index.ts`; `phase-review.ts`: `MAX_PHASE_REVIEW_ROUNDS`, `DEFAULT_NEEDS_YOU_THRESHOLD`, `DEFAULT_PLAN_MAX_JOBS` (40), `DEFAULT_PLAN_MAX_RUNNING_MINUTES` (240), `DEFAULT_PROJECT_PLAN_SETTINGS`, `isActivePhaseReviewStatus`, `hashPlanCommand`, `normalizeProjectPlanSettings`, `pickReviewerAgent`, `buildPhaseReviewPrompt`, `parsePhaseReviewReply`, `isPhaseReviewClean`, `isRepeatedPhaseFailure`, `evaluateNextPhaseGate`; `hands-off-types.ts`: browser-safe Phase 18 types (`ProjectPlanRun`, `ProjectPlanRunStatus`, `ProjectPlanRunStage`, `ProjectPlanRunStopReason`, `ProjectPlanRunAgent`, `ProjectPlanRunChainOptions`, `ProjectPlanUpdateProposal`, `PlanUpdateProposalStatus`, `PhaseReport`, `PhaseReportCommit`, `PhaseReportFileChange`, `PhaseReportCheck`, `PhaseReportTime`, `PhaseReportQuotaWindow`, `PhaseUndoResult`, `PhaseUndoConflict`), re-exported from `views.ts`, `plans/index.ts`, and `core/src/index.ts`; `plan-updates.ts`: pure `validatePlanUpdateProposal` rejecting edits to `done`, `skipped`, or `startedPhaseIds` phases), exported from `core/src/index.ts`. A plan with any `errors` must not start a phase (callers check this).
- **Depends on:**
  - **Code review** (`ReviewFinding`, `ReviewSeverity`, `parseReviewFindings`, `isBlockingFinding`, `isSameFinding`, `OVERBUILDING_PREFIX`, `capDiff`)
- **Used by:**
  - **Plan service (ProjectPlan, daemon)**
  - **Plans tab**
- **Tests:** `core/test/project-plan.test.ts`, `core/test/phase-review.test.ts`, `core/test/plan-updates.test.ts`.

### Plan service (ProjectPlan, daemon)
- **What:** Lists, reads, saves and updates `docs/plans/<slug>.md`, runs drafting/job-list chats, and derives each phase's state from the file, its chats and its chains (never stored). Drives Phase 17 automatic reviews (`ProjectPlanReviewRunner`) and Phase 18 hands-off execution (`ProjectPlanAutoRunner`), between-phases read-only plan update proposals (`ProjectPlanUpdateService`), zero-model-call phase reports (`buildPhaseReport`), revert-based Undo (`undoLatestFinishedPhase`), and push alert subscriptions (`plan_needs_you`, `plan_finished`). Design in `docs/PLANS.md`.
- **Read-only chats:** `SessionManager.launchTurn` asks `turnRules(sessionId)`: job-list chats are read-only on every turn, drafting chats until their plan is saved, whatever the **Plan first** switch says; **Approve plan** is refused there. The chat link is per computer (not synced), and "Continue in terminal" is not restricted, both as in **Plan first**.
- **Saving:** always under the folder's git lock, refused (409, `code: 'stale'`) when the file changed since `revision`; a phase's status only changes through Mark as done / Skip / Reopen, so saved text keeps the statuses of the current file. With **Always push** on, only that file is committed and pushed; the response's `git` (`committed`, `pushed`, `message`) says what happened. A plan that a running turn also changed is left for that turn's commit.
- **Paths:** slugs go through `isPlanSlug`; `docs`, `docs/plans` and the plan file must not be links; at most 512 KB.
- **Hands-off and Undo rules:** a resume adopts an active review or unfinished (also paused) chain; the running-time limit pauses the phase's chains. Undo and reports use only the commits recorded on chain jobs (`ChainJob.commits`, `project-plan-commits.ts`); Undo refuses when they are unknown.
- **Where:** `daemon/src/runtime/project-plans.ts` (`ProjectPlanService`, `SessionManager.projectPlans`, exposes `reviews`, `updates`, `autoRunner`, `start()`, `dispose()`, `subscribeNotifications`, `startHandsOff`, `stopHandsOff`, `requestUpdateProposal`, `acceptUpdateProposal`, `rejectUpdateProposal`, `getPhaseReport`, `undoPhase`, `getSettings`, `updateSettings`, `approveCommands`, `startReview`, `cancelReview`, `answerNeedsYou`, `listAttention`, `notifyPlanChanged`, enforces `nextPhaseGate` in `startJobList`; `ProjectPlanHost.listModelsForBackend` implemented by `SessionManager`), `project-plan-views.ts` (list, detail, job list; populates Phase 17 `review`, `unapprovedCommands`, `needsYou`, `settings`, `nextPhaseGate`, and Phase 18 `run`, `proposals`, `latestDonePhaseId`, per-phase `canUndo`), `project-plan-state.ts` (`derivePhaseState`, including `'reviewing'`), `project-plan-files.ts` (paths, writing, `commitPlan`), `project-plan-prompts.ts` (chat notes, `extractPlanBlock`, `NO_PLAN_CHANGES_SENTINEL`, `planUpdateProposalPrompt`, `planUpdateProposalNote`), `daemon/src/runtime/project-plan-auto-runner.ts` (`ProjectPlanAutoRunner`, restart-safe hands-off phase runner), `daemon/src/runtime/project-plan-updates.ts` (`ProjectPlanUpdateService`, read-only between-phases proposal turns & git-locked accept/reject), `daemon/src/runtime/project-plan-report.ts` (`buildPhaseReport`, zero-model-call phase report from DB, plan file, git and `run_samples`), `daemon/src/runtime/project-plan-undo.ts` (`undoLatestFinishedPhase`, detached-worktree preflight + `git revert --no-edit` commits), `daemon/src/runtime/project-plan-review-runner.ts` (`ProjectPlanReviewRunner`, `ProjectPlanReviewHost`, `ProjectPlanReviewRunnerOptions`; restart recovery in `start()`, shutdown abort & tester cleanup in `dispose()`, manual `approveCommands` / `startReview` / `cancelReview` / `createFixChainForNeedsYou`), `daemon/src/runtime/project-plan-reviewer.ts` (`collectPhaseDiff`, `selectPhaseReviewer`, `runPhaseReviewer`, `PHASE_REVIEWER_BACKENDS`, `PhaseReviewerHost`, `PhaseReviewerOutcome`), `daemon/src/runtime/project-plan-needs-you.ts` (`syncPhaseNeedsYou`, `answerNeedsYouItem`, `getNextPhaseGate`, `listPlanAttention`, including stopped hands-off runs and pending proposals), `core/src/plans/views.ts` (view, state and event types shared with the web; `PhaseReviewRound.reviewTurnId` in `core/src/plans/review-types.ts` persists the active reviewer turn ID for restart recovery). `SessionManager.stopAllTurns` disposes `projectPlans` and `start-server.ts` calls `sessions.projectPlans.start()` and forwards `sessions.projectPlans.subscribeNotifications` to `push.attach`. SQLite tables in `daemon/src/db/database.ts` (`ON DELETE CASCADE` on `workspace_id`): `project_plan_chats`, `project_plan_approved_commands`, `project_plan_settings`, `project_plan_reviews`, `project_plan_tester_runs`, `project_plan_needs_you`, `project_plan_runs` (`saveProjectPlanRun`, `getProjectPlanRun`, `getLatestProjectPlanRun`, `listProjectPlanRuns`), and `project_plan_proposals` (`saveProjectPlanProposal`, `getProjectPlanProposal`, `listProjectPlanProposals`). Routes `daemon/src/server/project-plan-routes.ts`: `GET /api/project-plans/attention`, `GET|POST /api/workspaces/:id/project-plans`, `POST …/draft`, `GET|PUT …/:slug`, `PUT …/:slug/settings` (accepts `maxJobs`, `maxRunningMinutes`, `proposePlanUpdates`), `POST …/:slug/hands-off/start`, `POST …/:slug/hands-off/stop`, `POST …/:slug/proposals`, `POST …/:slug/proposals/:proposalId/accept`, `POST …/:slug/proposals/:proposalId/reject`, `POST …/:slug/phases/:phaseId/status` (`action`: `done`, `skip`, `reopen`), `POST …/:slug/phases/:phaseId/jobs`, `GET …/:slug/phases/:phaseId/report`, `POST …/:slug/phases/:phaseId/undo`, `POST …/:slug/phases/:phaseId/review/approve-commands`, `POST …/:slug/phases/:phaseId/review/start`, `POST …/:slug/phases/:phaseId/review/cancel`, `POST …/:slug/needs-you/:itemId`, `GET /api/sessions/:id/project-plan` (`ProjectPlanChatView` with `planLink` and `diff`). A chain created from a job-list chat (`POST /api/job-chains`) gets that phase's `planLink` (`ProjectPlanService.chainLink`, unless the request has one). Event `project_plan_changed` (every window; `plan: null` when the file is gone). Files changed by hand or a pull are noticed when a turn in that folder ends or the list is refreshed.
- **Depends on:**
  - **Always push** (commits only the plan file)
  - **Code review** (`readOnly` turn, diff/impact/findings helpers; workspace `onChainDone` skips plan-linked chains)
  - **Dev processes & preview** (stops processes inside throwaway tester worktrees via `ProcessManager`)
  - **Forecast (planned work & finish times)** (`run_samples` for phase report time and quota deltas)
  - **Job chains** (plan link, chain states, job-list format)
  - **Model pickers** (`SessionManager.listModelsForBackend` via `listProviderModels` / `native.listModelInfos`)
  - **Phase review runners (auto checks & throwaway tester)** (`findUnapprovedAutoChecks`, `approvePlanAutoCommands`, `runPhaseAutoChecks`, `runPhaseTester`, `cleanupOrphanedPlanTesters`)
  - **Phone remote (pairing)** (plan push alert types `plan_needs_you` and `plan_finished`)
  - **Plan file format (ProjectPlan, `docs/plans/<slug>.md`)**
  - **Plan first** (read-only plan turns)
  - **Turn file tracking** (holds back a plan another running turn changed)
  - **Workspace Trust & security profile** (workspace trust, sandbox readiness via `getReadyWorkspaceSandbox`, safe fix-chain `approvalMode`)
- **Used by:**
  - **Activity board** (`GET /api/project-plans/attention` via `ProjectPlanService.listAttention`)
  - **Close warning** (`SessionManager.stopAllTurns` disposes active phase reviews and cleans up throwaway tester worktrees)
  - **Job chains** (link from a job-list chat)
  - **Message actions (copy / edit / retry / delete)**
  - **Phone remote (pairing)** (`start-server.ts` forwards `ProjectPlanService.subscribeNotifications` to `PushNotificationService`)
  - **Plans tab**
- **Tests:** `daemon/test/plan-flows.test.ts`, `daemon/test/project-plans.test.ts`, `daemon/test/project-plan-db.test.ts`, `daemon/test/project-plan-reviewer.test.ts`, `daemon/test/project-plan-needs-you.test.ts`, `daemon/test/project-plan-review-pipeline.test.ts`, `daemon/test/project-plan-auto-runner.test.ts`, `daemon/test/project-plan-updates.test.ts`, `daemon/test/project-plan-hands-off-routes.test.ts`, `daemon/test/project-plan-report.test.ts`, `daemon/test/project-plan-undo.test.ts`, `daemon/test/project-plan-commits.test.ts`.

### Phase review runners (auto checks & throwaway tester)
- **What:** Standalone daemon runtime modules for Phase 17a (running hash-approved `auto` checks with workspace trust, permission rules, baseline safety, fail-closed sandbox, env hygiene, timeout, cancel, bounded output, and restart-safe skipping) and Phase 17c (optional detached-HEAD throwaway-worktree tester with a dedicated temp `LOCAL_CODE_HOME`, startup orphan recovery, and guaranteed cleanup of worktrees, temp data, and started processes).
- **Where:** `daemon/src/runtime/project-plan-auto-checks.ts` (`hashPlanCommand` re-exported from `@local-code/core`, `findUnapprovedAutoChecks`, `approvePlanAutoCommands`, `runPhaseAutoChecks`, `UntrustedWorkspaceError`, `UnapprovedPlanCommandsError`), `daemon/src/runtime/project-plan-tester.ts` (`runPhaseTester`, `cleanupOrphanedPlanTesters`, `DEFAULT_PLAN_TESTER_TIMEOUT_MS`).
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)** (`SandboxUnavailableError`, `envHygiene: true`, `cleanupScopesForPath`)
  - **Dev processes & preview** (host stops processes inside the tester worktree via `ProcessManager`)
  - **Isolated worktree chats** (detached-HEAD `git worktree add/remove/prune`)
  - **Job chains** (`runVerifyCommand`, `VERIFY_TIMEOUT_MS`)
  - **Permission rules (per-folder allow / deny)** (`evaluatePermission`, `getPermissionRules`)
  - **Workspace Trust & security profile** (`workspace.trusted`, `workspace.baselineSafetyEnabled`, `getReadyWorkspaceSandbox`)
- **Used by:**
  - **Plan service (ProjectPlan, daemon)** (`ProjectPlanReviewRunner` drives approved auto checks, optional throwaway tester, and startup/shutdown orphan cleanup)
- **Tests:** `daemon/test/project-plan-auto-checks.test.ts`, `daemon/test/project-plan-tester.test.ts`.

### Plans tab
- **What:** Fourth tab of the Activity window: plans of every folder with phases, checks, derived state, chains, chats, parse errors, file view, Mark as done / Skip / Reopen, and Phase 17 automatic review UI (`auto` command approvals, reviewer badge, results, tester toggle, "Needs you" list, next-phase gate). Includes Phase 18 hands-off UI: status/controls bar (`Run hands-off`, `Stop hands-off`, `Resume hands-off`, limits, `proposePlanUpdates` toggle), `Continue` mode badge, between-phases plan update proposals (`DiffViewer` + `Accept & apply` / `Reject`), phase report modal, and revert-based `Undo phase` button guarded by `confirmDialog`.
- **UI:** `#tab-plans`; clicking a `<plan> · P1` badge opens the plan at that phase. Updates live from `project_plan_changed`.
- **Where:** `web/src/components/PlansPanel.tsx` (list), `PlanView.tsx`, `PlanPhaseCard.tsx`, `PlanStartForms.tsx` (`NewPlanForm`, `StartPhaseForm`), `PlanReviewSection.tsx`, `PlanNeedsYouList.tsx`, `PlanAttentionCard.tsx`, `PlanHandsOffBar.tsx`, `PlanRefreshButton.tsx` (says "Updated" or "Already up to date" with the time), `PlanUpdateProposalCard.tsx`, `PlanPhaseReportModal.tsx`, `web/src/styles/plans.css`, `web/src/utils/plan-nav.ts` (selected plan, open request, change signal), `project-plan-api.ts`, `project-plans.ts` (view logic, `phaseStart`, `PHASE_STATES` and `phaseActions` handle `'reviewing'`), `App.tsx` `handleReviewJobs`.
- **Depends on:**
  - **Activity board** (window and tabs)
  - **Git panel** (git status route, for the uncommitted warning)
  - **In-app dialogs (confirm / prompt)** (Undo phase confirmation)
  - **Job chains** (live chain states, chain dialog, plan badge)
  - **Message actions** (job-block parser for Review jobs)
  - **Plan file format (ProjectPlan, `docs/plans/<slug>.md`)**
  - **Plan service (ProjectPlan, daemon)**
- **Used by:**
  - **Activity board** (attention summaries, `PlanAttentionCard`)
  - **Job chains** (plan badge click)
  - **Message actions** (Saved as plan opens the plan)
- **Tests:** `web/test/project-plans.test.ts`, `web/test/plan-review-ui.test.ts`, `web/test/plan-hands-off-ui.test.ts`.

### Headless chain runner (`local_code run-chain`)
- **What:** Runs a JSON-described job chain in CI or a container without Electron, on a temporary data folder, then exports the audit bundle and exits with a fixed code. Spec, flags and exit codes: `docs/HEADLESS_RUNNER.md`.
- **Where:** `cli/src/headless-runner.ts`, `cli/src/headless-spec.ts`, `cli/src/index.ts`, `docker/Dockerfile.runner`.
- **Depends on:**
  - **Audit log & audit bundles**
  - **Job chains**
  - **Workspace Trust & security profile**
- **Used by:** none
- **Tests:** `cli/test/headless-runner.test.ts`.

### Schedules (prompts or job chains that start by themselves)
- **What:** A schedule is a workspace + one prompt (new chat) or a job list (job chain) + a rule (once, daily, weekdays, every N hours, local time) + agent, model, effort and approval mode. Checked every minute, only while the daemon runs (closing the desktop window quits it; no tray). A missed run (>5 min late at start or after sleep) is skipped unless **catch up** is on, then it runs once. A scheduled (not **Run now**) run is skipped when every usage group of the agent is ≥95%. A prompt run waits while its folder has a running turn; a run is skipped while the previous one is still going. Runs need a trusted folder, and `auto-all` needs its opt-in; new ones default to `auto-edit` otherwise.
- **Where:** `daemon/src/runtime/schedules.ts` (`ScheduleRunner`, `nextRunAfter`), `SessionManager.schedules`, table `schedules` (one JSON document per row, `schedule_json`), routes `/api/schedules*` in `daemon/src/server/app.ts`, `schedule_updated` WebSocket event from `start-server.ts`.
- **UI:** Activity → **Schedules** (`web/src/components/ActivityModal.tsx`, `web/src/components/SchedulesPanel.tsx`, `web/src/utils/schedules.ts`): enable, run now, edit, delete, next and last run; saved prompts and earlier chains can be copied in. A banner (and a system notification when the window isn't focused) when a run ends.
- **Depends on:**
  - **Codex CLI backend** (`codexExec`)
  - **Continue in terminal**
  - **In-app dialogs** (delete schedule)
  - **Job chains** (chain runs, `buildJob` validation, usage windows, `JobSettingsEditor`, plan badge)
  - **Local-model agent loop** and the CLI backends (turns, `onTurnSettled`)
  - **Saved prompts**
  - **Turn file tracking** (busy folder)
  - **Turn outcomes & failed turns**
  - **Usage meter** (usage windows)
  - **Workspace Trust & security profile** (trust gate, default approval mode, workspace sandbox for verification commands via `getReadyWorkspaceSandbox`)
- **Used by:**
  - **Activity board** (Schedules tab)
  - **Forecast (planned work & finish times)**
  - **Quota run-out prediction**
  - **Start screen (empty states)** (Schedule action opens the Schedules tab)
- **Tests:** `daemon/test/schedules.test.ts`, `web/test/schedules.test.ts`.

### Forecast (planned work & finish times)
- **What:** the data behind the planned-work dashboard, with **no model calls**. Every finished turn (a chain job is a turn) is stored as a *run sample*: backend, model, thinking mode, start / end, approval wait, outcome and, per plan window, used % before / after with `resetsAt`. A quota delta is marked unusable (`missing`, `stale`, `reset`, `overlap` with another run or `/btw` on the same agent) while the duration stays. `GET /api/forecast` returns the planned work (running turns, chain jobs, queued messages, schedule runs of the next 24 h) with a finish range (median and P80), confidence, blocked items (approval, manual pause, chat in a terminal, or waiting on those), lanes (one per folder) and per-agent load. A running plan turn (**Plan first**) has its own lane labelled `<folder> · plan`.
- **Where:** `daemon/src/runtime/run-samples.ts` (`RunSampleRecorder`, hooked into `SessionManager.startRun` / `endRun` / `settled`; `quotaDeltas`; `runSamplesFromChains`), table `run_samples` in `database.ts` (capped at `MAX_RUN_SAMPLES`; backfilled once from `done` chain jobs, meta `runSamplesBackfilled`), `forecast-estimate.ts` (pure median / P80: backend+model+effort → backend+model → backend → built-in default, `MIN_SAMPLES` per level; a running turn always has time left), `forecast-plan.ts` (pure scheduler), `forecast.ts` (`buildForecast`, `scheduleTimes`), `SessionManager.forecast(preview?)` (async), `SessionManager.previewChain()`, route in `server/app.ts`, `POST /api/job-chains/preview`, `api.getForecast()`, `api.previewJobChain()`. Types `Forecast*` are duplicated in core and web. `UsageWindow.usedPercentExact` carries the unrounded percentage (the meter still shows `usedPercent`). Shown by the **Activity board** tabs.
- **Rules mirrored (change them together with their source):** one turn at a time per folder, queued messages before chains before schedules (`drainQueue`, `JobChainRunner.tick`); messages waiting for the repo and queued chains (`startAfter`) wait as under **Job chains** and **Turn file tracking**; sequential chains run in list order, parallel ones by `dependsOn` up to `maxParallel`, in worktrees only with **Always push**; a paused chain resumes at `resumeAt` only with auto-resume; a schedule run is skipped while its previous one is unfinished; the built-in engine takes one turn at a time (`--parallel 1`).
- **Depends on:**
  - **Activity board** (approval state)
  - **Always push**
  - **Antigravity CLI backend**
  - **Built-in engine** (one turn at a time)
  - **Claude Code CLI backend**
  - **Codex CLI backend** (turn events)
  - **Continue in terminal** (`blockedReason`)
  - **Isolated worktree chats** (parallel jobs)
  - **Job chains** (chain state and pause rules, job history)
  - **Local model runner: built-in engine, LM Studio or OpenAI-compatible endpoint**
  - **Local-model agent loop**
  - **Plan first**
  - **Quota run-out prediction**
  - **Schedules** (`nextRunAfter`, missed runs)
  - **Slash commands** (`/btw` spoils a quota delta)
  - **Turn file tracking** (folder rule, turn queue, `queuedBatch`)
  - **Turn outcomes & failed turns** (outcome)
  - **Usage meter** (plan windows: `meta:claudeUsage`, `agy usage`, Codex session files)
- **Used by:**
  - **Activity board** (both tabs)
  - **Job chains** (pre-start forecast preview in RunAsChainDialog)
  - **Media rig (landing page screenshots and videos)** (`forecast` scene)
  - **Plan service (ProjectPlan, daemon)** (`project-plan-report.ts` reads `run_samples` for phase time and quota summaries)
  - **Quota run-out prediction**
- **Tests:** `daemon/test/forecast.test.ts`, `core/test/codex-runner.test.ts` (window fields). `vitest.config.ts` sets `LOCAL_CODE_SKIP_USAGE_PROBE` so tests never read real Antigravity / Codex usage. Also `daemon/test/chain-preflight.test.ts`.

### Quota run-out prediction
- **What:** part of `GET /api/forecast` (`quota`), **no model calls**: whether the planned work runs out of plan quota. Each run adds the median / P80 percentage points its agent **and model** used in past runs (usable quota deltas only, completed runs) to every plan window that model moves, spread over its working time, so parallel jobs on one agent add up and a running turn is charged only what it has left. At `resetsAt` a window returns to 0%; the next reset is unknown, so a new window is assumed to start at the next use (length read from its label, flagged `assumedReset`). Under 5 usable samples (`MIN_QUOTA_SAMPLES`) a window shows only % used and "learning (n/5)". Risk per window: **likely** (median costs reach 100%), **tight** (P80 ≥ 80%), **safe**, or not enough data. Usage older than 15 min is flagged and lowers confidence; use outside AgenticDeck can change the result.
  - At a limit it does what the daemon does: a chain job with agent fallback moves to the next available agent (the job's remaining share, in the same folder) and later jobs skip the exhausted one; else the chain waits for the reset (auto-resume) or the work is blocked (`limit`); a lone turn or queued message is blocked; a scheduled run is skipped when the usage is nearly full. Finish times in the forecast include these waits and moves (`movedFrom` on an item).
  - **UI:** striped projected segment (fainter up to P80) and a line under each bar on the Dashboard's quota cards, one sentence per limit ("Claude 5-hour limit likely during Job 3 (~12:10); moves to Antigravity."), **Quota warnings** cards on the Activity tab with the adjusted finish time and **Enable fallback** / **Enable auto-resume**, and a note on the Quota outlook card.
- **Where:** `daemon/src/runtime/forecast-quota.ts` (pure: `estimateQuotaCosts`, `QuotaClock`), `forecast-plan.ts` (the walk and the limit behaviour), `forecast.ts` (`quotaOf`: ranges, risk, confidence), `SessionManager.forecast()` (usage from `meta:claudeUsage`, Codex session files and `peekAntigravityUsage`, never running `agy usage`; fallback availability cached 60 s), `JobChainRunner.exhaustedBackends`; web `utils/quota-forecast.ts`, `components/QuotaWarnings.tsx`, `DashboardPanel.tsx`, `ActivityBoard.tsx`. Types `ForecastQuota*` / `ForecastLimit*` / `ForecastRisk` are duplicated in core and web. Pre-start forecast in `RunAsChainDialog`: `web/src/utils/chain-preflight.ts`, `web/src/components/ChainPreflightForecast.tsx`.
- **Rules mirrored (reused, not copied):** `fallbackCandidates`, `earliestReset`, `usageResetAt` (**Job chains**), `usageNearlyFull` (**Schedules**), `expireUsageWindows` (**Usage meter**).
- **Depends on:**
  - **Activity board** (both tabs, chain actions)
  - **Forecast (planned work & finish times)** (scheduler, run samples)
  - **Job chains** (fallback selection, usage-limit pause, auto-resume, `allowAgentFallback`, `fallbackAgents`, plan badge)
  - **Schedules** (nearly-full skip, chain runs auto-resume)
  - **Usage meter** (plan windows)
- **Used by:**
  - **Activity board**
  - **Forecast (planned work & finish times)** (finish times, `limit` blocked items)
  - **Job chains** (pre-start limit preview in RunAsChainDialog)
  - **Media rig (landing page screenshots and videos)** (`forecast` scene)
- **Tests:** `daemon/test/forecast-quota.test.ts`, `web/test/quota-forecast.test.ts`. Also `daemon/test/chain-preflight.test.ts`, `web/test/chain-preflight.test.ts`.

## Git & GitHub

### Code review (read-only review of a branch, PR or turn)
- **What:** **Code review** on a turn's checkpoint strip, **Review branch** (Git tab) and **Review** on a PR open a dialog to pick agent and model, then start a **read-only** turn in a new chat ("Review: …") with the diff and the project's `AGENTS.md`/`CLAUDE.md` rules. The diff and instructions are a model note (not stored in the visible message); Antigravity gets the diff as an attached file (its prompt is a command-line argument). **Requirements:** the reviewer also gets what was asked for, and reports missing, incomplete or wrongly implemented requirements next to bugs: the user's message of the turn (turn review), the prompts of the chain's `done` jobs (chain auto-review, `chainRequirements`: long prompts are cut evenly so every job stays in), or the dialog's optional **What was asked for** text (branch and PR). An agent's reply or summary is never passed. Capped by `requirementsLimit` (20,000 characters; 6,000 for local models and Antigravity). PR auto-reviews have no requirements. Branch = merge-base with the default branch (`origin/<base>` first), uncommitted files included for the checked-out branch; PR = `gh pr diff`; turn = checkpoint against the working tree. Findings come back as one JSON block (`file`, `line`, `severity`, `summary`; bad JSON is reported, never guessed; when the last findings block is broken or cut off, an earlier block is not used instead; `invalid` counts dropped entries and unknown severities) and show above the composer: click → that file's diff at the line; **Post to PR** (PR or branch with an open PR) sends one `COMMENT` review via `gh api` (inline on lines of the PR diff, the rest in the body); **Fix these** starts a normal turn in the reviewed chat (turn / worktree reviews) or the review chat. Per workspace, optional **auto-review** when AgenticDeck creates a PR (Git panel or `github_pr` tool) or a job chain finishes (reviews the branch). **Impact:** the reviewer also gets the unchanged files that import the changed ones (`reviewImpact`, from the reviewed checkout; at most 40 files and 4,000 characters, 1,500 for local models and Antigravity, always inline), checks whether they break, and may report findings in unchanged files the change breaks (**Post to PR** puts those in the body). No graph or no importers = no list. **Over-building** (duplicate helpers, unrequested options or abstractions, needless dependencies) is reported as minor or nit; a summary starting with `Over-building:` is lowered to minor when read, so it never keeps a fix loop going. Out of scope: a GitHub App / cloud bot, other people's repos you didn't open.
- **Fix and re-review** (opt-in checkbox in the dialog, off by default, never used by auto-review): review → fix turn with the critical and major findings → new review in a fresh read-only chat, at most `MAX_REVIEW_ROUNDS` (3) reviews and so 2 fixes. Ends as `clean` (the only pass: no critical or major finding left), `max_rounds`, `repeated` (every blocking finding was already reported: same file and mostly the same words, `isSameFinding`), `no_changes` (the fix left the diff as it was, so no review is spent), `invalid_findings` (unreadable block, or any `invalid` entry), `usage_limit`, `error` (also a failed turn-end push, the step limit, or another branch checked out), `stopped` (loop Stop, or the turn's own Stop) or `interrupted`. The findings of the last readable review stay as `unresolved`. Fixes are normal turns: in the reviewed chat (turn and worktree reviews, with its agent and approval mode), else in one new "Fix review: …" chat with the review agent and the approval mode picked in the dialog. The reviewed branch must be checked out (and be the work branch with **Always push**); a PR loop needs the PR's latest commit locally and reviews the local branch against the PR's base, since fixes may not be pushed. One loop per folder; **Fix these** is refused while it runs. A daemon restart doesn't continue a loop: it is stored as ended (`interrupted`) with its last findings.
- **Writes are denied in every mode** (`startTurn(…, { readOnly: true })`): local loop offers only `read` tools, no MCP, no hooks; Claude Code disallows the write tools, loads no MCP server and denies every prompt; Codex runs `-s read-only` with MCP servers off; Antigravity runs `--mode plan --sandbox` without skipping permissions (the weakest guarantee: it is `agy`'s own). A review turn does no pull, commit or push, takes no part in **Turn file tracking** and creates no checkpoint. Refusals say "read-only turn", since **Plan first** and **Godot visual check** use the same mechanism.
- **Where:** `core/src/review/types.ts` (browser-safe `ReviewFinding` and `ReviewSeverity`, re-exported from `code-review.ts`), `core/src/review/code-review.ts` (diffs, prompt, parsing, PR payload, `gh`), `core/src/review/review-impact.ts` (`reviewImpact`, `changedFiles`, `impactLimit`), `daemon/src/runtime/code-review-service.ts` (start, result, post, fix, auto-review; `onChainDone` skips workspace auto-review when `chain.planLink` is set so plan phases are reviewed once by `ProjectPlanReviewRunner`), routes `POST /api/workspaces/:id/reviews`, `GET /api/sessions/:id/review`, `POST …/review/post|fix`, `GET/PUT /api/workspaces/:id/auto-review`, event `review_started`, `web/src/components/CodeReviewUi.tsx`, `web/src/utils/review.ts`. Stored in meta keys `review:<sessionId>` and `autoReview:<workspaceId>`. Types duplicated in `web/src/types.ts`. `ReviewLoop` types, `parseReviewFindings`, `isBlockingFinding` and `isSameFinding` in `core/src/review/code-review.ts`; the loop (`startLoop`, `drive`, `stopLoop`, `loopOf`, `endInterruptedLoops`) in `daemon/src/runtime/code-review-service.ts`; routes `GET /api/sessions/:id/review-loop` and `POST /api/review-loops/:id/stop`; event `review_loop_updated` (every window); `ReviewLoopPanel` in `web/src/components/CodeReviewUi.tsx` (round, Stop, result and unresolved findings, in the review chats and the chat with the fixes) and `reviewLoopText` in `web/src/utils/review.ts`. Stored in the meta key `reviewLoop:<loopId>` (`LocalCodeDatabase.listMeta`), deleted with the last of its review chats. Review and fix chats are created by `createAgentChat` in `daemon/src/runtime/agent-chat.ts` (shared with the plan service).
- **Depends on:**
  - **Always push** (a loop checks the work branch and ends when a fix's push fails)
  - **Antigravity CLI backend**
  - **Change review**
  - **Checkpoints / Undo turn** (a turn review's diff, and the turn whose message holds the requirements)
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Continue in terminal**
  - **Git panel**
  - **GitHub sign-in & tools setup**
  - **Import graph** (files that import the changed ones)
  - **Job chains** (chain-finished trigger, job prompts as requirements, `isQuotaError`, `isLimitReply`, `resetFromError`)
  - **Local-model agent loop**
  - **Model pickers**
  - **Permission rules**
  - **Turn outcomes & failed turns**
- **Used by:**
  - **Godot visual check** (`readOnly` turn)
  - **Plan file format (ProjectPlan, `docs/plans/<slug>.md`)** (phase-review finding schema, `parseReviewFindings`, `isBlockingFinding`, `isSameFinding`, `OVERBUILDING_PREFIX`, `capDiff`)
  - **Plan first**
  - **Plan service (ProjectPlan, daemon)** (read-only phase reviewer turns, diff/impact/finding helpers)
- **Tests:** `core/test/code-review.test.ts`, `daemon/test/code-review.test.ts`.

### Checkpoints / Undo turn
- Shadow commits under `refs/local-code/checkpoints/...` per turn; "Undo turn" restores; `/undo` restores the newest one (**Slash commands**). `core/src/git/checkpoint-manager.ts`. **Tests:** `core/test/tools-and-checkpoints.test.ts`.
- **Used by:**
  - **Change review**
  - **Code review** (a turn review diffs from its checkpoint and finds the user's message through its turn; review turns create none)
  - **Codex CLI backend**
  - **Git panel → Change folder** (refs live in `.git`, so they move with the folder)
  - **Plan first**
  - **Slash commands**
  - **Turn file tracking** (`checkpoint_created` → the turn's `git diff` base)

### Change review (per-hunk Accept / Reject)
- **What:** "Review changes" next to "Undo turn" opens a list of every file changed since that turn's checkpoint (new, deleted, modified; includes later edits) with per-hunk Accept / Reject and per-file Accept / Reject file. Reject puts that part back from the checkpoint (new file → deleted; deleted/binary file → restored whole); a hunk that changed since the list loaded is refused (409), never guessed. Accept only hides the hunk (saved in the browser's `localStorage` per checkpoint). Rejecting is blocked while the chat's turn runs. With **Always push** on, each reject is committed and pushed as a new commit (`Reject … from review`, `git_sync` event), never rewriting history; worktree chats push their own branch. While other chats run in the same folder (**Turn file tracking**), only the rejected file is committed, and not even that when a running chat changed it too (`git_sync` status `skipped`, `heldBack`); that chat's turn-end commit picks it up.
- **Where:** `core/src/git/change-review.ts` (`getChangeReview`, `rejectChange`, `revertHunkInText`), `SessionManager.rejectReviewChange` (git lock + auto-push), `GET /api/sessions/:id/checkpoints/:cpId/review`, `POST …/review/reject`, `web/src/components/ChangeReviewModal.tsx`, `ChatMessage.tsx` (button). Review types are duplicated in `web/src/types.ts`.
- **Layout:** the modal never goes past the window (`.modal-card.wide.change-review` in `web/src/styles/index.css`: up to 1100 px wide, 16 px margins, height capped to the viewport); the header stays fixed while the file list scrolls inside, file and hunk headers wrap so their Accept / Reject buttons stay visible, and long diff lines scroll sideways inside each diff box. Under 760 px it fills the screen.
- **Depends on:** Not done yet: "review before apply" for the local loop in `ask` mode.
  - **Always push**
  - **Checkpoints / Undo turn**
  - **Turn file tracking** (scoped reject commits)
- **Tests:** `core/test/change-review.test.ts`, `daemon/test/auto-push.test.ts` (reject + push).
- **Used by:**
  - **Code review** (shares `snapshotWorkingTree` for its diffs)
  - **Media rig** (`review` scene)

### Isolated worktree chats
- Chat on its own branch in a git worktree (`NewWorktreeChatModal`, `isolatedWorktree` in `POST /api/sessions`). After `git worktree add`, `GitService.createWorktree` runs `copyWorktreeLocalFiles` (`core/src/git/worktree-setup.ts`) to copy missing root-level `.env` / `.env.local` and safe `.worktreeinclude` matches from the main checkout without overwriting existing files or running scripts. `SessionManager.runWorktreeSetupForWorkspace` runs trusted `.localcode/worktree.json` commands through the workspace's sandbox (`wrapShellCommandForSandbox`) and returns `skippedReason: 'sandbox_unavailable'` without starting commands when the sandbox is unavailable. `WorktreeSetupPanel.tsx` (in `ChatSettingsModal.tsx`) displays `.localcode/worktree.json` commands, timeout, and **Review & Trust** / **Revoke Trust** controls (commands never run until trusted). Started from the top-bar button beside the branch pill (`#btn-new-worktree-chat`, `App.tsx`), shown only when the folder is a git repo (**Git panel**'s status). Chain job worktrees: `SessionManager.createJobWorktree` / `mergeJobWorktree` (git steps in `daemon/src/runtime/job-worktree-merge.ts`: on a conflict it aborts and returns the conflicting files and target branch; with `conflictFiles` it refuses unfinished resolutions) / `isJobBranchMerged` / `removeJobWorktree`. **Tests:** `daemon/test/phase4-worktrees-processes.test.ts`, `daemon/test/sandbox-app-commands.test.ts`, `core/test/worktree-setup.test.ts`.
- **Used by:**
  - **`@` mentions** (picker and resolution use the chat's worktree folder)
  - **Continue in terminal**
  - **Forecast (planned work & finish times)**
  - **Git panel → Change folder** (rewrites worktree paths inside the moved folder, runs `git worktree repair`)
  - **Job chains** (parallel jobs run in temporary `agenticdeck-chain/` worktrees and merge back automatically; the job's chat resolves merge conflicts in its worktree)
  - **Media rig** (`job-chain` scene)
  - **Phase review runners (auto checks & throwaway tester)** (detached-HEAD throwaway tester worktrees under `<LOCAL_CODE_HOME>/worktrees/plan-tester-<id>`)
  - **Turn file tracking** (each worktree is its own folder, so its turns never hold back or get held back by the main checkout; the busy card's **Open as worktree chat** creates one with the unsent text)
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)** (`runWorktreeSetup` via `wrapShellCommandForSandbox` and `cleanupSandboxCommand`)
  - **Code diagnostics** (server cleanup)
  - **Git panel** (repo status for the top-bar button)
  - **Per-chat settings** (mounts `WorktreeSetupPanel`)
  - **Search by meaning** (drops a removed worktree's index)
  - **Workspace Trust & security profile** (`SessionManager.runWorktreeSetupForWorkspace` checks `workspaceRuntimeSafety` and `assertSandboxReady`)

### Always push (auto commit & push on a work branch)
- **What:** Per-workspace toggle. Before a turn: fetch, switch to the work branch and bring in newer GitHub commits (unpushed local commits are rebased on top). If it can't update or can't reach GitHub, a banner says so and the turn still runs. The setting is stored per computer, so it must be turned on in each one. After a turn: commit and push; never to `main`; when no other turn runs in the same folder it commits everything, as before, otherwise only this turn's own files (**Turn file tracking**): files another running turn also changed are held back (`git_sync.heldBack`) for the last of those turns, files changed outside any tracked turn are left for a later turn (`git_sync.leftUncommitted`), and a rejected push is not rebased while others still edit (it waits for the next turn); rebase-retry on rejection; stop on conflicts. A turn that ended with an error, abort or step limit is **not** pushed (`git_sync` status `skipped`); its changes stay uncommitted until the next completed turn (`SessionManager.unfinishedTurns`). Files that differ only in line endings (Windows CRLF) are not an error, and the rules block is written with the file's own line endings.
- **Time limits:** `runGit` and the chat-sync git runner stop a fetch after 2 minutes and a push after 5 (`gitNetworkTimeoutMs`). Every new turn waits for the folder's git lock, so one stalled command would otherwise block that folder's chats for good.
- **Where:** `core/src/git/auto-sync.ts` (`prepareWorkBranch`, `commitAndPushAll` with `paths` / `rebaseOnReject`, `writeBranchWorkflowRules`), `SessionManager.prepareAutoSync` / `finishAutoSync` / `planTurnCommit` (git lock), `PUT /api/workspaces/:id/git-sync`, Git drawer.
- **Depends on:**
  - `CLAUDE.md` containing `@AGENTS.md`
  - **Codex CLI backend**
  - GitHub token
  - **Project rulesets** (`renderManagedBlock` and `renderBranchWorkflowBody`)
  - the `AGENTS.md` rules block (markers `<!-- local_code:branch-workflow:start [hash=...]/end -->`)
  - **Turn file tracking** (scoped commits)
  - **Turn outcomes & failed turns** (a failed or stopped turn is not committed)
- **Used by:**
  - **Audit log & audit bundles**
  - **Change review** (rejects are committed and pushed, scoped like turn commits while other chats run)
  - **Chat navigation & notifications** (`git_sync` error alerts)
  - **Chat sync** (takes the same `withGitLock` per folder; the managed rules block also says `localcode-chats` is app-managed)
  - **Code review** (Fix and re-review: work branch check, push result of each fix)
  - **Forecast (planned work & finish times)**
  - **Git panel → Change folder** (the setting is kept per workspace id when the folder moves)
  - **Job chains** (a push `error` pauses the chain; the push commit is the job's commit, via `SessionManager.onTurnSettled`)
  - **Media rig** (scenes wait for its push events)
  - **Plan first**
  - **Plan service (ProjectPlan, daemon)** (commits only the plan file)
- **Default branch:** `GitService.fetchOrigin` also refreshes origin/HEAD (git 2.48+), which `getDefaultBaseBranch` reads for the protected branch, PR and review bases, and new rulesets. Branch names keep their slashes.
- **Tests:** `core/test/default-branch.test.ts`, `core/test/git-timeout.test.ts`, `daemon/test/auto-push.test.ts`, `daemon/test/chat-sync.test.ts`, `daemon/test/handover.test.ts`, `daemon/test/turn-file-tracking.test.ts`.

### Turn file tracking (per-folder registry of running turns)
- **What:** Records which files each running turn changes, with no model calls: from `tool_call_start` of the local loop (`write_file`, `edit_file`), Claude Code (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) and Antigravity (write-like tool names with a path parameter). Paths are made repo-relative; paths outside the folder are ignored. Turns are grouped per folder (the shared checkout and each worktree chat are separate folders). A turn is tracked from `startRun` until its turn-end commit is done, so a finished turn still waiting for the git lock keeps its claim. When two tracked turns in one folder touch the same file, a `turn_file_conflict` event is sent once per pair and file to both chats. At turn end, with other turns tracked in the folder, the turn's files are checked against `git diff` from its checkpoint (`filesChangedSince`) and the dirty list (`listDirtyFiles`), and `planTurnCommit` splits them into own files (committed), shared files (held back) and changes outside any turn (left uncommitted).
- **Where:** `core/src/git/turn-files.ts` (`TurnFileRegistry`, `toolCallFilePaths`, `planTurnCommit`, `listDirtyFiles`, `filesChangedSince`), `SessionManager.turnFiles` (fed in `emit` from `tool_call_start` / `checkpoint_created`), `SessionManager.planTurnCommit`, `withTurnCommitReport` (adds `heldBack` / `leftUncommitted` to `git_sync`). `git_sync.heldBackBy` names the other chat for each held-back file (`SessionManager.heldBackBy`). Event types duplicated in `web/src/types.ts`.
- **Depends on:**
  - **Antigravity CLI backend** (their `tool_call_start` events)
  - **Checkpoints / Undo turn** (diff base)
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Isolated worktree chats** (folder per worktree)
  - **Job chains** (`blockingChains`, `isRunningJobChat`)
  - **Local-model agent loop**
- **UI and queue:** before sending while other work may be going on in the repo (`otherWorkInRepo`: another chat running, or an unfinished job chain; then `GET /api/sessions/:id/repo-activity` or `GET /api/workspaces/:id/repo-activity` → `SessionManager.repoActivity`), the composer shows `FolderBusyCard` with the other chats, their files and the chains: **Send when done**, **Send anyway**, **Open as worktree chat** (opens `NewWorktreeChatModal`; the text and attachments move into the new chat's composer via `worktreeCarryRef`). **Repo group** (`daemon/src/runtime/repo-group.ts`, mirrored in `web/src/utils/job-chains.ts`): the workspace with its worktrees, plus other workspaces with the same GitHub repo. **Waiting for the repo** (`waitForRepo`, set by the card and ruleset syncs): sent only when no turn is tracked anywhere in the group and no chain is running, waiting or resuming by itself; a chain it has seen keeps holding it after pausing (`afterChains`); a chain already paused for good doesn't; a chain's own job chat never waits for that chain; queued chains don't count (the message goes first). Queue: `TurnQueue` (`daemon/src/runtime/turn-queue.ts`, `SessionManager.queue`, stored in `meta:turnQueue`, max 100), `POST /api/sessions/:id/turn-queue`, `GET /api/turn-queue`, `DELETE /api/turn-queue/:id`, `turn_queue_updated` WebSocket event to every window (with `failed` when a queued message couldn't start; the text goes back to the composer). `SessionManager.drainQueue` starts the oldest message per free folder whenever a turn's tracking ends (`endTracking`), when a job chain changes, when a chat with queued messages stops running (`endRun`) and once at daemon start; **queue in a running chat:** sending while the open chat is still working (Enter, or the **Queue** button next to Stop) queues the message for that same chat, sent as its next turn; it is off while shutting down (`stopAllTurns`). **Merged sends:** all messages queued for the same chat start together as one turn, joined in order with a `---` line and with all their attachments (`queuedBatch` / `mergeQueuedBatch` in `turn-queue.ts`); a `/command`, a message for another model, a mix of waiting-for-the-repo and follow-up messages or one that would make the text longer than 100,000 characters is sent on its own turn. Deleting a chat drops its queued messages. Sidebar shows a **Queued** badge; the open chat lists its queued messages with Cancel (`QueuedMessages`). `turn_file_conflict` and held-back files from `git_sync` become per-chat warnings above the composer (`TurnNotices`, `turnNotices` in `App.tsx`, in memory per window). Components in `web/src/components/TurnQueueUi.tsx`, helpers in `web/src/utils/turn-queue.ts`.
- **Used by:**
  - **Always push** (scoped turn-end commits)
  - **Change review** (`TurnFileRegistry.inFolder`: a reject commits only its file, or holds it back)
  - **Chat navigation & notifications** (file conflict alerts)
  - **Composer** (busy-repo card, queued messages)
  - **Forecast (planned work & finish times)**
  - **Git panel → Change folder** (refuses while the group has tracked or queued turns; the queue waits during the move)
  - **Job chains** (a job starts only when the folder has no tracked turn; `endTracking` reschedules chains)
  - **Plan first**
  - **Plan service (ProjectPlan, daemon)** (holds back a plan another running turn changed)
  - **Project rulesets** (sync-all chats go through the turn queue)
  - **Schedules**
  - **Subagents (local)** (child edits are recorded)
  - **Taskbar alert** (flashes on `turn_file_conflict`)
- **Tests:** `core/test/turn-files.test.ts`, `daemon/test/turn-file-tracking.test.ts`, `daemon/test/turn-queue.test.ts`, `daemon/test/turn-queue-batch.test.ts`, `web/test/turn-queue.test.ts`.

### Git panel (right drawer)
- Single entry: the branch pill in the top bar. Status, diff, branch, commit (+ AI message), init, remote, fetch, clone, PR list / draft / create / comments, repo lock for linked folders.
- **Where:** `web/src/components/GitPrDrawer.tsx`, `DiffViewer.tsx`, `/api/workspaces/:id/git/*`, `/api/github/*`, `/api/workspaces/:id/github/*`, `core/src/git/git-service.ts`, `core/src/github/github-service.ts`.
- **Change folder** (top of the Git tab, `ChangeFolderPanel.tsx`): **Move files** moves the folder's contents (with `.git`) to a new folder that is empty or doesn't exist yet (OS folder picker in the desktop app); **Use existing folder** points the group at a folder that already exists (e.g. moved by hand) and warns when its `origin` remote differs (`sameRemote`). **Review** calls `POST /api/workspaces/:id/relocate?preview=1` (`{ path, mode: 'move' | 'link' }`) and lists the steps; the second click runs it. Refused with 409 while a chat in the group runs, is still committing, or has queued turns (`SessionManager.workspaceBusy`), when the target is not empty, when another group uses it, or when a worktree chat inside the old folder isn't in the new one (link mode). During the move `SessionManager.withWorkspaceHold` blocks new turns (`startTurn`), queued messages (`drainQueue`) and job chain jobs (`ChainHost.isRelocating`).
  - Move: dev processes under the folder are stopped first; same drive = one rename; other drive (`EXDEV`) = rename aside (fails early on files locked on Windows → 409 `locked`, nothing moved), copy, verify (paths, sizes, symlinks), relink, then delete the old copy (a leftover is reported, never a half move). Any failure before the relink (copy, verify, `git worktree repair`, DB) puts the folder and the records back.
  - Follows the folder: `workspaces.path`, worktree chat paths inside the folder, `git worktree repair` for every worktree chat (`GitService.repairWorktrees`), Claude Code / Antigravity conversation ids of chats whose folder changed (cleared, so the next turn replays the transcript), the repo map cache (`dropRepoMapCache`). Stored by workspace id, so kept as is: chats, display name, sort order, permission rules, ruleset choice, Always push setting. Inside the folder, so moved with it: checkpoints (git refs), saved prompts, `AGENTS.md`. The turn queue and file registry are keyed by chat / empty for the group (refused otherwise). No DB migration (`LocalCodeDatabase.relocateWorkspace` updates existing columns in one transaction).
  - Where: `daemon/src/runtime/workspace-relocate.ts` (`planRelocation`, `relocateWorkspace`, `RelocateFsOps` for tests), route in `daemon/src/server/app.ts`, `api.relocateWorkspace`, `RelocatePlan` (duplicated in `web/src/types.ts`).
  - Depends on:
    - **Always push** (kept per workspace id)
    - **Chats, rename, delete, groups**
    - **Checkpoints / Undo turn**
    - **Dev processes & preview**
    - **Import graph** (its cache is dropped with the repo map's)
    - **Isolated worktree chats**
    - **Job chains**
    - **Permission rules**
    - **Project rulesets**
    - **Repo map**
    - **Saved prompts**
    - **Search by meaning**
    - **Turn file tracking** (queue, tracked turns)
- **Depends on:**
  - **Helper model (built-in engine)** (`SmallJobModels.run`; `commitMessagePrompt` / `prDraftPrompt` size the prompt first)
  - **Hooks (local)** (trust per workspace id)
- **Tests:** `core/test/github-service.test.ts`, `daemon/test/daemon-integration.test.ts`, `daemon/test/workspace-relocate.test.ts` (move, link, 409s, cross-drive copy, rollback, locked files).
- **Used by:**
  - **Code review** (Review branch / Review buttons, PR creation trigger)
  - **Isolated worktree chats**
  - **Media rig** (`godot` scene)
  - **Plans tab** (reads `GET /api/workspaces/:id/git/status`)

### Chat sync (format, encryption, merge planner, git branch, daemon API, recap, UI)
- Syncs chats between computers per GitHub repo as encrypted files on the app-managed orphan branch `localcode-chats`. Full description: `dev-docs/CHAT_SYNC.md`.
- **Export** (`exportChat`): one `ChatSyncDocument` per chat without machine-specific fields (paths, worktree, CLI session ids, attachment files, thinking); caps: images/binaries → `[attachment <name> not synced]`, text attachments 4 KB, tool output and tool arguments 1 KB, 512 KB per chat after gzip (drops oldest tool outputs, then trims oldest bodies, noted in `truncated`). `chatContentHash` ignores `lastWriterMachine`.
- **Crypto** (`ChatSyncCipher`): gzip → AES-256-GCM, key from passphrase via scrypt, header `LCS1|version|scrypt params|salt|nonce` as AAD; `ChatSyncCryptoError` codes `wrong-passphrase` / `not-a-sync-file` / `unsupported-version` / `corrupt`; `makeKeyCheck` / `verifyKeyCheck`.
- **Manifest** (`parseManifest` / `serializeManifest`, `manifest.json`): chats `{updatedAt, hash, lastWriterMachine}` + `deleted` tombstones. **Merge** (`planChatSync`, pure): upload / import / update-local / update-remote / keep-both (copy id + "(from <machine>)") / delete-local / delete-remote; `applyPlanToManifest`. **Repo key** `normalizeGitHubRemote` → `owner/repo`.
- **Git target** (`GitBranchChatSyncTarget`, implements `ChatSyncTarget`): plumbing only (`ls-remote`, fetch into `refs/localcode/chats`, temporary `GIT_INDEX_FILE`, `hash-object`, `write-tree`, `commit-tree`, push of the ref); working tree, index and current branch untouched. Rejected push → `ChatSyncPushRejectedError` → re-read, re-plan, retry (max 3). Over 50 commits → one parentless commit pushed with `--force-with-lease` to `localcode-chats` only (squash). Commits are authored by `CHAT_SYNC_EMAIL` (`chat-sync@agenticdeck.invalid`, a reserved domain no GitHub account can claim); branches holding the older address keep working.
- **Daemon** (`ChatSyncService`, `SessionManager.chatSync`): groups matched by repo key from `remote.origin.url` (cache table `chat_sync_repo_keys`), never by name or path; runs under `SessionManager.withGitLock` (same lock as Always push); skips running chats; writes the remote first, then changes this machine. DB (idempotent migrations): `sessions.sync_hash`, `sync_local_hash`, `synced_at`, `origin_machine`, `chat_sync_full_history`; table `chat_sync_deletions` (filled by `deleteSession` for synced chats; not when a whole group is removed); `LocalCodeDatabase.writeSyncedChat` imports keeping ids and times and clearing `claudeSessionId` / `antigravityConversationId`. Setting `chatSyncMachineName` ('' = hostname). Passphrase: credential store `chatSyncPassphrase`.
- **API:** `POST /api/workspaces/:id/chat-sync`, `POST /api/chat-sync/all`, `GET /api/workspaces/:id/chat-sync/status` (`in-sync` / `local-changes` / `never-synced` / `no-remote` / `no-passphrase`), `GET|PUT /api/chat-sync/passphrase`; `PATCH /api/sessions/:id` `chatSyncFullHistory` (per machine, doesn't bump `updated_at`). Result counts: `uploaded`, `imported`, `updated`, `keptBoth`, `deleted`, `skipped`. Session fields `originMachine`, `syncedAt`, `chatSyncFullHistory` (duplicated in `web/src/types.ts`).
- **Recap:** a chat imported/updated from another machine is flagged (`meta:chatSyncRecap:<id>`); its first turn here gets `ChatSyncService.takeTurnNote` → `buildSyncRecap` (goal, last 3 exchanges, plan, `buildWorkspaceState`), model-only, and CLI agents replay no transcript. `chatSyncFullHistory` (and local models) get only the header + git state and the full transcript (`withCliHistory`).
- **UI:** sidebar **Sync all** button (`#btn-chat-sync-all`, right of the Chats heading) and a sync button + status dot per group (`.repo-group-sync`, `.chat-sync-dot`; dot from `GET .../chat-sync/status`, refreshed on load, window focus and after a sync; no button for `no-remote`, the dot's tooltip says why). The button uses `syncButtonHandlers` (stops click and pointer-down, prevents its own dragstart) so it never copies the path, folds or drags the group. Result toast `.chat-sync-toast` (`formatChatSyncCounts`: "3 uploaded, 2 imported, 1 kept both"; errors via `describeChatSyncError`: no passphrase, wrong passphrase, GitHub unreachable, push rejected; `chatSyncAllToast` sums repos and shows each error once). After a sync the chat list reloads and the open chat reloads if it changed. Imported chats show a `from <machine>` badge (`.chat-sync-origin`) in the sidebar row and chat header. Settings → **Chat sync** tab (`ChatSyncPanel.tsx`): set/change/remove passphrase (lost = unrecoverable, same on every machine), machine name (`chatSyncMachineName`), storage note. Per-chat settings: "Send full history to the agent after sync" (`chatSyncFullHistory`, saved in its own PATCH). API types `ChatSyncStatus`, `ChatSyncStatusInfo`, `ChatSyncCounts`, `ChatSyncResult`, `ChatSyncAllResult`, `ChatSyncErrorCode` live in `core/src/types/index.ts` (daemon re-exports them) and are duplicated in `web/src/types.ts`; web calls in `api.ts` (`chatSyncStatus`, `chatSyncWorkspace`, `chatSyncAll`, `chatSyncPassphraseState`, `setChatSyncPassphrase`; `ChatSyncRequestError` keeps the daemon's `code`).
- **Where:** `core/src/chat-sync/` (`types.ts`, `export.ts`, `crypto.ts`, `manifest.ts`, `merge.ts`, `repo-key.ts`, `target.ts`, `git-target.ts`), `daemon/src/runtime/chat-sync.ts`, UI in `web/src/utils/chat-sync.ts`, `web/src/components/ChatSyncPanel.tsx`, `App.tsx` (sidebar, toast, header badge), `ChatSettingsModal.tsx`, `SettingsModal.tsx` (Settings section), `daemon/src/runtime/git-state.ts`, routes in `daemon/src/server/app.ts`, DB in `daemon/src/db/database.ts`, recap hook in `SessionManager.startTurn`.
- **Depends on:**
  - **Agent handover** (`buildWorkspaceState`, `withCliHistory`)
  - **Always push** (git lock, `GitService.runWithAuthEnv` token)
  - **Antigravity CLI backend** (session ids cleared on import)
  - **Attachments** (attachment shape)
  - **Chats, rename, delete, groups** (chat fields and deletions; group header: copy path, drag to reorder, rename, job-chain collapse must keep working)
  - **Claude Code CLI backend** (session ids cleared on import)
  - **Codex CLI backend**
  - **Credential store** (passphrase field; separate from its key on purpose)
  - **In-app dialogs** (remove passphrase)
  - **Per-chat settings** (full-history toggle)
  - **Resizable sidebar** (header layout)
  - `Session` / `StoredMessage` / `MessageAttachment` types (`core/src/types/index.ts`)
- **Used by:**
  - **Per-chat settings** (full-history toggle)
  - **Settings dialog**
  - the sidebar of **Chats, rename, delete, groups** (sync buttons, status dot, origin badge)
- **Tests:** `core/test/chat-sync.test.ts`, `daemon/test/chat-sync.test.ts` (two machines on a local bare repo: upload, import, keep-both, deletion, running chats, push-reject retry, squash, working tree untouched, wrong passphrase, recap), `web/test/chat-sync-ui.test.ts` (status mapping, toast text, sync button vs copy path / drag).

### GitHub sign-in & tools setup
- **What:** Uses this computer's `gh` login automatically; otherwise browser sign-in (device flow, renewed in the background when its token expires) or a pasted token. One-click setup installs portable `gh`, signs it in, runs `gh auth setup-git` and fills the git identity.
- **Where:** `core/src/github/github-login.ts` (hooks: gh's token, renewal), `credential-store.ts` (encrypted token, `getGitHubToken`), `gh-setup.ts` (`readGhToken`, `setupGitHubCli`), `github-service.ts` (device flow, `refreshAccessToken`), `/api/auth/github/*`, `GitHubAuthModal` in `Modals.tsx` (also edits the OAuth App Client ID, `githubClientId`), `core/src/github/pr-checks.ts` (`GitHubService.getPrChecksStatus`: check runs plus commit statuses; none reported is `pending`).
- **Rules:**
  - Call `getGitHubToken()` for each use; never keep or copy the token, it may expire within hours.
  - Never kill `gh auth token`: it may be renewing the login, and interrupting that can lose it.
  - Disconnect is remembered (`githubLogin: 'signed-out'`), so gh's login isn't picked up again until the user connects.
  - The hooks are on only with `startDaemon({ githubLogin: true })`, so tests never use a real login.
  - git gets the token only through `gitHubAuthEnv` (`git-service.ts`), which git itself limits to `https://github.com`. Never pass it another way.
- **Tests:** `core/test/github-login.test.ts`, `core/test/github-service.test.ts`, `core/test/git-token-scope.test.ts`, `core/test/github-checks.test.ts`.
- **Credential store** (`credential-store.ts`, formats in `credential-crypto.ts`): AES-256-GCM file `credentials.enc.json` in the data folder. The key is wrapped inside it by the system keychain when the app passes a `SecretProtector` (desktop: `desktop/src/keychain.ts`, Electron safeStorage); otherwise, or when the user chose a portable folder, it is in `.key` beside it (`keyProtection`: `os-keychain` / `key-file` / `portable`). Old files move to the keychain on first read. Without the keychain a protected file is locked: never read as empty, never overwritten, and GitHub sign-in is refused before it starts (`assertUnlocked`). `GET /api/auth/github/status` then returns `locked`, shown with the text of `web/src/utils/keychain-lock.ts` (test: `web/test/keychain-lock.test.ts`). In Steam Deck Gaming Mode the app starts the keychain itself (**App shell & builds**, Keychain in Gaming Mode). `GET` / `PUT /api/credentials/protection`, `CredentialProtectionPanel.tsx` (Settings → About). It holds `githubToken`, the OpenAI-compatible `openaiCompatibleApiKey` and `chatSyncPassphrase`. Adding a field keeps the others (read, change, write back). Tests: `daemon/test/openai-compatible.test.ts`, `core/test/credential-store.test.ts`, `daemon/test/github-locked.test.ts`, `desktop/test/keychain.test.ts`, `web/test/credential-protection.test.ts`.
  - Used by:
    - **Chat sync** (passphrase)
    - **Local model runner** (OpenAI-compatible key)
- **Used by:**
  - **Code review** (token and `gh` for PR diffs and review comments)
  - **Job chains** (Pull Request delivery and CI checks)
- **Depends on:**
  - **App shell & builds** (keychain in Gaming Mode)
  - **Verified downloads** (portable `gh`)

### Agent CLI install
- **What:** When Claude Code, Antigravity or Codex isn't found, its sign-in dialog shows the official installer command for this computer's OS with an **Install** button (and a copy button). The installer's output is shown; on success the dialog switches to sign-in. It keeps running if the dialog is closed. Refused while already installing or installed, and below 500 MB of free space. The phone remote sees the command but can't install.
- **Where:** `core/src/providers/cli-install.ts` (`cliInstallCommand`, `CliInstallService`), `GET` / `POST /api/cli-install/:provider`, `SessionManager.cliInstalls`, `web/src/components/CliInstallPanel.tsx` (inside `ProviderAuthModal.tsx`).
- **Commands:** `curl -fsSL <url> | bash` (Codex: `| sh`), run with `pipefail`; Windows: `irm <url> | iex` in PowerShell. URLs: `claude.ai/install`, `antigravity.google/cli/install`, `chatgpt.com/codex/install` (`.sh` / `.ps1`; the standalone Codex needs no npm, and `CODEX_NON_INTERACTIVE=1` skips its questions). New install folders must be in `getAugmentedEnv` (`config/env.ts`), or the CLI isn't found until a restart.
- **Rule:** install commands are fixed in code, never built from a request.
- **Depends on:**
  - **Agent CLI updates** (command runner, disk space limit, re-check after installing)
  - **Antigravity CLI backend**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Model pickers** (`refreshModels` after installing)
  - **Origin protection**
  - **Phone remote**
- **Used by:**
  - **Agent menu (top bar)** (opens the sign-in dialog)
  - **Shell output compression (rtk-oss)**

### Shell output compression (rtk-oss)
- **What:** Optional, checksum-verified Apache-2.0 `rtk-oss` installer from `rtk-ai/rtk` releases (strictly rejecting BUSL-1.1 `rtk-proxy` assets) into `<data>/tools/rtk/` and per-CLI hook manager in Settings → Agents. Phone remote can view status but cannot install binaries or change hooks.
- **Where:** `core/src/providers/rtk-setup.ts` (re-exported from `core/src/index.ts`), `core/src/config/env.ts` (`getAugmentedEnv` includes `<data>/tools/rtk`), `GET /api/rtk/status`, `POST /api/rtk/install`, `POST /api/rtk/hooks`, `DELETE /api/rtk/hooks/:provider` (`rtkSetupTestHooks` in `daemon/src/server/app.ts`), `web/src/components/RtkSetupPanel.tsx`, `web/src/types.ts`, `web/src/api.ts`, `web/src/styles/index.css`.
- **Depends on:**
  - **Antigravity CLI backend** (`supported: false` because headless `agy` has no `PreToolUse` hook file)
  - **Claude Code CLI backend** (optional managed `PreToolUse` Bash hook in `~/.claude/settings.json`)
  - **Codex CLI backend** (optional fenced `rtk-oss` instruction block in `~/.codex/AGENTS.md`)
  - `getLocalCodeHome` (`core/src/config/paths.ts`)
  - **Origin protection**
  - **Phone remote (pairing)** (`viaPhoneRemote` blocks installs and hook mutations)
  - **Verified downloads** (SHA-256 verification before extraction)
- **Used by:**
  - **Settings dialog** (`RtkSetupPanel`)
- **Tests:** `core/test/rtk-setup.test.ts`, `daemon/test/rtk-setup.test.ts`, `web/test/rtk-setup.test.ts`.
- **Not covered:** uninstalling, and package-manager installs (npm, Homebrew, WinGet).
- **Tests:** `core/test/cli-install.test.ts`, `daemon/test/cli-install.test.ts`.

### Agent CLI updates
- **What:** Looks for new versions of the installed Claude Code, Antigravity and Codex CLIs at start and then once a day (Settings → Agents → **Agent CLI updates**: switch, **Check now**, versions, output). The notifications bell shows current → new with **Update**, **Later** (a day) and **Skip this version**. Nothing installs without a click. Offline checks are quiet, but if Antigravity's version address stops working while online (4xx, unreadable answer, or unreachable while `antigravity.google` answers), the bell and Settings warn that Google might have moved it and to update manually. Update checks free disk space first, shows the real output, never kills a process, then re-reads the version and refreshes the model list; it is refused while that agent has a turn or chain running, and new turns for it are refused until it ends. The phone remote can see notices but not install. Also reports each CLI's last tested version (`cli-compat.ts`) and a background `--help` check for the flags AgenticDeck passes, showing a dismissible low-key notice when a CLI is newer than tested and a warning naming any missing flag (never blocking a chat).
- **Where:** `core/src/providers/cli-updates.ts` (`CliUpdateService`, `detectCliInstall`, `fetchLatestCliVersion`), `core/src/providers/cli-compat.ts` (`CLI_TESTED_VERSIONS`, `CLI_REQUIRED_FLAGS`, `checkCliFlags`, `CliCompatCache`), cache `<data>/cache/cli-updates.json` (also skipped/snoozed versions) and `<data>/cache/cli-compat.json`, `docs/CLI_COMPAT.md`, `GET /api/cli-updates`, `POST /api/cli-updates/check`, `POST /api/cli-updates/:provider/{update,later,skip}`, WS `cli_updates_changed`, setting `cliUpdateChecks`, `SessionManager.cliUpdates`, `StartDaemonOptions.cliUpdateChecks` (set by the desktop app and `pnpm dev`, off in tests), `web/src/components/CliUpdates.tsx`, `web/src/utils/cli-updates.ts`.
- **Sources and commands:** Claude Code: native → `claude update`, latest from `downloads.claude.ai/claude-code-releases/<latest|stable>` (follows `autoUpdatesChannel`); npm → `npm install -g --prefix … @anthropic-ai/claude-code@<channel>`, latest from the npm dist-tags. Antigravity: `agy update`, latest from the manifest its official installer reads. Codex: standalone → `codex update`, latest from `releases.openai.com/codex/channels/latest` (GitHub releases as fallback); npm → `npm install -g @openai/codex@latest`. Homebrew (latest from formulae.brew.sh), WinGet, pnpm, Bun, system packages, read-only npm folders and unknown layouts only show the command.
- **Rule:** update commands are built in code from the detected install, never from a request or the cache file.
- **Depends on:**
  - **Antigravity CLI backend**
  - **Chat navigation & notifications**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Composer** (turn queue)
  - **Job chains** and `SessionManager.runningTurns()` (busy check)
  - **Model pickers** (`listProviderModels` / `forgetProviderModels`)
  - **Origin protection**
  - **Phone remote**
- **Used by:**
  - **Agent CLI install**
  - **Agent menu (top bar)** (`checkNow` from the unified Refresh action)
  - **Chat navigation & notifications**
  - **Settings dialog**
- **Not covered:** updating AgenticDeck, the llama.cpp / whisper engines and `gh`; unattended installs.
- **Tests:** `core/test/cli-updates.test.ts`, `core/test/cli-compat.test.ts`, `daemon/test/cli-updates.test.ts`, `web/test/cli-updates.test.ts`.

---

## Integrations & tools

### MCP servers & Blender MCP
- Add / connect MCP servers, import from Claude config, enable per chat. Computes a deterministic SHA-256 hash of each server's normalized `tools/list` (`computeMcpSchemaHash`) and pins the last-accepted hash in SQLite `meta` (`mcpSchemaHash:<id>`): first connect auto-pins, while a reconnect with changed tool definitions sets `schemaChanged: true` on `McpServerStatus` and shows **Accept updated tools** (`POST /api/mcp/servers/:id/accept-schema`) in `McpModal.tsx`; in the local loop, > 8 enabled MCP tools load lazily via `search_tools` and a `[MCP Tools]` preamble catalog (`core/src/tools/mcp-search-tool.ts`). One-click Blender MCP installer (uv, addon, registers in AgenticDeck / Claude / Antigravity / Codex) and one-click **Context7 Docs MCP** setup card (`https://mcp.context7.com/mcp`, optional API key, `api.setupContext7Mcp(...)`).
- In a Claude Code chat the panel also lists the servers the CLI itself loads (`claude mcp list` in the chat's folder, via `GET /api/sessions/:id/cli-mcp` / `listClaudeCliMcpServers`). Opened by `/mcp` (**Slash commands**). That list is read-only: Claude Code's own `/mcp` menu is interactive and can't run in print mode (`-p`), so the panel's **Open Claude Code's /mcp in a terminal** button opens a real terminal running `claude` in the chat's folder (worktree if any), via `POST /api/sessions/:id/cli-terminal` (without `continue`; see **Continue in terminal**) / `openClaudeTerminal` / `buildTerminalLaunch` in `core/src/providers/cli-terminal.ts` (Windows `start cmd /k`, macOS Terminal.app, Linux konsole/gnome-terminal/…; test stub `sideQuestionTestHooks.terminalLauncher`). Toggles there apply from the chat's next turn, since each turn starts a new CLI process. Stdio MCP servers started by AgenticDeck run inside the active folder's OS sandbox (`wrapCommandForSandbox` + `sanitizeChildEnv` + `spawnIsolatedProcess` for full process-tree and container teardown) unless the user opts that server into **Runs outside the sandbox** (`McpServerConfig.runsOutsideSandbox`, off by default, ignored for HTTP servers, never set by `.mcp.json` / Claude import, and automatically reset when `command` or `args` change). Connections are keyed by server plus effective sandbox and folder (`mcpConnectionKey`) so sandboxed folders never reuse host or other-folder connections, while unsandboxed folders keep sharing one; changing a folder's sandbox settings (`PUT /api/workspaces/:id/security` → `disconnectWorkspace`) or a server's exception (`PATCH /api/mcp/servers/:id` → `upsertServer`) closes affected connections. Without the exception, an unavailable sandbox fails closed (`SandboxUnavailableError`), and failures inside the sandbox suggest likely causes (`explainSandboxedMcpError`). HTTP servers are never wrapped, and servers started by an agent CLI remain inside that CLI's sandbox. Connect/test from Settings with no active folder starts stdio servers on the host (never reused by sandboxed folders), stated in `McpModal.tsx`.
- **Where:** `core/src/mcp/*` (`McpConnectionContext`, `mcpConnectionKey`, `isMcpServerSandboxed`, `explainSandboxedMcpError` in `mcp-client.ts`; `disconnectWorkspace` / `disconnectServerAsync` / `disconnectAllAsync` in `mcp-manager.ts`), `core/src/tools/mcp-search-tool.ts`, `/api/mcp/*` (including `PATCH /api/mcp/servers/:id` and `POST /api/mcp/servers/:id/accept-schema`), `SessionManager.mcpConnectionContext`, DB helpers `getMcpSchemaHash` / `setMcpSchemaHash` / `deleteMcpSchemaHash` / `mcpLaunchCommandChanged` / `normalizeMcpServerConfig` (`daemon/src/db/database.ts`), `schemaHash` / `acceptedSchemaHash` / `schemaChanged` on `McpServerStatus` (core + web), `web/src/components/McpModal.tsx`, `web/src/utils/mcp-sandbox.ts`, opened from **MCP servers** (connected/total count) in the top-bar ⋯ menu (`#btn-topbar-mcp`, `TopbarMoreMenu.tsx`) or via `/mcp`. **Tests:** `core/test/cli-terminal.test.ts`, `core/test/mcp-deferred-tools.test.ts`, `core/test/sandbox-mcp.test.ts`, `daemon/test/mcp-and-claude.test.ts`, `daemon/test/sandbox-mcp.test.ts`, `daemon/test/slash-commands.test.ts`, `web/test/mcp-sandbox.test.ts`.
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
  - **Codex CLI backend** (the one-click setups also run `codex mcp add` when it is installed)
  - **Continue in terminal** (`cli-terminal.ts`)
  - **Top bar overflow menu** (`TopbarMoreMenu.tsx`)
  - **Workspace Trust & security profile** (no repository servers while untrusted)
- **Shared:** `registerMcpServerInClis` (blender-setup.ts) writes a server into Claude Code, Antigravity, Codex; daemon helper `saveAndConnectSetupServer` (app.ts) saves a one-click server and connects it.
- **Used by:**
  - **Browser testing** (one-click setups, `registerMcpServerInClis`, `saveAndConnectSetupServer`)
  - **Godot MCP**
  - **Local-model agent loop** (direct MCP tools or deferred `search_tools`)
  - **Slash commands**
  - **Tools available to local models** (`search_tools` and wrapped MCP tools)

### Godot MCP
- **What:** One-click setup: finds Godot 4 (GODOT_PATH, PATH, Downloads/Desktop/drive roots/Steam; prefers `_console.exe` on Windows; on Linux, the Flatpak launcher `org.godotengine.Godot` / `GodotSharp` when nothing else is found), makes sure Node.js ≥ 18 exists (system, else a private LTS in `<data>/runtimes/node`), installs `@coding-solo/godot-mcp` (pinned version) into `<data>/mcp/godot-mcp`, registers server `godot` (with `GODOT_PATH`) in AgenticDeck, `~/.claude.json`, `~/.gemini/config/mcp_config.json` Codex CLI, then connects. Tools: launch_editor, run_project, get_debug_output, stop_project, create_scene, add_node, save_scene, … Setup saves `runsOutsideSandbox: false` and never enables the host exception silently (including for already-configured servers); `McpModal.tsx` explains why Godot needs the host and asks before opting in.
- **Where:** `core/src/mcp/godot-setup.ts` (`setupGodotMcp`, `findGodotBinary`, `ensureNodeRuntime`), `POST /api/mcp/setup/godot`, button in `McpModal.tsx`.
- **Depends on:**
  - **Codex CLI backend**
  - `downloadToFile` / `extractArchive` (native/)
  - **In-app dialogs** (path to the Godot executable)
  - **MCP servers & Blender MCP**
  - nodejs.org dist index
  - npm registry
  - `registerCodexMcpServer` (**Codex CLI backend**)
  - `registerMcpServerInClis` / `mergeMcpServerIntoJsonFile` (blender-setup.ts, **MCP servers & Blender MCP**)
  - `saveAndConnectSetupServer` (app.ts)
- **Note:** `ensureNodeRuntime` is reusable for any future Node-based MCP server.
- **Used by:**
  - **Browser testing** (`ensureNodeRuntime`)
  - **Godot visual check** (`findGodotBinary`, saved `GODOT_PATH`)

### Godot visual check ("Check game visually")
- **What:** top-bar ⋯ menu row, shown when the chat's folder (worktree if any) has a `project.godot` at its root. Optional scene (`res://…`, `uid://…` or a path inside the project) and success criteria. The daemon runs `findGodotBinary`'s Godot (else the `GODOT_PATH` saved by Godot MCP setup) with `--path`, `--write-movie <tmp>/frame.png --fixed-fps 30 --quit-after 30` (never `--headless`: it renders nothing), then starts a **read-only** turn with 6 evenly spaced frames (max 640 px wide) and `godot-log.txt`, asking for flicker, Z-fighting, lighting, animation problems and runtime errors. Errors: Godot missing, no display, no frames, bad scene, model without image support, chat busy. Cancel stops Godot.
- **Movie mode notes:** frames take the project's viewport size (`--resolution` doesn't change it), so AgenticDeck shrinks them itself; a `.wav` is written too. It isn't real time: the timing summary is removed from the log and the prompt forbids reporting FPS, including on-screen counters. Timeout 90 s (frames written so far are kept). A Flatpak Godot has a private `/tmp`, so its frames go to `~/.cache/agenticdeck/`; temporary folders are always removed. The game runs with the user's real `user://` data.
- **Where:** `core/src/godot/visual-check.ts` (`captureGodotFrames`, `buildGodotCheckPrompt`, `resolveGodotLaunchCommand`, `GodotCheckError`; rewrites Linux Flatpak exported launchers to `flatpak run --die-with-parent <appId>` so timeout/cancel never orphans Godot), `core/src/godot/png.ts`, `SessionManager` (`godotCheckInfo`, `startGodotCheck`, `cancelGodotCheck`), `GET/POST/DELETE /api/sessions/:id/godot-check`, `web/src/components/GodotCheckDialog.tsx`, row in `TopbarMoreMenu.tsx`. `ModelInfo.vision` (LM Studio `type: vlm`; built-in engine: vision projector present and on; other servers: unknown, so allowed).
- **Depends on:**
  - **Attachments**
  - **Built-in engine ("native models", lightweight LM Studio)** (`vision`)
  - **Code review** (shares the `readOnly` turn mechanism)
  - **Godot MCP** (`findGodotBinary`, saved `GODOT_PATH`)
  - **Local model runner: built-in engine, LM Studio or OpenAI-compatible endpoint** (`vision`)
  - **Top bar overflow menu**
- **Not covered:** reference-image comparison, other engines, input simulation, projects in a sub-folder.
- **Used by:**
  - **Media rig** (`godot` scene)
- **Tests:** `core/test/godot-visual-check.test.ts`, `daemon/test/godot-check.test.ts`.

### Dev processes & preview
- Run and stop long-running processes (dev servers), view logs, send logs to the agent. `ProcessManager.start` runs processes through the workspace's sandbox (also for worktree sessions), fails closed when unavailable, removes containers on `stop`, and attaches `sandboxNote` when host access is blocked (network off or unpublished container ports), shown in `PreviewDrawer.tsx` and `manage_process`. Opened from **Dev server** in the top-bar ⋯ menu (`#btn-toggle-preview-drawer`, `TopbarMoreMenu.tsx`); the drawer header title is **Dev server**. `core/src/process/process-manager.ts`, `/api/workspaces/:id/processes*`, `PreviewDrawer.tsx`. **Tests:** `core/test/sandbox.test.ts`, `daemon/test/sandbox-app-commands.test.ts`.
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)** (`ProcessManager` via `wrapShellCommandForSandbox`, `cleanupSandboxCommand`, `sandboxProcessNetworkNote`)
  - **Top bar overflow menu** (`TopbarMoreMenu.tsx`)
  - **Workspace Trust & security profile** (`POST /api/workspaces/:id/processes` checks `workspaceRuntimeSafety` and `assertSandboxReady`)
- **Used by:**
  - **`@` mentions** (`@process` reads `list` / `getLogs`)
  - **Browser testing** (**Test in browser** button on a running process, `detectedUrl`)
  - **Git panel → Change folder** (stops the folder's processes before a move)
  - **Phase review runners (auto checks & throwaway tester)** (`stopProcessesInPath` kills tester processes in the throwaway worktree)
  - **Plan service (ProjectPlan, daemon)** (stops processes inside throwaway tester worktrees via `ProcessManager`)

### Browser testing
- **What:** One-click **Quick Setup Browser Testing (Playwright)** in the MCP panel: makes sure Node.js exists, installs the official `@playwright/mcp` (pinned) into `<data>/mcp/playwright-mcp`, uses installed Edge → Chrome → Chromium (`--browser msedge|chrome|chromium --executable-path`), else downloads Playwright's own Chromium into `<data>/mcp/playwright-mcp/browsers` (`PLAYWRIGHT_BROWSERS_PATH`), registers server `playwright` in AgenticDeck, `~/.claude.json`, `~/.gemini/config/mcp_config.json` (Antigravity) and Codex (`codex mcp add`, when installed), then connects it and enables it for the open chat. A **Test in browser** (globe) button on each running dev process in the preview drawer starts a turn with the preview URL (typed URL of the selected process, else `detectedUrl`; `0.0.0.0` / `[::]` → `localhost`) and a prompt to open it, try the main flows, take screenshots, check the console and report bugs without changing code; it also turns Playwright MCP on for the chat. If the chat is busy the prompt goes into the composer instead. Playwright MCP setup saves `runsOutsideSandbox: false` and never enables the host exception silently (including for already-configured servers); `McpModal.tsx` explains why Playwright needs the host and asks before opting in.
- **Screenshots:** MCP image results show in the chat as tool images for the local loop (`McpManager`), Claude Code (`tool_result` image blocks) and Codex (`mcp_tool_call` `result.content`, via `mcpResultImages`). The Antigravity stream carries no images, so its screenshots appear as text only.
- **Where:** `core/src/mcp/playwright-setup.ts` (`setupPlaywrightMcp`, `findInstalledBrowser`, `browserCandidates`, `buildPlaywrightMcpEntry`), `POST /api/mcp/setup/playwright` (`playwrightSetupTestHooks`), button in `McpModal.tsx`, `web/src/utils/browser-test.ts` (`browserTestUrl`, `buildBrowserTestPrompt`), button in `PreviewDrawer.tsx`, `handleTestInBrowser` in `App.tsx`, `mcpResultImages` in `codex-runner.ts`.
- **Depends on:**
  - **Antigravity CLI backend**
  - `ChatMessage.tsx` tool image grid
  - **Claude Code CLI backend**
  - **Codex CLI backend** (registration; image results)
  - **Dev processes & preview**
  - **Godot MCP** (`ensureNodeRuntime`)
  - **MCP servers & Blender MCP** (`registerMcpServerInClis`, `saveAndConnectSetupServer`, per-chat `enabledMcpServers`)
  - npm registry
  - Playwright's browser download
- **Not covered:** our own browser automation, phone testing.
- **Tests:** `core/test/browser-testing.test.ts`, `web/test/browser-test.test.ts`, `daemon/test/mcp-and-claude.test.ts` (setup route).

---

## Phone remote & security

### Phone remote (pairing)
- **What:** Optional second listener on the LAN (`0.0.0.0:<port>`, default 4112, off by default). Every request, page and WebSocket needs a paired device. Pairing: PC shows a one-time 8-char code + QR (`/pair?code=…`, 10 min, single use, burned after 5 wrong tries); the phone gets a random device token in an HttpOnly `SameSite=Strict` cookie (`lc_device`); only its SHA-256 is stored (`meta:remoteDevices`). Devices can be revoked. `/api/remote/*` (enable, pairing, devices) is refused on the LAN listener: managed from the PC only. Settings → **Phone & remote** (hidden when the UI is opened remotely). Phone layout: under 760 px the sidebar becomes a slide-in menu (`mobile-sidebar-open`); the composer footer stays one row (attach, mic, compact usage pill that truncates, Send) with `.composer-hint` and `.chat-usage-total` hidden; the chat keeps a 34 px right gutter for smaller, semi-transparent ⇈/⇊ buttons so they never cover text.
- **Where:** `daemon/src/server/remote-access.ts` (`RemoteAccess`, pairing page), `daemon/src/runtime/push-notifications.ts` (`PushNotificationService`: opt-in `ntfy` + local VAPID Web Push; supports `plan_needs_you` and `plan_finished` alerts), `start-server.ts` (`remote.listen`, shared `handleConnection` for both WebSocket servers), `/api/remote/*` and `/api/remote/push/*` in `app.ts`, `web/src/components/RemotePanel.tsx` (QR via `qrcode-generator`, Tailscale Serve / HTTPS voice dictation tip, **Push alerts** subsection with `Plan needs you / finished` / `onPlanAlert` toggle), `web/src/utils/web-push.ts`, `web/public/sw.js`, `web/public/manifest.webmanifest`, `web/public/icon.svg`, mobile meta tags in `web/index.html` (Add to Home Screen standalone mode), mobile CSS at the end of `index.css`.
- **Depends on:**
  - **Chat navigation & notifications** (alert event semantics: approvals, failed turns, paused chains)
  - **Job chains** (chain pause / `merge_conflict` / `verify_failed` alerts)
  - **Origin protection** (`requestGuard`; any Host is allowed there)
  - **Plan service (ProjectPlan, daemon)** (`subscribeNotifications` for `plan_needs_you` and `plan_finished` push alerts; `/api/remote/push/config` preserves `onPlanAlert`)
  - the web UI using relative URLs (`api.ts`, WebSocket from `window.location.host`)
  - **Voice input**
- **Notes:** plain HTTP: fine on a home network, use a VPN (e.g. Tailscale) away from home. Browsers block the microphone on plain HTTP, so **Voice input** shows a disabled mic there (see `dev-docs/DECISIONS.md`). Optional push alerts use either a user-configured `ntfy` URL/topic or local VAPID Web Push (ES256 JWT + RFC 8291 `aes128gcm` via `node:crypto`) with zero AgenticDeck cloud relay; DB persists `pushNotificationsConfig`, `vapidKeys`, and `webPushSubscriptions` in `meta`. Revoking a device closes its open WebSockets (`RemoteAccess.onRevoked`). Works behind an HTTPS proxy that keeps the Host header, such as Tailscale Serve pointed at the phone remote's port (guide in `public-repo/README.md`); the main port refuses it. The QR code only holds LAN addresses, so `/pair` is typed by hand there.
- **Used by:**
  - **Agent CLI install**
  - **Agent CLI updates** (`viaPhoneRemote` blocks installs from the phone)
  - **Composer** per-chat drafts (shared with the phone via the daemon)
  - **Local daemon auth** (`parseCookie`; `viaPhoneRemote` bypasses local token checks)
  - **Media rig** (`phone` scene)
  - **Plan service (ProjectPlan, daemon)** (hands-off runner emits `plan_needs_you` and `plan_finished` push alerts)
  - **Public docs and third-party notices** (README guide for Tailscale Serve)
  - **Settings dialog**
  - **Shell output compression (rtk-oss)** (`viaPhoneRemote` blocks installs and hook mutations)
  - **Voice input** (checks for a secure context)
- **Tests:** `daemon/test/remote-access.test.ts`, `daemon/test/request-guard.test.ts`, `daemon/test/push-notifications.test.ts`, `daemon/test/phase14-routes.test.ts`, `web/test/pwa-manifest.test.ts`, `web/test/web-push.test.ts`.

### Origin protection (local API)
- **What:** The local API and WebSocket refuse requests from other web pages: `Origin` must be the daemon's own address (`null` and other local ports are refused), `Host` must be this computer (DNS rebinding), `Sec-Fetch-Site` must not be another site, and the app can't be framed. Without it any web page could drive the daemon.
- **Where:** `daemon/src/server/request-guard.ts` (`requestGuard`, `isAllowedOrigin`, `isLocalHost`), used in `createDaemonApp` and by both WebSocket servers in `start-server.ts`. The Vite dev proxy must keep `changeOrigin: false`.
- **Tests:** `daemon/test/remote-access.test.ts`, `daemon/test/request-guard.test.ts`.
- **Depends on:**
  - **Local daemon auth** (runs right after `requestGuard` on local `/api/*` and `/ws`)
- **Used by:**
  - **Agent CLI install**
  - **Agent CLI updates** (its routes run installers)
  - **Local daemon auth**
  - **Phone remote** (`isAllowedOrigin` on its WebSocket)
  - **Shell output compression (rtk-oss)**
  - **Voice input**

### Verified downloads
- **What:** Programs and models are checked against a published or fixed SHA-256 before they are used; programs without a checksum are not installed.
- **Where:** `core/src/native/download.ts` (`downloadToFile({ sha256 })`, `requireSha256`), hashes in `WHISPER_MODEL_CATALOG` and `EMBEDDING_MODEL`.
- **Used by:**
  - **App self-update** (verifies downloaded portable `.exe` and `.AppImage` against `SHA256SUMS.txt`)
  - **Built-in engine** (llama.cpp, Hugging Face models)
  - **GitHub sign-in & tools setup** (portable `gh`)
  - **Search by meaning** (embedding model)
  - **Shell output compression (rtk-oss)** (SHA-256 verification before extraction)
  - the Godot MCP setup (portable Node.js)
  - **Voice input** (whisper.cpp, speech models)
- **Tests:** `core/test/download-checksum.test.ts`.

### Workspace Trust & security profile
- **What:** Per-folder security settings: trust (new folders start untrusted; untrusted blocks Auto-All, chains, schedules, repository hooks and MCP servers), autonomous Auto-All opt-in, baseline safety rules and the OS sandbox (turns fail closed when it is unavailable).
- **Where:** columns on `workspaces` (`daemon/src/db/database.ts`, including `sandbox_extra_read_only_paths`), `SessionManager` (`WorkspaceTrustError`, `workspaceRuntimeSafety`, `assertSandboxReady`, `getReadyWorkspaceSandbox`), routes `GET/PUT /api/workspaces/:id/security` (closes affected sandboxed MCP connections via `sessions.mcp.disconnectWorkspace` whenever sandbox settings change) and `GET /api/sandbox/availability`, `web/src/components/SecuritySandboxPanel.tsx`, `web/src/components/UntrustedWorkspaceBanner.tsx`, `web/src/utils/workspace-trust.ts` (`addExtraReadOnlyPath`, `removeExtraReadOnlyPath`), type `WorkspaceSecuritySettings` (`sandboxExtraReadOnlyPaths`, core and web).
- **Depends on:**
  - **Baseline safety, env hygiene & OS sandbox (core)**
- **Used by:**
  - **Antigravity CLI backend (`agy`)**
  - **Claude Code CLI backend**
  - **Codex CLI backend**
  - **Dev processes & preview** (`POST /api/workspaces/:id/processes` checks `workspaceRuntimeSafety` and `assertSandboxReady`)
  - **Headless chain runner (`local_code run-chain`)**
  - **Hooks (local)**
  - **Isolated worktree chats** (`SessionManager.runWorktreeSetupForWorkspace` checks `workspaceRuntimeSafety` and `assertSandboxReady`)
  - **Job chains**
  - **Local-model agent loop**
  - **MCP servers & Blender MCP**
  - **Media rig (landing page screenshots and videos)** (`openProject` trusts the demo workspace)
  - **Per-chat settings**
  - **Phase review runners (auto checks & throwaway tester)** (`workspace.trusted`, `baselineSafetyEnabled`, `getReadyWorkspaceSandbox`)
  - **Plan service (ProjectPlan, daemon)** (workspace trust, sandbox readiness via `getReadyWorkspaceSandbox`, safe fix-chain `approvalMode`)
  - **Schedules**
- **Tests:** `daemon/test/workspace-trust.test.ts`, `daemon/test/sandbox-app-commands.test.ts`, `daemon/test/sandbox-read-only-folders.test.ts`, `web/test/job-chains.test.ts`, `web/test/workspace-trust.test.ts`.

### Baseline safety, env hygiene & OS sandbox (core)
- **What:** Built-in deny rules for sensitive host paths and high-risk shell commands, secret stripping from child-process environments, and an optional fail-closed OS sandbox (`bwrap` or Docker/Podman).
- **Where:** `core/src/permissions/baseline-safety.ts` (`matchBaselinePathDeny`, `matchBaselineCommandDeny`, `assertSafeWorkspacePath`, `claudeBaselineDisallowedTools`, `validateSandboxExtraReadOnlyPath`, `validateSandboxExtraReadOnlyPaths`), `core/src/process/env-hygiene.ts` (`sanitizeChildEnv`, `listStrippedEnvVars`, `isSensitiveEnvVar`), `core/src/process/sandbox.ts` (`detectAvailableSandboxes`, `wrapCommandForSandbox`, `wrapShellCommandForSandbox`, `removeSandboxContainer`, `cleanupSandboxCommand`, `sandboxProcessNetworkNote`, `resolveWorktreeGitDirs`, `SandboxUnavailableError`; bwrap adds `--unshare-pid` so stopping kills the whole process tree; containers use `--name` and `rm -f` on stop/timeout via `spawnIsolatedProcess`'s `onTerminate` hook and `ProcessManager.stop`; `wrapCommandForSandbox` fails closed when a configured `extraReadOnlyPaths` entry is missing or not a directory, and appends missing tool folders or their `bin/` subdir to `PATH` via `envOverrides` for `bwrap`), types in `core/src/types/index.ts` (`EnvHygieneOptions`, `SandboxMode`, `SandboxConfig`, `SandboxAvailability`).
- **Depends on:**
  - `getLocalCodeHome` (`core/src/config/paths.ts`)
  - **Permission rules (per-folder allow / deny)** (`PermissionRule`, `evaluatePermission`, `claudeDisallowedTools`)
- **Used by:**
  - **Antigravity CLI backend (`agy`)** (optional `envHygiene` / `sandbox` hooks via `runCliProcess`)
  - **Claude Code CLI backend** (baseline deny in `evaluatePermission` / `claudeDisallowedTools`, optional `envHygiene` / `sandbox` hooks)
  - **Codex CLI backend** (baseline deny in `CodexApprovals`, optional `envHygiene` / `sandbox` hooks in `runCliProcess` and `CodexAppServerClient`)
  - **Dev processes & preview** (`ProcessManager` via `wrapShellCommandForSandbox`, `cleanupSandboxCommand`, `sandboxProcessNetworkNote`; `manage_process` tool)
  - **Hooks (local)** (`wrapShellCommandForSandbox`, `cleanupSandboxCommand`, `assertSandboxReady` in `hooks.ts`)
  - **Isolated worktree chats** (`runWorktreeSetup` via `wrapShellCommandForSandbox` and `cleanupSandboxCommand`)
  - **Job chains** (`runVerifyCommand` via `wrapShellCommandForSandbox` and `cleanupSandboxCommand`)
  - **Local-model agent loop** (baseline safety, `envHygiene`, and `sandbox` passed into `ToolContext` and `evaluatePermission`)
  - **MCP servers & Blender MCP** (`wrapCommandForSandbox`, `cleanupSandboxCommand`, `sanitizeChildEnv`, `SandboxUnavailableError`, and per-folder connection keying in `mcp-client.ts` / `mcp-manager.ts`)
  - **Permission rules (per-folder allow / deny)** (`evaluatePermission`, `claudeDisallowedTools`)
  - **Phase review runners (auto checks & throwaway tester)** (`runPhaseAutoChecks` fail-closed sandbox and `envHygiene: true`; `runPhaseTester` / `cleanupOrphanedPlanTesters` via `cleanupScopesForPath`)
  - **Slash commands** (`wrapCommandForSandbox`, `cleanupSandboxCommand`, `sanitizeChildEnv`, `assertSandboxReady` in `side-question.ts`, `SessionManager.askSideQuestion`, and `GET /api/sessions/:id/cli-mcp`)
  - **Tools available to local models** (`file-tools.ts` sensitive-path guard; `shell-tool.ts` baseline command check, `sanitizeChildEnv`, and `wrapCommandForSandbox`)
  - **Workspace Trust & security profile**
- **Tests:** `core/test/baseline-safety.test.ts`, `core/test/env-hygiene.test.ts`, `core/test/sandbox.test.ts`, `core/test/sandbox-hooks-side-questions.test.ts`, `core/test/sandbox-mcp.test.ts`, `daemon/test/sandbox-mcp.test.ts`.

### Local daemon auth
- **What:** Each local daemon launch writes a random token to a private `daemon-auth.json` in `LOCAL_CODE_HOME` and requires it (Bearer header or strict cookie) on local `/api/*` and `/ws`; `/api/health` stays open with minimal data. The Electron app, Vite dev proxy and CLI attach it automatically, and the LAN phone remote keeps its own cookie.
- **Where:** `daemon/src/server/local-auth.ts` (`localAuthMiddleware`, `verifyLocalAuthHeaders`, `writeLocalAuthFile`, `readLocalAuthFile`, `removeLocalAuthFile`), wired in `daemon/src/server/app.ts` (middleware + `/api/auth/local/bootstrap`) and `daemon/src/server/start-server.ts` (token lifecycle + `/ws` `verifyClient`); `desktop/src/main.ts` (`session.cookies.set`, `auth:localToken` IPC) and `desktop/src/preload.ts` (`getLocalAuthToken`); `web/src/api.ts` (Bearer header + bootstrap cookie sync before `/ws`) and `web/vite.config.ts` (dev proxy header injection); `cli/src/daemon-client.ts` and `cli/src/index.ts`.
- **Depends on:**
  - **Origin protection (local API)** (`requestGuard` runs first; `isLocalHost` and `isAllowedOrigin` still guard `/api/*` and `/ws`)
  - **Phone remote (pairing)** (`parseCookie` helper; `viaPhoneRemote` requests bypass local auth and keep using `lc_device`)
- **Used by:**
  - **Origin protection (local API)**
- **Tests:** `daemon/test/local-auth.test.ts`, `daemon/test/request-guard.test.ts`, `daemon/test/remote-access.test.ts`.

## App shell & builds

- **Desktop:** `packages/desktop/src/main.ts` (window = 90% of the screen, capped; `--smoke-test`), `electron-builder.yml` → `releases/` at the repo root.
- **Portable exe folder:** the Windows exe unpacks to the fixed folder `%TEMP%\LocalCode-app` (`unpackDirName`), because Windows Firewall remembers its decision per program path (the phone remote listens on the network). Don't rename the folder: users would be asked again. `packages/desktop/scripts/portable-launcher.mjs` (applied by `pack-win.mjs`) changes electron-builder's launcher: the folder is kept after closing and reused by the next start of the same build (about 0.4 s instead of 5 s or more), checked with the marker file `.agenticdeck-build` (build id, total size, file count) and unpacked again if anything doesn't match. A minimalist dark splash ("Preparing AgenticDeck for first use...", matching the app's `#101114` canvas and `#eaecf0` text, drawn with Win32 GDI) shows only while unpacking. A different build started while one is running uses a private folder instead of wiping the running one's files. **Tests:** `desktop/test/portable-launcher.test.ts`.
- **Starting page:** the app window opens before the daemon starts, showing "Starting AgenticDeck…" (`packages/desktop/src/starting-page.ts`), then `openApp` in `main.ts` loads the web UI in the same window. **Tests:** `desktop/test/starting-page.test.ts`.
- **Started by Steam (Gaming Mode):** `packages/desktop/src/steam-env.ts`, the first import of `main.ts`, removes Steam's input method (typed twice), the gamescope Vulkan layer (aborts `llama-server` of **Built-in engine**) and the overlay library from the environment. Test: `desktop/test/steam-env.test.ts`.
- **Keychain in Gaming Mode:** `packages/desktop/src/gaming-keychain.ts` (`openGamingKeychain`, called in `main.ts` before `ready`) starts KDE's `ksecretd` and `kwalletd6` without a display when none is running, opens the wallet, and has `main.ts` pass `password-store=kwallet6`. It saves the wallet and ends them however the app ends. A wallet with a password stays closed. Used by **Antigravity CLI backend** and **GitHub sign-in & tools setup** (including `gh`). Test: `desktop/test/gaming-keychain.test.ts`.
- **Dropdowns in Gaming Mode:** gamescope takes the focus when a `<select>` opens its system popup window, and Chromium then closes it. `desktop/src/gamescope.ts` detects Gaming Mode, the preload passes it on (`localCodeDesktop.gamescope`), and `web/src/utils/page-select.ts` (installed in `main.tsx`) draws the list of every `<select>` in the page instead, so new selects need nothing extra. Off everywhere else. Tests: `desktop/test/gamescope.test.ts`, `web/test/page-select.test.ts`.
- **Windows taskbar pinning:** sets `AppUserModelId` (`dev.agenticdeck.desktop`, matching `electron-builder.yml`) on startup and applies `BrowserWindow.setAppDetails` using `PORTABLE_EXECUTABLE_FILE` so pinning the running taskbar button relaunches the portable `.exe` (not `%TEMP%\LocalCode-app\AgenticDeck.exe`) and groups the window with its pinned shortcut, without colliding with pre-rename `LocalCode-win-x64.exe` pins. `packages/desktop/src/windows-taskbar.ts`, hooked up in `main.ts`. **Tests:** `desktop/test/windows-taskbar.test.ts`.
- **Single-instance build switch & build info:** `packages/desktop/src/single-instance.ts` captures the launched executable path, version, mtime and size (`captureInstanceIdentity`) and passes them through `app.requestSingleInstanceLock`. When a second launch comes from a different path or rebuilt binary (e.g. a new `.exe` launched while an older `.old.exe` is still running), `createSecondInstanceHandler` prompts to switch cleanly (releasing the single-instance lock, closing the daemon, and spawning the launched binary detached with stripped portable/AppImage env vars). Settings → About also shows the running version, filename and build time via `app:info` (`preload.ts`, `SettingsModal.tsx`). **Tests:** `desktop/test/single-instance.test.ts`.
- **Taskbar alert:** the taskbar button flashes when a turn in any chat finishes, fails, waits for approval or changes a file another running chat in the same folder also changed (`turn_file_conflict`, **Turn file tracking**) while the window isn't focused; focusing the window clears it. Permission prompts (`tool_approval_required`) also flash while the window is already open and focused (so approvals in background chats or while looking away still catch your eye), and clear automatically once all pending approvals are resolved or their turns end. Turns the user stopped don't flash. A job's turn inside a **Job chains** chain doesn't flash by itself (checked with `JobChainRunner.isRunningJobChat`); the chain flashes once when it is done or pauses for any reason except the user's own (`user`, `stopped`), and approvals inside a job still flash. `packages/desktop/src/taskbar-alert.ts`, hooked up in `main.ts` through `SessionManager.subscribe` and `SessionManager.chains.subscribe`; it ignores `turn_usage` and the extra `session_status` events the **Activity board** adds. **Tests:** `desktop/test/taskbar-alert.test.ts`. Depends on: **Codex CLI backend** turns too.
- **Close warning:** closing the window or quitting while any chat has a turn running (Claude CLI, Antigravity CLI, Codex CLI or local model) asks first, listing those chats. `packages/desktop/src/close-warning.ts`, hooked up in `main.ts`; uses `SessionManager.runningTurns()` (same run list as the **Activity board**), which also lists running **Job chains** (also between two jobs; `chainId` set). The dialog must stay asynchronous: turns run in the same process. On exit, `RunningDaemon.close()` calls `SessionManager.stopAllTurns()`, which stops the agents and waits up to 10 seconds for them and for auto-pushes in progress. **Tests:** `desktop/test/close-warning.test.ts`, `daemon/test/stop-turns.test.ts`. Depends on: **Codex CLI backend** turns too.
- **Window permissions:** Electron grants every permission by default; `packages/desktop/src/media-permissions.ts` (`restrictPermissions`, hooked up in `createWindow`) allows only `media` (audio, no camera) and `clipboard-sanitized-write` for the app's own origin. If the UI starts using another browser permission, add it there. Used by **Voice input**. **Tests:** `desktop/test/media-permissions.test.ts`.
- **Links and images from chats:** only `http`, `https` and `mailto` links reach the system browser (`packages/desktop/src/external-links.ts`); images from the internet are shown as links (`ChatImage.tsx`, `utils/chat-image.ts`). Local `file://` and workspace-relative links never reload the app (`web/src/utils/chat-link.ts`, `web/src/components/ChatLink.tsx`, wired into `ChatMessage.tsx` and `JobChainUi.tsx`): local raster images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`, `.avif`) preview in-app via `LocalImageLightbox.tsx` and `GET /api/local-image` (`daemon/src/server/local-image.ts`, ext + magic-byte check, 25 MB cap, guarded by `requestGuard`), and other local files reveal in the system file manager via `shell:showItemInFolder` (`isSafeRevealPath`, never executed) or copy the path on web/remote. **Tests:** `desktop/test/external-links.test.ts`, `daemon/test/local-image.test.ts`, `web/test/chat-link.test.ts`, `web/test/credential-protection.test.ts`.
- **CI release:** pushing a `v*` tag publishes the source, and the public repo builds the release from it; see **Public release**. Commits and auto-push alone never publish. To release: bump `version` in `packages/desktop/package.json`, commit on `work`, then push a matching tag (e.g. `v0.6.0`). When to publish: see **Releases** in `AGENTS.md`.
- **Branding:** user-visible name is **AgenticDeck**.

### App self-update
- **What:** Periodically checks GitHub releases (`agenticdeck/agenticdeck`) at start and every 6 hours (toggleable via `appUpdateChecks` in Settings → About), surfaces available updates in the notifications bell and Settings → About, and updates the desktop app in place with one click after mandatory SHA-256 verification against `SHA256SUMS.txt`. Linux replaces the `.AppImage` atomically before closing and relaunching; Windows spawns a hidden PowerShell helper that waits for Electron and the portable NSIS wrapper to exit, swaps the `.exe` with rollback on failure, and relaunches it.
- **Where:** `desktop/src/app-updater.ts` (semver check, ETag, `SHA256SUMS.txt`, capability detection, download/state machine), `desktop/src/app-update-apply.ts` (Linux atomic swap, Windows PowerShell swap helper, startup artifact cleanup), IPC `app-update:*` in `desktop/src/main.ts` and `desktop/src/preload.ts`, `web/src/components/AppUpdate.tsx` (`useAppUpdate`, `AppUpdatePanel`, `AppUpdateNoticeCard`), `web/src/utils/app-update.ts`, `AppUpdateState` in `core/src/types/index.ts` and `web/src/types.ts`.
- **Depends on:**
  - **Chat navigation & notifications (sidebar header Back / Forward & Bell)** (`AppUpdateNoticeCard`)
  - **Public release** (GitHub release asset names and `SHA256SUMS.txt`)
  - **Settings dialog** (`AppUpdatePanel`, `appUpdateChecks` setting)
  - **Verified downloads** (`downloadToFile({ sha256 })`, `parseSha256`)
- **Used by:**
  - **Chat navigation & notifications (sidebar header Back / Forward & Bell)**
  - **Settings dialog**
- **Tests:** `desktop/test/app-updater.test.ts`, `web/test/app-update.test.ts`, `web/test/settings-draft.test.ts`.

### About & license files
- **What:** Settings → About shows the version, AGPL-3.0-or-later, the source link and the full `LICENSE` and `THIRD_PARTY_NOTICES.md`, readable offline. Windows and Linux builds also ship both files in `resources/legal/`.
- **Where:** `web/src/components/AboutPanel.tsx`, `web/src/utils/about.ts`, `web/legal-plugin.mjs` (`virtual:app-info`, `virtual:legal-texts`, used by `web/vite.config.ts` and `vitest.config.ts`), `desktop/scripts/legal-files.mjs` (called by `prepare-desktop.mjs`), `desktop/electron-builder.yml` (`extraResources`), `legalFiles()` in `scripts/third-party-notices.mjs`.
- **Rules:**
  - Take the two paths from `legalFiles()`: the notices are under `public-repo/` here and at the root in the public copy.
  - No shebang in `scripts/third-party-notices.mjs`: Vite bundles it into its config and fails on one.
- **Depends on:**
  - **Public docs and third-party notices** (the notices file and `legalFiles()`)
  - **Public source export** (the public copy must hold `LICENSE`, the notices and the script)
- **Used by:**
  - **First-run onboarding card**
  - **Settings dialog** (`AboutPanel`)
- **Tests:** `web/test/about.test.ts`, `desktop/test/legal-files.test.ts`.

### Media rig (landing page screenshots and videos)
- **What:** `node scripts/media/run.mjs <scene>` runs the built daemon and web UI in a temp home with scripted stand-in agents, and records PNG and MP4 files into `~/.cache/agenticdeck-media/out/` (high-quality copies in `masters/`); a scene fails if the page shows the real username, home path, hostname or git identity. `node scripts/media/edit-hero.mjs` cuts the hero video from the masters.
- **Where:** `scripts/media/` (`run.mjs`, `edit-hero.mjs`, `lib/`, `stand-ins/`, `project/star-courier/`, `scenes/`, `story/` (shared script of the feature clips), `godot/` and `lib/godot.mjs` (real Godot 4 render)), documented in `scripts/media/README.md` with every scene. Linux only; Playwright lives in the cache folder, not in the repo's dependencies. `scenes/forecast.mjs` records the Dashboard forecast screenshot (`docs/assets/forecast.png`, pinned in `scripts/export/approved-media.sha256`). `lib/app.mjs` and `lib/studio.mjs` authenticate with the per-launch daemon token (`daemon-auth.json` / `lc_local_auth` cookie).
- **Depends on:**
  - **Activity board** (`activity` and `job-chain` scenes: `#btn-activity-board`, `.activity-row`)
  - **Agent handover (switching agents mid-chat)** (`handover` scene drives its dialog)
  - **Always push (auto commit & push on a work branch)** (`git_sync` push events, `PUT /api/workspaces/:id/git-sync`)
  - **Change review (per-hunk Accept / Reject)** (`review` scene)
  - **Claude Code CLI backend** (stream-json events, `auth status`, `can_use_tool` requests)
  - **Codex CLI backend** (`exec --json` items, `login status`, `debug models`, session files)
  - **Forecast (planned work & finish times)** (`forecast` scene: `GET /api/forecast`, `run_samples`)
  - **Git panel (right drawer)** (`godot` scene: `.right-drawer`, `.change-folder`)
  - **Godot visual check** (`godot` scene uses the same `--write-movie` rendering; no shared code)
  - **Isolated worktree chats** (`job-chain` scene: parallel job worktrees and their merge)
  - **Job chains** (`POST /api/job-chains`, `JOB DONE`; `job-chain` scene drives **Run as chain** and the chain panel)
  - **Live plan checklist (above the composer)** (`chat` and `phone` scenes)
  - **Local model runner** (`localProvider: 'openai'`, `/v1/models`, `/v1/chat/completions`)
  - **Phone remote (pairing)** (`phone` scene: the phone layout only)
  - **Quota run-out prediction** (`forecast` scene: Dashboard projected limit and fallback move)
  - `startDaemon` (`daemon/src/server/start-server.ts`)
  - **Workspace Trust & security profile** (`openProject` trusts the demo workspace for autonomous turns)
- **Used by:**
  - **Public docs and third-party notices** (the landing page shows its media)
  - **Public source export** (approved media list pins the landing page assets)
  - `docs/assets/` (landing page media)
- **Tests:** `scripts/media/test/media-rig.test.ts`, `edit-hero.test.ts` and `godot-scene.test.ts`; `node scripts/media/run.mjs smoke` and `git-check` for the whole path.

### Public source export
- **What:** `LEAK_PATTERNS=… node scripts/export-public.mjs <outDir>` writes the public source copy (an allowlist of tracked files as staged in git, with `public-repo/` on top and developer docs such as `HEADLESS_RUNNER.md` in `dev-docs/`, plus `docker/`) only if the leak check passes. `--site` before `<outDir>` writes only `public-repo/` without workflows.
- **Where:** `scripts/export-public.mjs`, `scripts/export/` (`files.mjs`: allowlist, never-export list, path rewrites; `leak-check.mjs`: patterns, secrets, fake test keys, media; `approved-media.sha256`). None of these are exported.
- **Rules:**
  - `LEAK_PATTERNS` holds one literal or `re:` regular expression per line; keep it outside the repo and never print a matched value.
  - New or changed media fails until reviewed and listed in `approved-media.sha256`; a new fake test key goes in `FAKE_KEYS`.
  - The exported copy needs `pnpm build` before `pnpm typecheck`.
- **Depends on:**
  - **Media rig (landing page screenshots and videos)** (its `docs/assets/` files are pinned in the approved list)
- **Used by:**
  - **About & license files**
  - **Public docs and third-party notices** (copies `public-repo/` over the root of the public repo)
  - **Public release** (release and website workflows)
- **Tests:** `scripts/export/test/export-public.test.ts`.

### Public release
- **What:** A `v*` tag in the private repo pushes the exported source to `agenticdeck/agenticdeck` as one `Release vX.Y.Z` commit plus the tag, by `agenticdeck[bot]`; the public repo's own workflow then tests, builds, checksums, attests and publishes through a draft release. A `site-*` tag updates only the website and repo pages. The release notes start with "What's changed", taken from the version's entry in the hand-written `public-repo/CHANGELOG.md`.
- **Where:** `.github/workflows/release.yml` and `public-repo.yml` (private side), `public-repo/.github/workflows/release.yml` (public build), `scripts/publish-public.mjs` (git steps), `scripts/release-notes.mjs` (reads one changelog entry; also exported, because the public workflow runs it), `scripts/check-changelog.mjs` (the same parsing, run by `scripts/check-hygiene.mjs`; private only). Setup and failure handling: `docs/RELEASES.md`.
- **Rules:**
  - The tag must equal `v` + `version` in `packages/desktop/package.json`; tags are never moved, and nothing else publishes.
  - Keep the asset names: the landing page, README and `releases/latest/download/` URLs use them.
  - Pin actions to commit SHAs, add no artifact uploads, and use no secrets in the public workflow.
  - A new public workflow must also be listed in `PUBLIC_WORKFLOWS` (`scripts/export/files.mjs`).
  - Before a release, write a `## X.Y.Z` entry in `public-repo/CHANGELOG.md` for users. Without one, `publish-public.mjs` pushes nothing and the public workflow stops before building. `pnpm check:hygiene` fails first (`scripts/check-changelog.mjs`). Never copy private commit messages into it.
- **Depends on:**
  - **Public docs and third-party notices** (`CHANGELOG.md` holds the release notes)
  - **Public source export** (everything it publishes)
- **Used by:**
  - **App self-update** (checks `/releases/latest`, downloads the OS binary and `SHA256SUMS.txt`)
  - **VirusTotal scans** (runs after it, on its published files)
- **Tests:** `scripts/export/test/changelog-check.test.ts` (version without an entry), `scripts/export/test/publish-public.test.ts` (pushes to local bare repos, workflow pins and triggers), `scripts/export/test/release-notes.test.ts` (changelog entries, and the workflow's notes step run in bash).

### VirusTotal scans
- **What:** After each release, a private job uploads both apps to VirusTotal and adds the report links to the public release notes as `agenticdeck[bot]`. A `scan-vX.Y.Z` tag does the same for an existing release.
- **Where:** `.github/workflows/virustotal.yml` (called by `release.yml`), `scripts/virustotal/scan.mjs` (upload and results), `scripts/virustotal/release.mjs` (wait for the release, edit its notes). Setup and failure handling: `docs/RELEASES.md`.
- **Rules:**
  - It never blocks a release: problems and flagged files only turn the private run red.
  - Only the scan step gets `VIRUSTOTAL_API_KEY`. Never print the key or an upload address.
  - Use only the official API, within 4 requests a minute. The free key is not for commercial use.
  - Publish links only, no detection counts.
- **Depends on:**
  - **Public release** (its asset names, `SHA256SUMS.txt`, notes and GitHub App)
- **Used by:**
  - **Public docs and third-party notices** (the README sends readers to the links in the latest notes)
- **Tests:** `scripts/virustotal/test/virustotal.test.ts` (fake VirusTotal and GitHub servers, who gets the key).

### Public docs and third-party notices
- **What:** The public README, landing page, `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md` and `TRADEMARKS.md` live in `public-repo/`; the root `LICENSE` (AGPL-3.0-or-later) is the only license exported. `node scripts/third-party-notices.mjs` regenerates `THIRD_PARTY_NOTICES.md` after a dependency change. The landing page and README lead with job chains, the usage forecast (with its Dashboard screenshot), checks and PR delivery, handover, local models and Steam Deck, plus an Agent CLI comparison and wrapper FAQ.
- **Where:** `public-repo/`, `scripts/third-party-notices.mjs` (tools that aren't npm packages are listed by hand in `TOOLS`), facts for `SECURITY.md` in `docs/security-notes.md`.
- **Rules:**
  - `SECURITY.md` describes the approval modes, their defaults and the connections the app makes on its own. Update it when `approval-mode.ts`, `jobSettingsFrom`, a runner's permission flags or an automatic request changes.
- **Depends on:**
  - **Media rig (landing page screenshots and videos)**
  - **Phone remote (pairing)** (the README's Tailscale Serve guide relies on its Host, Origin and cookie checks)
  - **Public source export** (copies `public-repo/` over the root of the public repo)
  - **VirusTotal scans** (the README points to the links it adds to the release notes)
- **Used by:**
  - **About & license files**
  - **Public release** (`CHANGELOG.md` holds the release notes)
- **Tests:** `scripts/export/test/public-docs.test.ts`.

### Local eval harness
- **What:** Dev-only suite (`scripts/eval/`) running a validated task pack as model/prompt A/B matrices in temporary repos and data folders. Writes JSON and Markdown reports, with `--baseline` / `--max-regression` CI gates.
- **Where:** `scripts/eval/run.mjs`, `scripts/eval/schema.mjs`, `scripts/eval/compare.mjs`, `scripts/eval/tasks.json`, `scripts/eval/README.md`.
- **Depends on:**
  - `vitest` (existing workspace dev dependency)
- **Used by:**
  - (manual local-model and prompt evaluations)
- **Tests:** `pnpm vitest run scripts/eval/test/eval-harness.test.ts`, `node scripts/eval/run.mjs --dry-run`.

---

## Compatibility rules (don't break these)

- **New cloud (non-local) backends** need a `MODEL_SOURCES` entry (`cli-models.ts`; the type check enforces it) so their models get the daily check; never hardcode a list only in the UI.
- **Agent ids** `lmstudio`, `claude-code`, `antigravity`, `codex` (and columns `codex_thread_id`, `codex_model`): stored in chats, chains and synced files. Add new ones, never rename.
- **Data folder name** `local_code_data` and `~/.local_code`: existing users' chats, tokens and engines live there.
- **CLI command** `local_code`, env vars `LOCAL_CODE_*`, package names `@local-code/*`.
- **Built-in preset id** `'local_code'` (stored in users' settings; the display name is "AgenticDeck (default)").
- **AGENTS.md markers** `local_code:<id>:start [hash=<8hex>]` / `local_code:<id>:end` (including legacy unhashed `local_code:branch-workflow:start/end`) and `.localcode/ruleset.json`: the app finds and updates managed blocks with them.
- **Built-in ruleset id** `'localcode'` (core `BUILTIN_RULESET_ID` and web `utils/rulesets.ts`) and the **ruleset marker** `<!-- localcode-ruleset: <id>@<hash> -->` written into other repos' `AGENTS.md`: changing either makes every synced repo look out of date.
- **Push rule in one source of truth:** `renderBranchWorkflowBody` (`core/src/context/ruleset-sections.ts`) feeds both the managed `branch-workflow` block (`writeBranchWorkflowRules` and `planRulesetSync`) and the starter prompt (`packages/web/src/starter-prompts.ts`); keep it in sync with `AGENTS.md`, including that `localcode-chats` is app-managed (only the app force-pushes it).
- **Chat sync branch and files:** branch `localcode-chats`, `manifest.json`, `chats/<id>.lcchat`, the `LCS1` file header and meta keys `chatSyncRecap:<id>` / `chatSyncLast:<repoKey>`: other computers and older copies read them.
- **Database:** add columns with idempotent `ALTER TABLE` migrations in `database.ts`; never rename or drop. Settings are stored one JSON value per key, and new keys need a default in `DEFAULT_SETTINGS` (core) **and** the initial state in `App.tsx`.
- **Failed turns:** `turn_failures.details_json` keeps its `reason` values; the UI falls back to a general title for unknown ones.
- **Run samples** (`run_samples` table): never rename stored `outcome` or quota `unusable` values, or its columns; older rows have no quota data.
- **Schedules** are stored as one JSON document per row in `schedules.schedule_json`: read new fields with a default, never rename rule kinds or run statuses.
- **Job chains** are stored as one JSON document per chain in `job_chains.chain_json`: add new fields with a default in `sanitizeChain` (`job-chains.ts`), never rename status or reason values (stored chains and the UI use them). The `JOB DONE` / `JOB BLOCKED:` markers are part of the footer contract.
- **Voice data folders** `<data>/engines/whisper.cpp/<variant>` and `<data>/models/whisper`: users' installed speech engine and models live there.
- **Saved prompt folder** `.localcode/prompts/` (and reading `.claude/commands/`): users' repos keep their prompts there.
- **Skill folders and hooks file** `.localcode/skills/`, `.claude/skills/`, `.localcode/hooks.json`: users' repos keep them there.
- **Branches:** work on `work`, never push to `main` (see `AGENTS.md`).
- **Types are duplicated** in `core/src/types/index.ts` and `web/src/types.ts`: change both.
- **Child processes** (`spawn`, `execFile`, `execFileSync`, `taskkill`, `git`, `rg`, ...) must pass `windowsHide: true`: the desktop app has no console, so without it each call flashes a console window on Windows.
- `local_code run-chain` exit codes (0–7) and spec field names are used by CI workflows: don't renumber or rename them.
